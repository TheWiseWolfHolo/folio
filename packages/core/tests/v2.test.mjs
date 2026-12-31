import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FolioEngine, OWNER_PRINCIPAL as owner, runMigrations, SCHEMA_VERSION, ItemBillingSchema,
  RecurrenceRuleSchema, createCapabilityToken, authenticateBearerToken, encryptBackupEnvelope,
  decryptBackupEnvelope, decryptField, randomHex, nextOccurrence, atLocalTime,
} from '../dist/index.js';
import { NodeSqliteAdapter } from '../dist/db/node-sqlite.js';

const billing = { amount: '12.3456', currency: 'USD', paymentAlias: 'BlueCard', settle: 'auto', mode: 'notify' };
const schedule = { basis: 'deadline', anchorDate: '2031-01-31', timeZone: 'Asia/Shanghai',
  leadDays: 3, reminderLocalTime: '09:15' };

async function fixture(t, dialect = 'node-sqlite') {
  const db = new NodeSqliteAdapter(':memory:');
  db.dialect = dialect;
  t.after(() => db.close());
  const encryptionKey = randomHex(32);
  const pepper = randomHex(32);
  await runMigrations(db);
  const engine = new FolioEngine({ db, encryptionKey });
  const token = async (scopes, allowedLists = []) => {
    const result = await createCapabilityToken(db, pepper, { name: 'Scoped', kind: 'agt', scopes, allowedLists });
    return authenticateBearerToken(db, pepper, result.plaintextToken);
  };
  return { db, engine, encryptionKey, token };
}

test('v2 migration preserves existing rows, repairs incomplete D1 markers and verifies both backup schemas', async t => {
  assert.equal(SCHEMA_VERSION, 2);
  for (const dialect of ['node-sqlite', 'cloudflare-d1']) {
    const { db, engine, encryptionKey } = await fixture(t, dialect);
    const old = await engine.createItem(owner, { title: 'legacy', recurrenceRule: 'monthly:31' });
    await db.run("UPDATE search_fts SET tokens='legacy' WHERE entity_type='item'");
    await db.exec(`DROP INDEX idx_lists_group_rank;
      ALTER TABLE lists DROP COLUMN group_id;
      ALTER TABLE lists DROP COLUMN version;
      ALTER TABLE items DROP COLUMN schedule_json;
      DROP TABLE item_billing;
      DROP TABLE list_groups;`);
    if (dialect === 'node-sqlite') await db.run('PRAGMA user_version = 1');
    else await db.run("UPDATE settings SET value_json='1' WHERE key='schema_version'");
    await runMigrations(db);
    assert.equal((await db.get('PRAGMA user_version')).user_version, dialect === 'node-sqlite' ? 2 : 0);
    if (dialect === 'cloudflare-d1') assert.equal((await db.get("SELECT value_json FROM settings WHERE key='schema_version'")).value_json, '2');
    assert.deepEqual(await db.get("SELECT group_id,version FROM lists WHERE slug='inbox'"), { group_id: null, version: 1 });
    assert.deepEqual(await engine.getItemDetail(owner, old.id), old);
    assert.equal((await engine.recallSearch(owner, 'monthly')).items[0].id, old.id);
    await db.run('DROP INDEX idx_items_deadline');
    await runMigrations(db);
    assert.ok(await db.get("SELECT 1 FROM sqlite_master WHERE name='idx_items_deadline'"));
    await engine.createListGroup(owner, { name: 'Work' });
    await engine.updateItem(owner, old.id, { billing });
    const backup = await engine.exportEncryptedBackup(owner);
    assert.doesNotMatch(JSON.stringify(backup), /BlueCard|12\.3456/);
    const payload = await decryptBackupEnvelope(encryptionKey, backup.envelope);
    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.listGroups[0].name, 'Work');
    assert.deepEqual(payload.itemBilling[0].billing, billing);
    assert.equal((await engine.verifyEncryptedBackup(backup.envelope)).counts.itemBilling, 1);
    const { listGroups, itemBilling, ...v1 } = payload;
    const legacy = await encryptBackupEnvelope(encryptionKey, { ...v1, schemaVersion: 1 });
    assert.ok((await engine.verifyEncryptedBackup(legacy)).valid);
    await assert.rejects(engine.verifyEncryptedBackup(await encryptBackupEnvelope(encryptionKey, v1)));
  }
});

