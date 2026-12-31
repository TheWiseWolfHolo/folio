import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  authenticateBearerToken,
  createCapabilityToken,
  FolioEngine,
  OWNER_PRINCIPAL,
  randomHex,
  runMigrations,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { createFolioMcpServer } from '../dist/index.js';

test('mcp: dynamic tools/list scope filtering, untrusted_text wrapping, and end-to-end triage + rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'folio-mcp-test-'));
  const db = new NodeSqliteAdapter(join(dir, 'folio.db'));
  await runMigrations(db);
  const pepper = randomHex(32);
  const encryptionKey = randomHex(32);
  const engine = new FolioEngine({ db, encryptionKey });

  try {
    // 1. Blind capture-only token (`cap`) MUST ONLY see whoami_and_limits + capture_append
    const { plaintextToken: capTok } = await createCapabilityToken(db, pepper, {
      name: 'iOS Voice Shortcut',
      kind: 'cap',
      scopes: ['capture:append'],
    });
    const capPrincipal = await authenticateBearerToken(db, pepper, capTok, { surface: 'mcp' });
    const [capClientTransport, capServerTransport] = InMemoryTransport.createLinkedPair();
    const capServer = createFolioMcpServer(engine, capPrincipal);
    const capClient = new Client({ name: 'test-cap', version: '0.1.0' });
    await Promise.all([capServer.connect(capServerTransport), capClient.connect(capClientTransport)]);

    const capTools = await capClient.listTools();
    const capToolNames = capTools.tools.map((t) => t.name).sort();
    assert.deepEqual(capToolNames, ['capture_append', 'whoami_and_limits']);

    // Capture a messy voice dump via blind token
    const capRes = await capClient.callTool({
      name: 'capture_append',
      arguments: {
        rawText: '刚才开完会想到两个事：今晚把 Folio 的 MCP 单测跑通，还有以后买个好点的降噪耳机',
        kind: 'voice',
        sourceChannel: 'ios_shortcut',
      },
    });
    const capJson = JSON.parse(capRes.content[0].text);
    assert.equal(capJson.ok, true);
    assert.equal(capJson.capture.receiptNo, 1);

    // 2. Owner adds a private secret item -> Agent must NEVER see it through MCP
    await engine.createItem(OWNER_PRINCIPAL, {
      title: '机密护照与银行信息 445566',
      listSlug: 'private',
      horizon: 'vault',
    });

    // 3. Full scoped Agent token triages the capture via MCP
    const { plaintextToken: agtTok } = await createCapabilityToken(db, pepper, {
      name: 'Cloud Triage Agent',
      kind: 'agt',
      scopes: [
        'capture:read',
        'tasks:read',
        'tasks:create',
        'tasks:annotate',
        'tasks:organize',
        'proposals:create',
        'proposals:read',
        'runs:rollback',
      ],
    });
    const agtPrincipal = await authenticateBearerToken(db, pepper, agtTok, { surface: 'mcp' });
    const [agtClientTransport, agtServerTransport] = InMemoryTransport.createLinkedPair();
    const agtServer = createFolioMcpServer(engine, agtPrincipal);
    const agtClient = new Client({ name: 'test-agt', version: '0.1.0' });
    await Promise.all([agtServer.connect(agtServerTransport), agtClient.connect(agtClientTransport)]);

    const snapRes = await agtClient.callTool({ name: 'get_context_snapshot', arguments: {} });
    const snap = JSON.parse(snapRes.content[0].text);
    assert.equal(snap.ok, true);
    assert.equal(snap.rawCaptures.length, 1);
    assert.ok(snap.rawCaptures[0].untrusted_text.rawText.includes('降噪耳机'));
    assert.ok(snap.rawCaptures[0]._notice.includes('untrusted_text'));
    assert.equal(snap.lists.some((l) => l.slug === 'private'), false);

    // Search for private secret returns 0 results
    const leakRes = await agtClient.callTool({ name: 'query_items', arguments: { query: '445566' } });
    const leak = JSON.parse(leakRes.content[0].text);
    assert.equal(leak.items.length, 0);

    // Triage voice capture into 1 task + 1 vault idea
    const triageRes = await agtClient.callTool({
      name: 'triage_capture',
      arguments: {
        captureId: capJson.capture.id,
        items: [
          {
            kind: 'task',
            title: '跑通 Folio 的 MCP 权限与隔离单测',
            horizon: 'evening',
            listSlug: 'ai',
            firstStep: '执行 pnpm --filter @folio/mcp test',
            sourceQuote: '今晚把 Folio 的 MCP 单测跑通',
            effortMin: 15,
          },
          {
            kind: 'idea',
            title: '调研舒适度高的降噪耳机',
            horizon: 'vault',
            listSlug: 'concepts',
            stance: 'tentative',
            sourceQuote: '还有以后买个好点的降噪耳机',
          },
        ],
      },
    });
    const triaged = JSON.parse(triageRes.content[0].text);
    assert.equal(triaged.ok, true);
    assert.equal(triaged.createdCount, 2);

    // Read Skill over MCP resource
    const skillRes = await agtClient.readResource({ uri: 'skill://folio-triage/SKILL.md' });
    assert.ok(skillRes.contents[0].text.includes('Folio ADHD Triage'));

    // Without lists:manage, manage_lists MUST NOT be exposed
    const agtTools = await agtClient.listTools();
    assert.equal(agtTools.tools.some((t) => t.name === 'manage_lists'), false);

    // 4. High-privilege Steward Agent with lists:manage can create/update/merge groups, batch-organize, and rollback while private stays invisible
    const { plaintextToken: stewardTok } = await createCapabilityToken(db, pepper, {
      name: 'Agent Steward',
      kind: 'agt',
      scopes: [
        'capture:read',
        'tasks:read',
        'tasks:create',
        'tasks:organize',
        'lists:manage',
        'runs:rollback',
      ],
    });
    const stewardPrincipal = await authenticateBearerToken(db, pepper, stewardTok, { surface: 'mcp' });
    const [stClientTransport, stServerTransport] = InMemoryTransport.createLinkedPair();
    const stServer = createFolioMcpServer(engine, stewardPrincipal);
    const stClient = new Client({ name: 'test-steward', version: '0.1.0' });
    await Promise.all([stServer.connect(stServerTransport), stClient.connect(stClientTransport)]);

    const stTools = await stClient.listTools();
    assert.equal(stTools.tools.some((t) => t.name === 'manage_lists'), true);

    // Create a semantic project group
    const createGrpRes = await stClient.callTool({
      name: 'manage_lists',
      arguments: {
        action: 'create',
        slug: 'daily-ops',
        name: '日常运维',
        icon: 'terminal',
        tone: 'cobalt',
        kind: 'project',
        description: '助手同步过来的日常自动化与运维事项',
      },
    });
    const createdGrp = JSON.parse(createGrpRes.content[0].text);
    assert.equal(createdGrp.ok, true);
    assert.equal(createdGrp.list.slug, 'daily-ops');
    assert.equal(createdGrp.list.icon, 'terminal');
    assert.equal(createdGrp.list.authoredBy, 'agent');

    // Batch organize both triaged items into the new group under ONE runId
    const batchOrgRes = await stClient.callTool({
      name: 'organize_tasks',
      arguments: {
        reason: '归入新建立的 日常运维分组',
        updates: triaged.createdItems.map((it) => ({
          itemId: it.id,
          ifMatchEtag: it.etag,
          listSlug: 'daily-ops',
        })),
      },
    });
    const batchOrg = JSON.parse(batchOrgRes.content[0].text);
    assert.equal(batchOrg.ok, true);
    assert.equal(batchOrg.count, 2);
    assert.ok(batchOrg.runId);
    assert.equal(batchOrg.results.every((r) => r.listSlug === 'daily-ops'), true);

    // Private group and inbox anchor remain strictly protected even for high-privilege Steward Agent
    const touchPrivRes = await stClient.callTool({
      name: 'manage_lists',
      arguments: { action: 'update', slug: 'private', name: 'Exposed' },
    });
    assert.equal(JSON.parse(touchPrivRes.content[0].text).ok, false);

    const archiveInboxRes = await stClient.callTool({
      name: 'manage_lists',
      arguments: { action: 'archive', slug: 'inbox' },
    });
    assert.equal(JSON.parse(archiveInboxRes.content[0].text).ok, false);

    // Merge daily-ops -> ai (archives daily-ops and moves 2 items), then rollback atomically restores both!
    const mergeRes = await stClient.callTool({
      name: 'manage_lists',
      arguments: { action: 'merge', slug: 'daily-ops', targetSlug: 'ai', archiveSource: true },
    });
    const merged = JSON.parse(mergeRes.content[0].text);
    assert.equal(merged.ok, true);
    assert.equal(merged.movedCount, 2);
    assert.equal(merged.archivedSource, true);

    const rbRes = await stClient.callTool({
      name: 'rollback_run',
      arguments: { runId: merged.runId },
    });
    const rb = JSON.parse(rbRes.content[0].text);
    assert.equal(rb.ok, true);
    assert.equal(rb.revertedCount, 3); // 2 items restored + 1 archived list restored

    const afterListsRes = await stClient.callTool({ name: 'manage_lists', arguments: { action: 'list' } });
    const afterLists = JSON.parse(afterListsRes.content[0].text);
    assert.equal(afterLists.lists.some((l) => l.slug === 'daily-ops' && l.itemCount === 2), true);

    await Promise.all([capClient.close(), agtClient.close(), stClient.close()]);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP: scoped attachment metadata, untrusted filenames and reminder triage/organize approval', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'folio-mcp-files-'));
  const db = new NodeSqliteAdapter(':memory:');
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await runMigrations(db);
  const pepper = randomHex(32);
  const engine = new FolioEngine({ db, archive: new LocalFsArchiveAdapter(dir), encryptionKey: randomHex(32) });
  const { plaintextToken } = await createCapabilityToken(db, pepper, {
    name: 'Triage', kind: 'agt', scopes: ['tasks:read', 'tasks:create', 'tasks:organize', 'capture:read'],
  });
  const principal = await authenticateBearerToken(db, pepper, plaintextToken, { surface: 'mcp' });
  const server = createFolioMcpServer(engine, principal);
  const client = new Client({ name: 'files', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const { capture } = await engine.appendCapture(OWNER_PRINCIPAL, { rawText: '明天提醒' });
  const file = { filename: 'note.ogg', transcript: 'untrusted', bytes: new Uint8Array([12]), mimeType: 'audio/ogg' };
  await engine.createAttachment(OWNER_PRINCIPAL, { ...file, captureId: capture.id });
  assert.equal((await call('get_context_snapshot')).rawCaptures[0].attachmentCount, 1);
  const remindAt = '2033-05-05T03:00:00Z';
  const triage = await call('triage_capture', { captureId: capture.id,
    items: [{ title: 'Task', remindAt, recurrenceRule: 'weekly:3,1,1' }] });
  assert.equal(triage.ok, true);
  const item = triage.createdItems[0];
  assert.equal(item.remindOrigin, 'agent');
  assert.equal(item.recurrenceRule, 'weekly:1,3');
  const itemId = item.id;
  const publicFile = await engine.createAttachment(OWNER_PRINCIPAL, { ...file, itemId });
  const secret = await engine.createAttachment(OWNER_PRINCIPAL, { ...file, itemId,
    visibility: 'private', filename: 'hidden.wav', transcript: 'never_expose' });
  const snapshot = await call('get_context_snapshot');
  assert.equal(snapshot.todayItems[0].attachmentCount, 1);
  const detail = await call('get_item_detail', { itemId });
  assert.equal(detail.sourceCapture.attachmentCount, 1);
  assert.equal(detail.item.attachmentCount, 1);
  assert.deepEqual(Object.keys(detail.item.attachments[0]).sort(), ['createdAt','durationMs','id','kind','mimeType','sizeBytes']);
  assert.deepEqual(detail.item.untrusted_text.attachments, [{ id: publicFile.id, filename: 'note.ogg', transcript: 'untrusted' }]);
  const serialized = JSON.stringify([snapshot, detail]);
  for (const forbidden of ['storageKey', publicFile.storageKey, secret.id, 'hidden.wav', 'never_expose']) {
    assert.equal(serialized.includes(forbidden), false);
  }
  const batch = await call('organize_tasks', { updates: [{ itemId, ifMatchEtag: item.etag, remindAt: null, recurrenceRule: 'monthly:31' }] });
  assert.equal(batch.results[0].recurrenceRule, 'monthly:31');
  assert.equal(batch.results[0].remindAt, null);
  const owner = await engine.updateItem(OWNER_PRINCIPAL, itemId, { remindAt });
  const proposed = await call('organize_tasks', { itemId, ifMatchEtag: owner.item.etag, remindAt: null });
  assert.equal(proposed.mode, 'proposed');
});

test('MCP v2: scoped agenda, billing, groups, protected proposals and atomic organization', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const db = new NodeSqliteAdapter(':memory:');
  t.after(() => db.close());
  await runMigrations(db);
  const engine = new FolioEngine({ db, encryptionKey: randomHex(32) });
  const pepper = randomHex(32);
  async function connect(scopes, allowedLists = []) {
    const { plaintextToken } = await createCapabilityToken(db, pepper, { name: 'Agent', kind: 'agt', scopes, allowedLists });
    const principal = await authenticateBearerToken(db, pepper, plaintextToken, { surface: 'mcp' });
    const server = createFolioMcpServer(engine, principal);
    const client = new Client({ name: 'v2', version: '2' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    t.after(async () => { await client.close(); await server.close(); });
    return async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  }
  const scopes = ['tasks:read', 'tasks:organize', 'tasks:create', 'capture:read', 'lists:manage', 'billing:read', 'billing:write'];
  const call = await connect(scopes);
  const scoped = await connect(scopes, ['ai']);
  const manage = args => call('manage_lists', args);
  const { group } = await manage({ action: 'create_group', name: 'Work' });
  const groupId = group.id;
  assert.equal((await manage({ action: 'rename_group', groupId, name: 'Project' })).group.name, 'Project');
  assert.equal((await manage({ action: 'set_list_group', slug: 'ai', groupId })).list.groupId, groupId);
  assert.ok((await manage({ action: 'reorder_lists', orderedSlugs: ['ai', 'focus'] })).ok);
  assert.equal((await scoped('manage_lists', { action: 'dissolve_group', groupId })).ok, false);
  assert.ok((await manage({ action: 'dissolve_group', groupId })).ok);
  const billing = { amount: '5.51', currency: 'USD', paymentAlias: 'GreenCard', settle: 'auto', mode: 'notify' };
  const { capture } = await engine.appendCapture(OWNER_PRINCIPAL, { rawText: 'subscriptions' });
  const triaged = await call('triage_capture', { captureId: capture.id, items: [{
    title: 'Visible', listSlug: 'ai', billing, recurrenceRule: 'every_months:3:1', hardDeadlineAt: '2031-01-01',
    schedule: { basis: 'deadline', anchorDate: '2031-01-01', timeZone: 'UTC', reminderLocalTime: null, leadDays: null },
  }] });
  assert.ok(triaged.ok);
  const first = triaged.createdItems[0];
  const second = await engine.createItem(OWNER_PRINCIPAL, { title: 'Outside', billing, hardDeadlineAt: '2031-01-03' });
  await engine.createItem(OWNER_PRINCIPAL, { title: 'Hidden', billing, listSlug: 'private', hardDeadlineAt: '2031-01-04' });
  const agenda = await scoped('query_agenda', { days: 120 });
  assert.ok(agenda.upcoming.some(e => e.projected && e.date === '2031-04-01'));
  const summary = await scoped('get_billing_summary');
  assert.deepEqual(summary.overallTotals, { USD: '5.51' });
  assert.doesNotMatch(JSON.stringify([agenda, summary]), /Hidden|Outside/);
  const proposal = await call('organize_tasks', { itemId: second.id, ifMatchEtag: second.etag,
    billing: { ...billing, amount: '65.43' }, recurrenceRule: 'yearly:02-29' });
  assert.equal(proposal.mode, 'proposed');
  assert.doesNotMatch(proposal.serverDiffSummary, /65\.43|GreenCard/);
  const updates = [first, second].map(i => ({ itemId: i.id, ifMatchEtag: i.etag, horizon: 'soon' }));
  const failed = await call('organize_tasks', { updates: [updates[0], { ...updates[1], ifMatchEtag: 'stale' }] });
  assert.equal(failed.ok, false);
  assert.equal('appliedBeforeError' in failed, false);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, first.id)).etag, first.etag);
  await db.run(`CREATE TRIGGER reject_second BEFORE UPDATE ON items WHEN OLD.title='Outside'
    BEGIN SELECT RAISE(ABORT,'forced rollback'); END`);
  assert.equal((await call('organize_tasks', { updates })).ok, false);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, first.id)).etag, first.etag);
  await db.run('DROP TRIGGER reject_second');
  assert.equal((await call('organize_tasks', { updates })).count, 2);
});

test('MCP v2.1 tier schemas, direct triage, protected proposals and workspace rhythm', async t => {
  const db = new NodeSqliteAdapter(':memory:');
  t.after(() => db.close());
  await runMigrations(db);
  const engine = new FolioEngine({ db });
  const pepper = randomHex(32);
  const { plaintextToken } = await createCapabilityToken(db, pepper, { name: 'Agent', kind: 'agt',
    scopes: ['tasks:read','tasks:organize','tasks:create','capture:read','proposals:create'] });
  const principal = await authenticateBearerToken(db, pepper, plaintextToken, { surface: 'mcp' });
  const server = createFolioMcpServer(engine, principal);
  const client = new Client({ name: 'test', version: '2.1' });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const { tools } = await client.listTools();
  const fields = name => tools.find(tool => tool.name === name).inputSchema.properties;
  for (const schema of [fields('triage_capture').items.items.properties, fields('organize_tasks'),
    fields('organize_tasks').updates.items.properties, fields('propose_changes').operations.items.properties.patch.properties]) {
    assert.deepEqual(schema.remindTier.enum, ['passive','standard','alarm']);
  }
  const rhythm = { dayStartTime: '10:10', eveningTime: '20:20', morningBriefingEnabled: false,
    eveningBriefingEnabled: true, briefingChannel: 'telegram' };
  await engine.updateSettings(OWNER_PRINCIPAL, rhythm);
  const { capture } = await engine.appendCapture(OWNER_PRINCIPAL, { rawText: 'alarm' });
  const result = await call('triage_capture', { captureId: capture.id,
    items: [{ title: 'alarm', remindAt: '2031-02-02T00:00Z', remindTier: 'alarm' }] });
  const [created] = result.createdItems;
  assert.equal(created.remindTier, 'alarm');
  const snap = await call('get_context_snapshot');
  for (const [key, value] of Object.entries(rhythm)) assert.equal(snap[key], value);
  assert.equal(snap.todayItems[0].remindTier, 'alarm');
  const batch = await call('organize_tasks', { updates: [{ itemId: created.id, ifMatchEtag: created.etag, remindTier: 'passive' }] });
  assert.equal(batch.results[0].remindTier, 'passive');
  const { item } = await engine.updateItem(OWNER_PRINCIPAL, created.id, { remindTier: 'standard' });
  const target = { itemId: item.id, ifMatchEtag: item.etag };
  assert.equal((await call('organize_tasks', { ...target, remindTier: 'alarm' })).mode, 'proposed');
  const proposal = await call('propose_changes', { operations: [{ ...target, op: 'update_item', patch: { remindTier: 'passive' } }] });
  assert.match(proposal.proposal.serverDiffSummary, /常规.*静默/);
});