test('today uses local half-open days across DST, independent of history and active pagination', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-03-09T18:00Z') });
  const { db, engine } = await fixture(t);
  await engine.updateSettings(owner, { timezone: 'America/New_York' });
  await db.batch(Array.from({ length: 800 }, (_, i) => ({
    sql: `INSERT INTO items(id,kind,title,status,horizon,sort_rank,etag,created_by_actor_id,created_at,moved_at,updated_at)
      VALUES(?1,'task','other',?2,'soon','000','etag','act_owner',?3,?3,?3)`,
    params: ['row' + i, i < 250 ? 'done' : 'open', new Date().toISOString()],
  })));
  const add = opts => engine.createItem(owner, { title: 'tail', horizon: 'someday', ...opts });
  const first = await add({ remindAt: '2031-03-09T05:00:00Z', hardDeadlineAt: '2031-03-09' });
  const end = await add({ remindAt: '2031-03-10T04:00:00Z' });
  const past = await add({ hardDeadlineAt: '2031-03-08' });
  const planned = await add({ horizon: 'now', hardDeadlineAt: '2031-03-09' });
  const snap = (await engine.getWorkspaceSnapshot(owner)).snapshot;
  assert.equal(snap.workspaceDate, '2031-03-09');
  assert.equal(snap.nextDayAt, '2031-03-10T04:00:00.000Z');
  assert.equal(snap.allItems.length, 560);
  assert.equal(snap.allItems.filter(i => i.status === 'done').length, 60);
  assert.deepEqual(snap.dueTodayItems.map(i => i.id), [past.id, first.id]);
  assert.equal(snap.dueTodayItems[1].horizon, 'someday');
  assert.deepEqual(snap.todayReasonsById[first.id], ['reminder_today', 'due_today']);
  assert.deepEqual(snap.todayReasonsById[planned.id], ['planned', 'due_today']);
  assert.equal(snap.todayReasonsById[end.id], undefined);
  assert.equal(snap.resurface.todayCount, 1);
  assert.ok(!snap.resurface.staleNudges.some(i => i.id === first.id));
  assert.ok((await engine.queryAgenda(owner)).upcoming.some(i => i.itemId === end.id && !i.projected));
});

test('v2 calendar clamps month and leap dates, preserves reminder offsets, copies billing with fresh AAD and blocks reopening edited successors', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine, db, encryptionKey } = await fixture(t);
  const advance = (rule, date) => nextOccurrence(rule, null, 'Asia/Shanghai', Date.parse('2023-01-01'), null,
    { ...schedule, anchorDate: date }, date).hardDeadlineAt;
  assert.equal(advance('every_months:3:31', '2030-11-30'), '2031-02-28');
  assert.equal(advance('yearly:02-29', '2024-02-29'), '2025-02-28');
  assert.equal(advance('yearly:02-29', '2027-02-28'), '2028-02-29');
  for (const rule of ['yearly:2-29', 'yearly:13-01', 'every_months:1:15', 'every_months:13:15']) {
    assert.equal(RecurrenceRuleSchema.safeParse(rule).success, false);
  }
  const parent = await engine.createItem(owner, { title: 'encrypted', visibility: 'private', schedule, billing,
    hardDeadlineAt: '2031-01-31', recurrenceRule: 'monthly:31' });
  const snoozed = (await engine.updateItem(owner, parent.id, { remindAt: '2031-02-02T16:00:00Z' })).item;
  assert.deepEqual(snoozed.schedule, schedule);
  const done = await engine.updateItem(owner, parent.id, { status: 'done' });
  const feb = await engine.getItemDetail(owner, done.nextOccurrenceItemId);
  assert.equal(feb.hardDeadlineAt, '2031-02-28');
  assert.equal(feb.remindAt, '2031-02-25T01:15:00.000Z');
  assert.deepEqual(feb.billing, billing);
  const { payload } = await db.get('SELECT payload FROM item_billing WHERE item_id=?1', [feb.id]);
  await assert.rejects(decryptField(encryptionKey, payload, 'item:' + parent.id + ':billing:v1'));
  await engine.updateItem(owner, feb.id, { title: 'edited' });
  await assert.rejects(engine.updateItem(owner, parent.id, { status: 'open' }), { httpStatus: 409 });
  const march = await engine.updateItem(owner, feb.id, { status: 'done' });
  assert.equal((await engine.getItemDetail(owner, march.nextOccurrenceItemId)).hardDeadlineAt, '2031-03-31');
  const legacy = await engine.createItem(owner, { title: 'legacy', recurrenceRule: 'monthly:15',
    remindAt: '2031-01-14T16:01:00Z', hardDeadlineAt: '2031-01-18' });
  const next = await engine.updateItem(owner, legacy.id, { status: 'done' });
  assert.equal((await engine.getItemDetail(owner, next.nextOccurrenceItemId)).hardDeadlineAt, '2031-02-18');
});

test('D1 billing stays encrypted, scoped, redacted and searchable only by non-sensitive metadata', async t => {
  const { db, engine, token } = await fixture(t, 'cloudflare-d1');
  for (const paymentAlias of ['1234 5678-1234 5678', '1234567890123456']) {
    assert.equal(ItemBillingSchema.safeParse({ ...billing, paymentAlias }).success, false);
  }
  const item = await engine.createItem(owner, { title: 'subscription', listSlug: 'ai', billing,
    remindAt: '2031-01-30T19:00:00Z', hardDeadlineAt: '2031-02-03', recurrenceRule: 'every_months:3:3' });
  const reader = await token(['tasks:read', 'tasks:organize']);
  const writer = await token(['tasks:read', 'tasks:organize', 'billing:write', 'proposals:read']);
  const scoped = await token(['tasks:read', 'billing:read'], ['ai']);
  await engine.createItem(owner, { title: 'private', visibility: 'private', listSlug: 'ai', billing });
  await engine.createItem(owner, { title: 'hidden', listSlug: 'private', billing });
  assert.deepEqual((await engine.queryItems(scoped, { hasBilling: true })).map(i => i.id), [item.id]);
  assert.equal((await engine.getItemDetail(reader, item.id)).billing, undefined);
  assert.equal((await engine.getWorkspaceSnapshot(reader)).snapshot.allItems[0].billing, undefined);
  await assert.rejects(engine.updateItem(reader, item.id, { ifMatchEtag: item.etag, billing: null }), { httpStatus: 403 });
  const { proposal } = await engine.updateItem(writer, item.id, { ifMatchEtag: item.etag, billing: { ...billing, amount: '31.2345' } });
  assert.match(proposal.serverDiffSummary, /账单信息已变更/);
  assert.doesNotMatch(JSON.stringify(await engine.listProposals(writer)), /BlueCard|31\.2345/);
  assert.equal((await engine.approveProposal(owner, proposal.id)).appliedItems[0].billing.amount, '31.2345');
  for (const table of ['item_billing', 'audit_events', 'proposals', 'search_fts']) {
    assert.doesNotMatch(JSON.stringify(await db.all('SELECT * FROM ' + table)), /BlueCard|12\.3456|31\.2345/);
  }
  assert.ok((await db.all('SELECT encrypted FROM item_billing')).every(row => row.encrypted === 1));
  for (const q of ['2031-01-31', 'every_months', '2031-02-03', 'ai']) {
    const filters = { activeOnly: true, hasBilling: true, hasRecurrence: true, dueFrom: '2031-02-03', dueTo: '2031-02-03' };
    assert.equal((await engine.recallSearch(scoped, q, filters)).items[0].id, item.id);
    assert.equal((await engine.queryItems(scoped, { ...filters, query: q, dueFrom: '2031-02-04' })).length, 0);
  }
  const cleared = await engine.updateItem(owner, item.id, { billing: null });
  assert.equal(cleared.item.version, 3);
  assert.equal(cleared.item.billing, undefined);
  assert.equal(await db.get('SELECT 1 FROM item_billing WHERE item_id=?1', [item.id]), null);
});

test('30/90 day forecasts use integer decimal units and never materialize or surface silent occurrences', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T02:00Z') });
  const { db, engine, token } = await fixture(t);
  const add = (amount, opts, extra = {}) => engine.createItem(owner, { title: 'fee', horizon: 'someday',
    hardDeadlineAt: '2031-01-01', billing: { ...billing, amount, ...opts }, ...extra });
  const silent = await add('0.10', { mode: 'forecast_only' }, { recurrenceRule: 'monthly:1', remindAt: '2031-01-01T03:00:00Z' });
  assert.equal(silent.remindAt, null);
  assert.equal(silent.schedule.surfaceMode, 'forecast_only');
  await add('0.2001', { settle: 'manual' });
  await add('10', { currency: 'CNY', paymentAlias: 'Cash' }, { hardDeadlineAt: null, remindAt: atLocalTime('2031-01-02', 'Asia/Shanghai') });
  await add('1', { mode: 'forecast_only' }, { hardDeadlineAt: null });
  await add('4', {}, { hardDeadlineAt: '2031-04-01' });
  await add('4', {}, { visibility: 'private' });
  await add('4', {}, { listSlug: 'ai' });
  const scoped = await token(['tasks:read', 'billing:read'], ['inbox']);
  const rev = await engine.getCurrentRev();
  const read = () => db.all('SELECT id,version FROM items ORDER BY id');
  const rows = await read();
  const thirty = await engine.getBillingSummary(scoped);
  assert.deepEqual(thirty.overallTotals, { USD: '0.3001', CNY: '10.00' });
  const ninety = await engine.getBillingSummary(scoped, 90);
  assert.equal(ninety.windowEndDate, '2031-04-01');
  assert.deepEqual(ninety.overallTotals, { USD: '0.5001', CNY: '10.00' });
  const card = ninety.byCard.find(c => c.paymentAlias === billing.paymentAlias);
  assert.deepEqual(card.autoTotals, { USD: '0.30' });
  assert.deepEqual(card.manualTotals, { USD: '0.2001' });
  assert.equal(card.items.filter(i => i.projected).length, 2);
  assert.equal(ninety.silentReferences.length, 2);
  assert.equal(ninety.todayAutoCount, 1);
  assert.equal(ninety.unscheduledCount, 1);
  assert.equal((await engine.queryAgenda(scoped)).todayReasonsById[silent.id], undefined);
  assert.equal((await engine.getWorkspaceSnapshot(scoped)).snapshot.todayReasonsById[silent.id], undefined);
  assert.deepEqual(await read(), rows);
  assert.equal(await engine.getCurrentRev(), rev);
});

test('B1/B3/W2: snoozing only moves this reminder, and projections match the next real charges', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine } = await fixture(t);
  for (const basis of [null, 'reminder', 'deadline']) {
    const item = await engine.createItem(owner, { title: 'snooze', billing,
      recurrenceRule: basis === 'deadline' ? 'monthly:4' : 'monthly:1',
      remindAt: '2031-01-01T03:00:00Z', hardDeadlineAt: '2031-01-04',
      schedule: basis && { ...schedule, basis, anchorDate: basis === 'deadline' ? '2031-01-04' : '2031-01-01',
        leadDays: basis === 'deadline' ? 3 : null, reminderLocalTime: '11:00' } });
    const moved = (await engine.updateItem(owner, item.id, { remindAt: '2031-01-02T01:00:00Z' })).item;
    assert.equal(moved.schedule.reminderLocalTime, '11:00');
    assert.equal(moved.schedule.leadDays, 3);
    assert.deepEqual((await engine.getBillingSummary(owner, 90)).byCard[0].items
      .filter(i => i.itemId === item.id).map(i => [i.chargeDate, i.remindAt]), [
        ['2031-01-04', '2031-01-02T01:00:00.000Z'], ['2031-02-04', '2031-02-01T03:00:00.000Z'],
        ['2031-03-04', '2031-03-01T03:00:00.000Z'],
      ]);
    const next = await engine.renewItem(owner, item.id, { ifMatchEtag: moved.etag });
    assert.equal(next.nextItem.hardDeadlineAt, '2031-02-04');
    assert.equal(next.nextItem.remindAt, '2031-02-01T03:00:00.000Z');
  }
});

test('B3/W2: legacy calendar rules advance both dates independently and recover after February', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine } = await fixture(t);
  for (const [rule, reminder, deadline, dates] of [
    ['monthly:28', '2031-01-28', '2031-02-02', ['2031-03-02', '2031-04-02', '2031-05-02']],
    ['monthly:28', '2031-01-28', '2031-01-31', ['2031-02-28', '2031-03-31', '2031-04-30']],
    ['monthly:2', '2031-01-28', '2031-02-02', ['2031-03-02', '2031-04-02', '2031-05-02']],
    ['every_months:3:28', '2031-01-28', '2031-02-02', ['2031-05-02', '2031-08-02', '2031-11-02']],
    ['yearly:02-27', '2031-02-27', '2031-03-02', ['2032-03-02', '2033-03-02']],
  ]) {
    let item = await engine.createItem(owner, { title: rule, billing, recurrenceRule: rule,
      remindAt: reminder + 'T03:00:00Z', hardDeadlineAt: deadline });
    const charges = (await engine.getBillingSummary(owner, 365)).byCard[0].items.filter(i => i.itemId === item.id);
    assert.deepEqual(charges.slice(0, dates.length + 1).map(i => i.chargeDate),
      [deadline, ...dates.filter(d => d < '2032-01-01')]);
    for (const expected of dates) {
      const done = await engine.updateItem(owner, item.id, { status: 'done' });
      item = await engine.getItemDetail(owner, done.nextOccurrenceItemId);
      assert.equal(item.hardDeadlineAt, expected, rule);
    }
  }
});

test('B1: old successors missing leadDays use their own scheduled date before snooze', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-02-01T00:00Z') });
  const { engine, db } = await fixture(t);
  const item = await engine.createItem(owner, { title: 'old successor', billing, recurrenceRule: 'monthly:1',
    schedule: { ...schedule, anchorDate: '2031-01-01', basis: 'reminder', reminderLocalTime: '11:00', leadDays: null },
    hardDeadlineAt: '2031-02-04', remindAt: '2031-02-01T03:00:00Z' });
  await db.run('UPDATE items SET snoozed_until=?1 WHERE id=?2', ['2031-01-31T16:00:00.000Z', item.id]);
  const moved = (await engine.updateItem(owner, item.id, { remindAt: '2031-02-02T01:00:00Z' })).item;
  assert.equal(moved.schedule.leadDays, 3);
  assert.deepEqual((await engine.getBillingSummary(owner, 60)).byCard[0].items.map(i => i.chargeDate),
    ['2031-02-04', '2031-03-04']);
  const { nextItem } = await engine.renewItem(owner, item.id, { ifMatchEtag: moved.etag });
  assert.equal(nextItem.remindAt, '2031-03-01T03:00:00.000Z');
  assert.equal(nextItem.hardDeadlineAt, '2031-03-04');
});

test('B2: changing to a deadline anchor updates each calendar rule and keeps the clamped day', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine } = await fixture(t);
  for (const [rule, expected, deadline] of [
    ['monthly:1', 'monthly:31', '2031-02-28'],
    ['every_months:3:1', 'every_months:3:31', '2031-04-30'],
    ['yearly:01-01', 'yearly:01-31', '2032-01-31'],
  ]) {
    const initial = await engine.createItem(owner, { title: rule, recurrenceRule: rule,
      remindAt: '2031-01-01T03:00:00Z', hardDeadlineAt: '2031-01-04' });
    const { nextItem } = await engine.renewItem(owner, initial.id, { ifMatchEtag: initial.etag, nextDeadline: '2031-01-31' });
    assert.equal(nextItem.recurrenceRule, expected);
    const next = await engine.renewItem(owner, nextItem.id, { ifMatchEtag: nextItem.etag });
    assert.equal(next.nextItem.hardDeadlineAt, deadline);
    if (rule === 'monthly:1') {
      const march = await engine.renewItem(owner, next.nextItem.id, { ifMatchEtag: next.nextItem.etag, preset: '1m' });
      assert.equal(march.nextItem.hardDeadlineAt, '2031-03-31');
    }
  }
});

test('B4/B5: schedule-derived changes and protected snoozes require approval even without billing:read', async t => {
  const { engine, token } = await fixture(t);
  const agent = await token(['tasks:create', 'tasks:read', 'tasks:organize', 'billing:write']);
  const own = await engine.createItem(agent, { title: 'agent' });
  const proposed = async (item, patch) => {
    const result = await engine.updateItem(agent, item.id, { ifMatchEtag: item.etag, ...patch });
    assert.equal(result.mode, 'proposed');
    assert.equal((await engine.getItemDetail(owner, item.id)).etag, item.etag);
    return result.proposal;
  };
  const proposal = await proposed(own, { schedule });
  assert.equal((await engine.approveProposal(owner, proposal.id)).appliedItems[0].hardDeadlineAt, schedule.anchorDate);
  const remindAt = '2031-02-02T01:00:00Z';
  for (const fields of [{ remindAt }, { recurrenceRule: 'daily' }, { billing }]) {
    const item = await engine.createItem(owner, { title: 'protected', ...fields });
    await proposed(item, { snoozedUntil: remindAt });
    await proposed(item, { schedule: { ...schedule, basis: 'reminder' } });
  }
  const billed = await engine.createItem(agent, { title: 'legacy', billing });
  await proposed(billed, { snoozedUntil: remindAt });
  const ownedReminder = await engine.createItem(agent, { title: 'agent task' });
  const claimed = (await engine.updateItem(owner, ownedReminder.id, { remindAt })).item;
  await proposed(claimed, { snoozedUntil: remindAt });
  await proposed(claimed, { schedule: { ...schedule, basis: 'reminder' } });
});

test('B6: no billing writes, copies or proposals without a key, including legacy plaintext rows', async t => {
  const { db, engine, token } = await fixture(t);
  const locked = new FolioEngine({ db });
  const missing = { type: 'encryption_key_missing', httpStatus: 400 };
  const agent = await token(['tasks:read', 'tasks:organize', 'billing:write']);
  for (const visibility of ['standard', 'private']) {
    await assert.rejects(locked.createItem(owner, { title: 'charge', visibility, billing }), missing);
  }
  const item = await engine.createItem(owner, { title: 'charge', hardDeadlineAt: '2031-01-04' });
  const ifMatchEtag = item.etag;
  await assert.rejects(locked.updateItem(owner, item.id, { billing }), missing);
  await assert.rejects(locked.updateItem(agent, item.id, { billing, ifMatchEtag }), missing);
  await assert.rejects(locked.createProposal(agent, { operations: [
    { op: 'update_item', itemId: item.id, ifMatchEtag, patch: { billing } },
  ] }), missing);
  assert.equal((await db.get('SELECT COUNT(*) n FROM proposals')).n, 0);
  assert.equal((await db.get('SELECT COUNT(*) n FROM item_billing')).n, 0);
  await db.run('INSERT INTO item_billing(item_id,payload,encrypted,updated_at) VALUES(?1,?2,0,?3)',
    [item.id, JSON.stringify(billing), new Date().toISOString()]);
  await assert.rejects(locked.renewItem(owner, item.id, { ifMatchEtag, preset: '1m' }), missing);
  await assert.rejects(locked.updateItem(owner, item.id, { billing: null }), missing);
  assert.equal((await engine.getItemDetail(owner, item.id)).status, 'open');
  assert.equal((await db.get('SELECT COUNT(*) n FROM items')).n, 1);
});

test('W1: a snapshot crossing midnight keeps one date for the ETag, carryover and today', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T15:59:59Z') });
  const { engine } = await fixture(t);
  await engine.createItem(owner, { title: 'today', horizon: 'today' });
  const tomorrow = await engine.createItem(owner, { title: 'due tomorrow', hardDeadlineAt: '2031-01-02', horizon: 'soon' });
  const { snapshot, etag } = await engine.getWorkspaceSnapshot(owner, () => {
    t.mock.timers.tick(2000);
    return false;
  });
  assert.match(etag, /:2031-01-01:/);
  assert.equal(snapshot.workspaceDate, '2031-01-01');
  assert.equal(snapshot.serverTime, '2031-01-01T15:59:59.000Z');
  assert.equal(snapshot.resurface.morningCarryoverCount, 0);
  assert.equal(snapshot.todayReasonsById[tomorrow.id], undefined);
  const after = await engine.getWorkspaceSnapshot(owner, next => next === etag);
  assert.equal(after.snapshot.workspaceDate, '2031-01-02');
  assert.equal(after.snapshot.resurface.morningCarryoverCount, 1);
});

test('W3: payment aliases reject disguised card numbers and allow short suffixes', () => {
  for (const paymentAlias of ['１２３４.５６７８/９０１２_３４５６', '1—2345–6789\u200b0123', '1 2345-6789_0123/456.789']) {
    assert.equal(ItemBillingSchema.safeParse({ ...billing, paymentAlias }).success, false);
  }
  for (const paymentAlias of ['测试信用卡 1001', '海外借记卡 2002', '储蓄卡 3003']) {
    assert.equal(ItemBillingSchema.parse({ ...billing, paymentAlias }).paymentAlias, paymentAlias);
  }
});

test('W4/W5: unchanged system names are allowed and both forms of hidden-list ordering redact slugs', async t => {
  const { engine, db } = await fixture(t);
  const inbox = (await engine.listLists(owner)).find(l => l.slug === 'inbox');
  const { list } = await engine.updateList(owner, inbox.slug, { name: inbox.name, groupId: null, icon: 'lock', description: 'new' });
  assert.equal(list.description, 'new');
  assert.equal(list.icon, 'lock');
  await assert.rejects(engine.updateList(owner, inbox.slug, { name: 'renamed' }), { httpStatus: 409 });
  const { list: hidden } = await engine.createList(owner, { name: 'hidden', slug: 'secret-bucket', aiHidden: true });
  await engine.reorderLists(owner, { orderedSlugs: [hidden.slug, 'ai'], moves: [{ slug: hidden.slug, groupId: null }] });
  const event = await db.get("SELECT after_json FROM audit_events WHERE op='group.reorder'");
  const after = JSON.parse(event.after_json);
  assert.deepEqual(after.orderedSlugs, ['[private]', 'ai']);
  assert.equal(after.moves[0].slug, '[private]');
});

test('B5/W6: legacy invalid dates are ignored and ISO deadlines use the workspace day in all views', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T02:00Z') });
  const { db, engine } = await fixture(t);
  await engine.updateSettings(owner, { timezone: 'America/New_York' });
  const add = hardDeadlineAt => engine.createItem(owner, { title: 'calendar', horizon: 'soon', hardDeadlineAt, billing });
  const due = await add('2031-01-01T01:00:00Z');
  const future = await add('2031-01-02T01:00:00Z');
  const broken = await add(null);
  await db.run("UPDATE items SET hard_deadline_at='0000-trash',remind_at='bad',snoozed_until='tomorrow' WHERE id=?1", [broken.id]);
  const rec = await engine.createItem(owner, { title: 'legacy', billing, schedule, recurrenceRule: 'monthly:31' });
  await db.run("UPDATE items SET snoozed_until='tomorrow' WHERE id=?1", [rec.id]);
  const snapshot = (await engine.getWorkspaceSnapshot(owner)).snapshot;
  assert.deepEqual(snapshot.todayReasonsById[due.id], ['due_today']);
  assert.equal(snapshot.todayReasonsById[broken.id], undefined);
  const agenda = await engine.queryAgenda(owner, 90);
  assert.equal(agenda.upcoming.find(i => i.itemId === future.id).date, '2031-01-01');
  assert.equal(agenda.overdueItems.length, 0);
  const summary = await engine.getBillingSummary(owner, 90);
  assert.equal(summary.byCard[0].items.find(i => i.itemId === due.id).chargeDate, '2030-12-31');
  assert.equal(summary.unscheduledCount, 1);
  assert.ok(summary.byCard[0].items.some(i => i.itemId === rec.id && i.projected));
  assert.ok((await engine.updateItem(owner, rec.id, { status: 'done' })).nextOccurrenceItemId);
});

test('future and silent items never enter nudges or gems, date index follows workspace timezone', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T10:00Z') });
  const { engine, db, token } = await fixture(t);
  for (const horizon of ['soon', 'someday']) {
    for (const props of [{ remindAt: '2031-01-02T21:00:00Z' }, { hardDeadlineAt: '2031-02-01' },
      { billing: { ...billing, mode: 'forecast_only' } }]) {
      await engine.createItem(owner, { title: 'old', horizon, createdAt: '2020-01-01T01:00:00Z', ...props });
    }
  }
  const brief = await engine.getResurfaceBrief(owner);
  assert.deepEqual(brief.staleNudges, []);
  assert.deepEqual(brief.forgottenGems, []);
  const dates = () => db.all("SELECT tokens FROM search_fts WHERE tokens LIKE '%2031-01-%'");
  assert.ok((await dates()).every(r => r.tokens.includes('2031-01-03')));
  await engine.updateSettings(owner, { timezone: 'America/New_York' });
  assert.equal((await dates()).length, 2);
  assert.ok((await dates()).every(r => r.tokens.includes('2031-01-02')));
  const agent = await token(['billing:read']);
  const hidden = await engine.createItem(owner, { title: 'private list', listSlug: 'ai', billing, hardDeadlineAt: '2031-01-01' });
  await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='ai'");
  const summary = await engine.getBillingSummary(agent);
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(hidden.id));
  assert.deepEqual(summary.overallTotals, {});
});

test('forecast deduplication prefers the real occurrence, and a billing copy failure rolls back renewal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine, db } = await fixture(t);
  const a = await engine.createItem(owner, { title: 'initial', billing, recurrenceRule: 'monthly:1', hardDeadlineAt: '2031-01-01' });
  const b = await engine.createItem(owner, { title: 'actual', billing: { ...billing, amount: '1.50' }, hardDeadlineAt: '2031-02-01' });
  await db.run('UPDATE items SET recurrence_series_id=?1,recurrence_seq=2 WHERE id=?2', [a.recurrenceSeriesId, b.id]);
  const summary = await engine.getBillingSummary(owner, 45);
  assert.equal(summary.overallTotals.USD, '13.8456');
  assert.equal(summary.byCard[0].items[1].itemId, b.id);
  assert.equal(summary.byCard[0].items[1].projected, false);
  await db.run("UPDATE items SET status='archived' WHERE id=?1", [b.id]);
  const rev = await engine.getCurrentRev();
  await db.run("CREATE TRIGGER fail_copy BEFORE INSERT ON item_billing BEGIN SELECT RAISE(ABORT,'billing failure'); END");
  await assert.rejects(engine.renewItem(owner, a.id, { ifMatchEtag: a.etag, preset: '1m' }), /billing failure/);
  assert.equal((await engine.getItemDetail(owner, a.id)).status, 'open');
  assert.equal((await db.get('SELECT count(*) n FROM items')).n, 2);
  assert.equal(await engine.getCurrentRev(), rev);
});

test('N1/N2/N3: year bounds & resilient forecast, human deadline schedule guard, and adding/clearing reminder on recurring bill', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T00:00Z') });
  const { engine, db, token } = await fixture(t);
  const agent = await token(['tasks:create', 'tasks:read', 'tasks:organize']);

  // N1: reject extreme years outside 1971..2998 at input boundary, and gracefully survive bad legacy schedule_json
  await assert.rejects(engine.createItem(agent, { title: 'far', recurrenceRule: 'monthly:1', hardDeadlineAt: '9999-12-31' }));
  await assert.rejects(engine.createItem(agent, { title: 'far2', remindAt: '2999-12-31T23:59:59Z' }));
  await assert.rejects(engine.createItem(agent, { title: 'early', remindAt: '1970-01-01T00:00:00Z' }));
  const good = await engine.createItem(owner, { title: 'good', hardDeadlineAt: '2027-01-05', billing });
  const legacyBad = await engine.createItem(owner, { title: 'legacy9999', recurrenceRule: 'yearly:12-31', hardDeadlineAt: '2027-12-31', billing });
  await db.run(
    `UPDATE items SET hard_deadline_at='9999-12-31', remind_at='9999-12-31T00:00:00Z',
      schedule_json='{"basis":"deadline","anchorDate":"9999-12-31","timeZone":"Asia/Shanghai","leadDays":null,"reminderLocalTime":null}' WHERE id=?1`,
    [legacyBad.id]
  );
  const snap = await engine.getWorkspaceSnapshot(owner);
  assert.ok(snap.snapshot.allItems.some(i => i.id === good.id));
  const ag = await engine.queryAgenda(owner, 30);
  assert.ok(ag.upcoming.some(e => e.itemId === good.id));
  const bs = await engine.getBillingSummary(owner, 30);
  assert.ok(bs.byCard.some(c => c.items.some(e => e.itemId === good.id)));

  // N2 + WARN: human-set hardDeadlineAt on an agent-authored item protects schedule AND recurrenceRule mutations
  const agentTask = await engine.createItem(agent, { title: 'agent-created' });
  const withHumanDeadline = (await engine.updateItem(owner, agentTask.id, { hardDeadlineAt: '2027-01-04' })).item;
  for (const patch of [
    { schedule: { basis: 'deadline', anchorDate: '2027-01-04', timeZone: 'Asia/Shanghai', leadDays: null, reminderLocalTime: null, surfaceMode: 'forecast_only' } },
    { schedule: { basis: 'deadline', anchorDate: '2027-02-02', timeZone: 'Asia/Shanghai', leadDays: 3, reminderLocalTime: '09:15' } },
    { recurrenceRule: 'monthly:20', schedule: { basis: 'deadline', anchorDate: '2027-01-20', timeZone: 'Asia/Shanghai', leadDays: null, reminderLocalTime: null } },
    { recurrenceRule: 'monthly:20' },
  ]) {
    const res = await engine.updateItem(agent, withHumanDeadline.id, { ifMatchEtag: withHumanDeadline.etag, ...patch });
    assert.equal(res.mode, 'proposed');
  }

  // N3-a: owner adds reminder on 1st OR 2nd occurrence -> subsequent occurrences keep reminder & deadline
  const added = await engine.createItem(owner, { title: 'add-rem', recurrenceRule: 'monthly:4', hardDeadlineAt: '2027-01-04', billing });
  const doneFirstNoRem = await engine.updateItem(owner, added.id, { status: 'done' });
  const secondNoRem = await engine.getItemDetail(owner, doneFirstNoRem.nextOccurrenceItemId);
  assert.equal(secondNoRem.hardDeadlineAt, '2027-02-04');
  assert.equal(secondNoRem.remindAt, null);
  const secondWithRem = (await engine.updateItem(owner, secondNoRem.id, { remindAt: '2027-02-01T03:00:00Z' })).item;
  const doneSecond = await engine.updateItem(owner, secondWithRem.id, { status: 'done' });
  const third = await engine.getItemDetail(owner, doneSecond.nextOccurrenceItemId);
  assert.equal(third.hardDeadlineAt, '2027-03-04');
  assert.equal(third.remindAt, '2027-03-01T03:00:00.000Z');
  // Clearing then re-adding on an existing occurrence also preserves reminder on next occurrence
  const thirdCleared = (await engine.updateItem(owner, third.id, { remindAt: null })).item;
  const thirdReadded = (await engine.updateItem(owner, thirdCleared.id, { remindAt: '2027-03-01T03:00:00Z' })).item;
  const doneThird = await engine.updateItem(owner, thirdReadded.id, { status: 'done' });
  const fourth = await engine.getItemDetail(owner, doneThird.nextOccurrenceItemId);
  assert.equal(fourth.hardDeadlineAt, '2027-04-04');
  assert.equal(fourth.remindAt, '2027-04-01T03:00:00.000Z');

  // N3-b: clearing reminder on 1st occurrence (monthly:1 remind 01-01, deadline 01-04, schedule=null) preserves 02-04/03-04 deadlines
  const firstLegacy = await engine.createItem(owner, {
    title: 'clear-first', recurrenceRule: 'monthly:1', remindAt: '2027-01-01T03:00:00Z', hardDeadlineAt: '2027-01-04', billing,
  });
  const firstCleared = (await engine.updateItem(owner, firstLegacy.id, { remindAt: null })).item;
  const nextAfterClear = await engine.getItemDetail(owner, (await engine.updateItem(owner, firstCleared.id, { status: 'done' })).nextOccurrenceItemId);
  assert.equal(nextAfterClear.hardDeadlineAt, '2027-02-04');
  assert.equal(nextAfterClear.remindAt, null);
  const yearlyLegacy = await engine.createItem(owner, {
    title: 'yearly-clear', recurrenceRule: 'yearly:02-27', remindAt: '2027-02-27T03:00:00Z', hardDeadlineAt: '2027-03-02',
  });
  const yearlyCleared = (await engine.updateItem(owner, yearlyLegacy.id, { remindAt: null })).item;
  const nextYearly = await engine.getItemDetail(owner, (await engine.updateItem(owner, yearlyCleared.id, { status: 'done' })).nextOccurrenceItemId);
  assert.equal(nextYearly.hardDeadlineAt, '2028-03-02');
  assert.equal(nextYearly.remindAt, null);
});

test('v2: human-readable proposal summary and atomic multi-item approval', async t => {
  const { engine, token } = await fixture(t);
  const agent = await token(['tasks:read', 'tasks:organize', 'proposals:create', 'proposals:read']);
  const a = await engine.createItem(owner, { title: '云服务器续费', hardDeadlineAt: '2027-03-24' });
  const b = await engine.createItem(owner, { title: '域名续费', hardDeadlineAt: '2027-07-01' });
  const priv = await engine.createItem(owner, { title: '绝密体检单 998877', visibility: 'private' });

  const proposal = await engine.createProposal(agent, {
    agentReason: '升级季付和年付周期',
    operations: [
      {
        op: 'update_item',
        itemId: a.id,
        ifMatchEtag: a.etag,
        patch: {
          recurrenceRule: 'every_months:3:24',
          schedule: { basis: 'deadline', anchorDate: '2027-03-24', timeZone: 'Asia/Shanghai', leadDays: 7, reminderLocalTime: '09:00', surfaceMode: 'normal' },
        },
      },
      {
        op: 'update_item',
        itemId: b.id,
        ifMatchEtag: b.etag,
        patch: {
          recurrenceRule: 'yearly:07-01',
          schedule: { basis: 'deadline', anchorDate: '2027-07-01', timeZone: 'Asia/Shanghai', leadDays: 7, reminderLocalTime: '09:00', surfaceMode: 'normal' },
        },
      },
    ],
  });

  // No raw JSON or internal item IDs in human-readable serverDiffSummary
  assert.doesNotMatch(proposal.serverDiffSummary, /"basis"|itm_|\[update_item\]/);
  assert.match(proposal.serverDiffSummary, /云服务器续费/);
  assert.match(proposal.serverDiffSummary, /每季 24 日/);
  assert.match(proposal.serverDiffSummary, /按截止日 2027-03-24，提前 7 天 09:00 提醒/);
  assert.match(proposal.serverDiffSummary, /每年 7 月 1 日/);

  // Atomic approval applies both items and rejects duplicate approval with 409
  const approved = await engine.approveProposal(owner, proposal.id);
  assert.equal(approved.proposal.status, 'approved');
  assert.equal(approved.appliedItems.length, 2);
  assert.equal((await engine.getItemDetail(owner, a.id)).recurrenceRule, 'every_months:3:24');
  assert.equal((await engine.getItemDetail(owner, b.id)).recurrenceRule, 'yearly:07-01');
  await assert.rejects(() => engine.approveProposal(owner, proposal.id), (err) => err.httpStatus === 409);

  // Private item proposal summary never leaks plaintext
  const privProp = await engine.createProposal(owner, {
    operations: [{ op: 'update_item', itemId: priv.id, ifMatchEtag: priv.etag, patch: { title: '新绝密标题 665544' } }],
  });
  assert.doesNotMatch(privProp.serverDiffSummary, /998877|665544/);
  assert.match(privProp.serverDiffSummary, /私密条目/);
});

test('v2: waitUntil offloads R2 capture/item archive mirrors without blocking writes', async t => {
  const { db, encryptionKey } = await fixture(t);
  let putStarted = false;
  let releasePut;
  const putGate = new Promise((resolve) => { releasePut = resolve; });
  const pendingSideEffects = [];
  const slowArchive = {
    backendName: 'r2',
    async put() { putStarted = true; await putGate; },
    async putImmutable() { putStarted = true; await putGate; },
    async get() { return null; },
    async head() { return null; },
    async delete() {},
    async list() { return []; },
  };
  const engine = new FolioEngine({
    db,
    archive: slowArchive,
    encryptionKey,
    waitUntil: (p) => pendingSideEffects.push(Promise.resolve(p)),
  });

  // appendCapture must resolve immediately while slow R2 putImmutable is still blocked!
  const capRes = await engine.appendCapture(owner, { rawText: '秒存测试', sourceChannel: 'web_drop' });
  assert.equal(capRes.deduplicated, false);
  assert.equal(capRes.capture.receiptNo, 1);
  assert.equal(putStarted, true);
  assert.equal(pendingSideEffects.length, 1);

  // Release R2 gate and verify background seal finishes cleanly
  releasePut();
  await Promise.all(pendingSideEffects);
  const stored = await engine.getCaptureById(owner, capRes.capture.id);
  assert.match(stored.archiveKey, /^captures\/\d{4}\/\d{2}\/cap_/);
});
