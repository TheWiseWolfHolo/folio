import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  authenticateBearerToken,
  createCapabilityToken,
  decryptBackupEnvelope,
  nextOccurrence,
  RecurrenceRuleSchema,
  SCHEMA_STATEMENTS,
  snoozeTime,
  todayStartMs,
  decryptField,
  encryptField,
  FolioEngine,
  FolioError,
  generateOpaqueToken,
  hashOwnerPassphrase,
  OWNER_PRINCIPAL,
  parseAndVerifyTokenSyntax,
  randomHex,
  revokeCapabilityToken,
  runMigrations,
  tokenizeForFts,
  verifyOwnerPassphrase,
} from '../dist/index.js';
import { NodeSqliteAdapter } from '../dist/db/node-sqlite.js';
import { LocalFsArchiveAdapter } from '../dist/archive/local-fs.js';

async function createTestHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'folio-core-test-'));
  const db = new NodeSqliteAdapter(join(dir, 'folio.db'));
  await runMigrations(db);
  const archive = new LocalFsArchiveAdapter(join(dir, 'archive'));
  const pepper = randomHex(32);
  const encryptionKey = randomHex(32);
  const engine = new FolioEngine({ db, archive, encryptionKey });
  return {
    dir,
    db,
    archive,
    pepper,
    encryptionKey,
    engine,
    cleanup: async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('crypto: opaque token CRC32 checksum, AES-256-GCM AAD binding, and passphrase hashing', async () => {
  const tok = generateOpaqueToken('agt', 'live');
  const parsed = parseAndVerifyTokenSyntax(tok.plaintext);
  assert.ok(parsed);
  assert.equal(parsed.kind, 'agt');
  assert.equal(parsed.keyId, tok.keyId);

  // Flipping last character must fail offline CRC32 check
  const tampered = tok.plaintext.slice(0, -1) + (tok.plaintext.endsWith('A') ? 'B' : 'A');
  assert.equal(parseAndVerifyTokenSyntax(tampered), null);

  // AES-256-GCM AAD binding prevents cross-record transplant
  const key = randomHex(32);
  const ct = await encryptField(key, '敏感私人备忘：银行卡密码提示', 'item:itm_1');
  assert.ok(ct.startsWith('enc:v1:'));
  assert.equal(await decryptField(key, ct, 'item:itm_1'), '敏感私人备忘：银行卡密码提示');
  await assert.rejects(() => decryptField(key, ct, 'item:itm_2'));

  // Passphrase PBKDF2 hash + verify
  const hash = await hashOwnerPassphrase('my-ultra-secret-pass', 20000);
  assert.equal(await verifyOwnerPassphrase('my-ultra-secret-pass', hash), true);
  assert.equal(await verifyOwnerPassphrase('wrong-pass', hash), false);
});

test('cjk-search: app_bigram_first handles 2-char Chinese words, mixed code tokens, and FTS5 recall', async () => {
  const tokens = tokenizeForFts('出差报销单 ERR_SSL 报错 机械键盘');
  assert.ok(tokens.includes('报销'));
  assert.ok(tokens.includes('键盘'));
  assert.ok(tokens.includes('err_ssl'));
  assert.ok(tokens.includes('ssl'));

  const h = await createTestHarness();
  try {
    await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: '上个月顺口提过想换一把静音机械键盘，还要整理出差报销单，顺便修一下 ERR_SSL 问题',
      kind: 'voice',
      sourceChannel: 'asr',
    });

    const hit1 = await h.engine.recallSearch(OWNER_PRINCIPAL, '报销');
    assert.equal(hit1.captures.length, 1);

    const hit2 = await h.engine.recallSearch(OWNER_PRINCIPAL, '键盘');
    assert.equal(hit2.captures.length, 1);

    // Special FTS5 operators in user query must never crash
    const hit3 = await h.engine.recallSearch(OWNER_PRINCIPAL, 'NOT -err_ssl : (报错)*');
    assert.equal(hit3.captures.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('zero-loss immutability: DB triggers physically block modifying or deleting raw_captures', async () => {
  const h = await createTestHarness();
  try {
    const { capture } = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: '这段原话绝对不能被任何人改掉或删掉',
      kind: 'voice',
      sourceChannel: 'ios_shortcut',
      idempotencyKey: 'idem-fixed-1',
    });

    // Idempotency deduplication returns exact same capture
    const dup = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: '这段原话绝对不能被任何人改掉或删掉',
      kind: 'voice',
      sourceChannel: 'ios_shortcut',
      idempotencyKey: 'idem-fixed-1',
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.capture.id, capture.id);

    // Attempting direct SQL UPDATE of raw_text must ABORT at trigger level
    await assert.rejects(
      () => h.db.run(`UPDATE raw_captures SET raw_text = 'tampered' WHERE id = ?1`, [capture.id]),
      /immutable/i
    );

    // Attempting direct SQL DELETE must ABORT at trigger level
    await assert.rejects(
      () => h.db.run(`DELETE FROM raw_captures WHERE id = ?1`, [capture.id]),
      /cannot be deleted/i
    );

    // Archive mirror receipt was written immutably
    assert.ok(capture.archiveKey);
    const archivedBytes = await h.archive.get(capture.archiveKey);
    assert.ok(archivedBytes && archivedBytes.length > 10);
  } finally {
    await h.cleanup();
  }
});

test('security & privacy: AES-256-GCM private vault, ai_hidden isolation, PAT blocked on MCP, and Kill Switch', async () => {
  const h = await createTestHarness();
  try {
    // Owner stores sensitive private capture and private item
    const privCap = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: '私密记录：体检报告与税务编号 998122',
      visibility: 'private',
      sourceChannel: 'web',
    });
    assert.equal(privCap.capture.encrypted, true);

    // Verify raw DB row stores ciphertext, NOT plaintext!
    const rawDbRow = await h.db.get(`SELECT raw_text FROM raw_captures WHERE id = ?1`, [
      privCap.capture.id,
    ]);
    assert.ok(rawDbRow?.raw_text.startsWith('enc:v1:'));
    assert.ok(!rawDbRow?.raw_text.includes('998122'));

    const privItem = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: '续费私人域名与医疗保险',
      bodyMd: '保单号 SECRET-7788',
      listSlug: 'private',
      horizon: 'vault',
    });
    assert.equal(privItem.visibility, 'private');
    assert.equal(privItem.encrypted, true);

    // Issue a scoped Agent token
    const { plaintextToken: agentToken, record: agentRec } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Cloud Secretary',
      kind: 'agt',
      scopes: ['capture:read', 'tasks:read', 'tasks:create', 'tasks:annotate', 'tasks:organize', 'proposals:create', 'runs:rollback'],
      dailyWriteLimit: 100,
      minuteWriteLimit: 20,
    });
    const agentPrincipal = await authenticateBearerToken(h.db, h.pepper, agentToken, { surface: 'mcp' });

    // Agent CANNOT see private captures, private items, or private list
    const agentLists = await h.engine.listLists(agentPrincipal);
    assert.equal(agentLists.some((l) => l.slug === 'private'), false);

    const agentCaps = await h.engine.listCaptures(agentPrincipal);
    assert.equal(agentCaps.length, 0);

    const agentSearch = await h.engine.recallSearch(agentPrincipal, '998122');
    assert.equal(agentSearch.items.length, 0);
    assert.equal(agentSearch.captures.length, 0);

    await assert.rejects(() => h.engine.getItemDetail(agentPrincipal, privItem.id), /not found/i);

    // Owner CAN still find private item via owner recallSearch
    const ownerSearch = await h.engine.recallSearch(OWNER_PRINCIPAL, 'SECRET-7788');
    assert.equal(ownerSearch.items.length, 1);

    // Human PAT is blocked on MCP surface
    const { plaintextToken: patToken } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Owner PAT',
      kind: 'pat',
      scopes: ['tasks:read', 'tokens:admin'],
    });
    await assert.rejects(
      () => authenticateBearerToken(h.db, h.pepper, patToken, { surface: 'mcp' }),
      /blocked on MCP/i
    );

    // Non-PAT token cannot be created with human-only scope
    await assert.rejects(
      () =>
        createCapabilityToken(h.db, h.pepper, {
          name: 'Bad Agent',
          kind: 'agt',
          scopes: ['tasks:read', 'tokens:admin'],
        }),
      /human-only/i
    );

    // Global Agent Write Kill Switch pauses Agent writes immediately without revoking token
    await h.engine.updateSettings(OWNER_PRINCIPAL, { agentWritesEnabled: false });
    await assert.rejects(
      () => h.engine.createItem(agentPrincipal, { title: 'Blocked while paused' }),
      /Kill Switch/i
    );

    // Revoking token blocks auth
    assert.equal(await revokeCapabilityToken(h.db, agentRec.id), true);
    await assert.rejects(() => authenticateBearerToken(h.db, h.pepper, agentToken), /revoked/i);
  } finally {
    await h.cleanup();
  }
});

test('agent triage, Tier-2 proposal with server diff, ETag 412 guard, conflict-safe rollback & encrypted backup', async () => {
  const h = await createTestHarness();
  try {
    const { capture } = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: '明天得把 Cloudflare R2 备份脚本跑一遍，顺便想研究下 Awwwards 的排版，别忘了下周二前交房租',
      kind: 'voice',
      sourceChannel: 'asr',
    });

    const { plaintextToken: agentToken } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Triage Agent',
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
    const agent = await authenticateBearerToken(h.db, h.pepper, agentToken, { surface: 'mcp' });

    // Agent triages 1 voice dump into 2 structured items with provenance
    const triaged = await h.engine.triageCapture(agent, {
      captureId: capture.id,
      items: [
        {
          kind: 'task',
          title: '运行 Cloudflare R2 加密备份脚本',
          horizon: 'today',
          listSlug: 'deploy',
          firstStep: '打开终端检查 wrangler.toml 与 R2 bucket 权限',
          sourceQuote: '明天得把 Cloudflare R2 备份脚本跑一遍',
          energyLevel: 'medium',
          effortMin: 20,
          aiTags: ['r2', 'backup'],
        },
        {
          kind: 'idea',
          title: '研究 Awwwards 编辑部排版与留白节奏',
          horizon: 'vault',
          listSlug: 'concepts',
          sourceQuote: '顺便想研究下 Awwwards 的排版',
          stance: 'tentative',
          confidence: 0.82,
        },
      ],
    });
    assert.equal(triaged.createdItems.length, 2);
    assert.equal(triaged.capture.triageState, 'triaged');
    assert.equal(triaged.createdItems[0].authoredBy, 'agent');

    // Human claims sovereignty over item 0 by editing its title
    const item0 = triaged.createdItems[0];
    const claimed = await h.engine.updateItem(OWNER_PRINCIPAL, item0.id, {
      title: '核对 Cloudflare R2 备份并验证解密恢复',
    });
    assert.equal(claimed.mode, 'applied');
    assert.equal(claimed.item.authoredBy, 'human');

    // Agent tries to update with stale ETag -> 412 Precondition Failed
    await assert.rejects(
      () =>
        h.engine.updateItem(agent, item0.id, {
          horizon: 'soon',
          ifMatchEtag: item0.etag,
        }),
      (err) => err instanceof FolioError && err.httpStatus === 412 && err.code === 5
    );

    // Agent tries to rewrite human-authored title with fresh ETag -> automatically routed to Tier-2 Proposal!
    const routed = await h.engine.updateItem(agent, item0.id, {
      title: 'Agent 想擅自改标题',
      ifMatchEtag: claimed.item.etag,
      reason: 'Refine wording',
    });
    assert.equal(routed.mode, 'proposed');
    assert.ok(routed.proposal.serverDiffSummary.includes('Agent 想擅自改标题'));

    // Human approves proposal
    const approved = await h.engine.approveProposal(OWNER_PRINCIPAL, routed.proposal.id);
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.appliedItems[0].title, 'Agent 想擅自改标题');

    // Rollback the triage run: item0 was edited by human -> PROTECTED; item1 -> archived safely!
    const rolled = await h.engine.rollbackRun(agent, triaged.runId);
    assert.equal(rolled.skippedConflicts.length, 1);
    assert.equal(rolled.skippedConflicts[0].entityId, item0.id);
    const item1After = await h.engine.getItemDetail(OWNER_PRINCIPAL, triaged.createdItems[1].id);
    assert.equal(item1After.status, 'archived');

    // Encrypted backup export + integrity verify
    const backup = await h.engine.exportEncryptedBackup(OWNER_PRINCIPAL);
    assert.ok(backup.archiveKey);
    const verified = await h.engine.verifyEncryptedBackup(backup.envelope);
    assert.equal(verified.valid, true);
    assert.equal(verified.counts.captures, 1);
  } finally {
    await h.cleanup();
  }
});

test('security audit regressions: enc:v1 spoofing, scoped PAT, multi-field scopes, propose_only, cross-actor idem, private mirror cleanup & traversal', async () => {
  const h = await createTestHarness();
  try {
    // 1. Plaintext capture starting with `enc:v1:` must NEVER attempt decryption or crash (B7)
    const spoof = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: 'enc:v1:not-really-ciphertext:12345',
      kind: 'text',
      sourceChannel: 'web',
    });
    assert.equal(spoof.capture.encrypted, false);
    assert.equal(spoof.capture.rawText, 'enc:v1:not-really-ciphertext:12345');

    // 2. Private item without encryptionKey must FAIL CLOSED (B13)
    const noKeyEngine = new FolioEngine({ db: h.db, archive: h.archive, encryptionKey: null });
    await assert.rejects(
      () => noKeyEngine.createItem(OWNER_PRINCIPAL, { title: 'Should fail closed', listSlug: 'private', visibility: 'private' }),
      /FOLIO_ENCRYPTION_KEY/i
    );

    // 3. Moving standard item into private vault deletes plaintext mirror & encrypts child steps (B13)
    const stdItem = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Standard then private',
      horizon: 'today',
      listSlug: 'inbox',
      steps: [{ title: 'Sensitive sub-step 7744' }],
    });
    const oldMirrorKey = `mirror/items/today/${stdItem.id}.md`;
    assert.ok(await h.archive.head(oldMirrorKey));
    const movedPriv = await h.engine.updateItem(OWNER_PRINCIPAL, stdItem.id, {
      listSlug: 'private',
      visibility: 'private',
    });
    assert.equal(movedPriv.mode, 'applied');
    assert.equal(await h.archive.head(oldMirrorKey), null);
    const rawStep = await h.db.get(`SELECT title FROM steps WHERE item_id = ?1`, [stdItem.id]);
    assert.ok(String(rawStep?.title).startsWith('enc:v1:'));
    assert.ok(!String(rawStep?.title).includes('7744'));
    const hydratedPriv = await h.engine.getItemDetail(OWNER_PRINCIPAL, stdItem.id);
    assert.equal(hydratedPriv.steps?.[0]?.title, 'Sensitive sub-step 7744');

    // 4. Scoped PAT cannot bypass allowedLists, private vault, getSyncDelta, or missing human-only scopes (B3 + Final Block #1)
    const { plaintextToken: scopedPat } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Read-only AI PAT',
      kind: 'pat',
      scopes: ['tasks:read'],
      allowedLists: ['ai'],
    });
    const patPrincipal = await authenticateBearerToken(h.db, h.pepper, scopedPat, { surface: 'http' });
    assert.equal(patPrincipal.kind, 'token');
    await assert.rejects(() => h.engine.getItemDetail(patPrincipal, stdItem.id), /not found/i);
    await assert.rejects(() => h.engine.updateSettings(patPrincipal, { todayCapacityLimit: 3 }), /human-only/i);
    await assert.rejects(() => h.engine.getSyncDelta(patPrincipal, 0), /interactive owner/i);

    // 5. Cross-actor idempotency key isolation (B6)
    await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: 'Owner private-ish note with shared key',
      idempotencyKey: 'shared-idem-1',
    });
    const { plaintextToken: capTok } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Blind Shortcut',
      kind: 'cap',
      scopes: ['capture:append'],
    });
    const capPrincipal = await authenticateBearerToken(h.db, h.pepper, capTok, { surface: 'http' });
    const capSecond = await h.engine.appendCapture(capPrincipal, {
      rawText: 'Shortcut own note',
      idempotencyKey: 'shared-idem-1',
    });
    assert.equal(capSecond.deduplicated, false);
    assert.equal(capSecond.capture.rawText, 'Shortcut own note');

    // 6. Multi-field scope enforcement: tasks:complete alone CANNOT piggyback title/listSlug (B9)
    const pubItem = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Public task for scope check',
      horizon: 'today',
      listSlug: 'ai',
      steps: [{ title: 'Human step' }],
    });
    const { plaintextToken: compTok } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Completer Only',
      kind: 'agt',
      scopes: ['tasks:read', 'tasks:complete'],
    });
    const compPrincipal = await authenticateBearerToken(h.db, h.pepper, compTok, { surface: 'mcp' });
    await assert.rejects(
      () =>
        h.engine.updateItem(compPrincipal, pubItem.id, {
          status: 'done',
          listSlug: 'deploy',
          ifMatchEtag: pubItem.etag,
        }),
      /tasks:organize/i
    );

    // 7. toggleStep rejects non-owner acceptanceState & human step title rewrite (B11)
    const humanStepId = pubItem.steps[0].id;
    await assert.rejects(
      () =>
        h.engine.toggleStep(compPrincipal, pubItem.id, humanStepId, {
          acceptanceState: 'dismissed',
          ifMatchEtag: pubItem.etag,
        }),
      /human-only/i
    );

    // 8. propose_only token blocked on direct createItem, annotateItem, addStep, rollbackRun (B11)
    const { plaintextToken: propOnlyTok } = await createCapabilityToken(h.db, h.pepper, {
      name: 'Propose Only Agent',
      kind: 'agt',
      writeMode: 'propose_only',
      scopes: ['tasks:read', 'tasks:create', 'tasks:annotate', 'tasks:organize', 'proposals:create', 'proposals:read', 'runs:rollback'],
    });
    const propOnly = await authenticateBearerToken(h.db, h.pepper, propOnlyTok, { surface: 'mcp' });
    await assert.rejects(() => h.engine.createItem(propOnly, { title: 'Blocked' }), /propose_only/i);
    await assert.rejects(() => h.engine.annotateItem(propOnly, { itemId: pubItem.id, appendNote: 'Blocked' }), /propose_only/i);
    await assert.rejects(() => h.engine.addStep(propOnly, pubItem.id, { title: 'Blocked' }), /propose_only/i);

    // 9. getSyncDelta restricted to interactive owner (B4 + Final Block #1)
    await assert.rejects(() => h.engine.getSyncDelta(compPrincipal, 0), /interactive owner/i);

    // 10. Full-column raw_captures immutability trigger (B16)
    await assert.rejects(
      () => h.db.run(`UPDATE raw_captures SET visibility = 'private' WHERE id = ?1`, [spoof.capture.id]),
      /immutable/i
    );

    // 11. Windows cross-drive / colon / null-byte traversal blocked on LocalFsArchiveAdapter (B12)
    await assert.rejects(() => h.archive.get('D:/secret.txt'), /forbidden|traversal/i);
    await assert.rejects(() => h.archive.get('foo\0bar.txt'), /forbidden|traversal/i);
    await assert.rejects(() => h.archive.get('../../outside.txt'), /traversal/i);

    // 12. Full Owner Device PAT unlocks private vault, human authorship & sync delta while staying blocked on MCP; non-PAT cannot request private:access/realtime:sync
    await assert.rejects(
      () =>
        createCapabilityToken(h.db, h.pepper, {
          name: 'Sneaky Agent',
          kind: 'agt',
          scopes: ['tasks:read', 'private:access'],
        }),
      /human-only/i
    );
    await assert.rejects(
      () =>
        createCapabilityToken(h.db, h.pepper, {
          name: 'Sneaky Realtime Agent',
          kind: 'agt',
          scopes: ['tasks:read', 'realtime:sync'],
        }),
      /human-only/i
    );
    const { ALL_SCOPES } = await import('../dist/index.js');
    const devicePat = await createCapabilityToken(h.db, h.pepper, {
      name: 'Personal iPhone',
      kind: 'pat',
      scopes: [...ALL_SCOPES],
      writeMode: 'direct_safe',
      allowedLists: [],
      dailyWriteLimit: 10000,
      minuteWriteLimit: 120,
    });
    const devicePrincipal = await authenticateBearerToken(h.db, h.pepper, devicePat.plaintextToken, { surface: 'http' });
    const privFromDevice = await h.engine.getItemDetail(devicePrincipal, stdItem.id);
    assert.equal(privFromDevice.steps?.[0]?.title, 'Sensitive sub-step 7744');
    const createdByDevice = await h.engine.createItem(devicePrincipal, {
      title: 'Created from iPhone PAT',
      listSlug: 'private',
      visibility: 'private',
    });
    assert.equal(createdByDevice.authoredBy, 'human');
    assert.equal(createdByDevice.encrypted, true);
    const deltaFromDevice = await h.engine.getSyncDelta(devicePrincipal, 0);
    assert.ok(deltaFromDevice.events.length >= 1);
    await assert.rejects(
      () => authenticateBearerToken(h.db, h.pepper, devicePat.plaintextToken, { surface: 'mcp' }),
      /blocked on MCP/i
    );
    await revokeCapabilityToken(h.db, devicePat.record.id);
    await assert.rejects(
      () => authenticateBearerToken(h.db, h.pepper, devicePat.plaintextToken, { surface: 'http' }),
      /revoked/i
    );

    // 13. Concurrent updateItem CAS, private capture triage propagation, audit redaction, capturedAt sanitization, proposal state lock & tag/title rollback
    const raceItem = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Race target',
      horizon: 'today',
      listSlug: 'ai',
      tags: ['v1'],
    });
    const [r1, r2] = await Promise.allSettled([
      h.engine.updateItem(OWNER_PRINCIPAL, raceItem.id, { title: 'Winner A', ifMatchEtag: raceItem.etag }),
      h.engine.updateItem(OWNER_PRINCIPAL, raceItem.id, { title: 'Winner B', ifMatchEtag: raceItem.etag }),
    ]);
    assert.equal([r1, r2].filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal([r1, r2].filter((r) => r.status === 'rejected').length, 1);

    // Private capture triage propagates private visibility & blocks double triage
    const privCap = await h.engine.appendCapture(OWNER_PRINCIPAL, {
      rawText: 'Secret bank account note 998877',
      visibility: 'private',
      capturedAt: '(../../..)2026-01-01',
    });
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(privCap.capture.capturedAt));
    const triagedPriv = await h.engine.triageCapture(OWNER_PRINCIPAL, {
      captureId: privCap.capture.id,
      items: [{ title: 'Follow up bank', listSlug: 'inbox', horizon: 'today' }],
    });
    assert.equal(triagedPriv.createdItems[0].visibility, 'private');
    assert.equal(triagedPriv.createdItems[0].encrypted, true);
    await assert.rejects(
      () =>
        h.engine.triageCapture(OWNER_PRINCIPAL, {
          captureId: privCap.capture.id,
          items: [{ title: 'Duplicate triage', listSlug: 'inbox', horizon: 'today' }],
        }),
      /already been triaged/i
    );

    // Moving standard item to private scrubs prior plaintext audit rows
    const scrubItem = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Plaintext secret 556677',
      listSlug: 'ai',
      horizon: 'today',
    });
    await h.engine.updateItem(OWNER_PRINCIPAL, scrubItem.id, { listSlug: 'private', visibility: 'private' });
    const scrubAudit = await h.db.all(`SELECT before_json, after_json FROM audit_events WHERE entity_id = ?1`, [scrubItem.id]);
    assert.ok(scrubAudit.every((r) => !String(r.after_json).includes('556677') && !String(r.before_json ?? '').includes('556677')));

    // Proposal with 2 ops on same item succeeds cleanly and cannot be rejected after approval
    const propTarget = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Proposal target',
      listSlug: 'ai',
      horizon: 'today',
    });
    const multiProp = await h.engine.createProposal(OWNER_PRINCIPAL, {
      operations: [
        { op: 'update_item', itemId: propTarget.id, ifMatchEtag: propTarget.etag, patch: { tags: ['alpha'] } },
        { op: 'update_item', itemId: propTarget.id, ifMatchEtag: propTarget.etag, patch: { effortMin: 20 } },
      ],
    });
    const approved = await h.engine.approveProposal(OWNER_PRINCIPAL, multiProp.id);
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.appliedItems.length, 2);
    await assert.rejects(() => h.engine.rejectProposal(OWNER_PRINCIPAL, multiProp.id), /already approved/i);

    // Rollback faithfully restores agent-edited title and tags
    const rbTarget = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Original title',
      listSlug: 'ai',
      horizon: 'today',
      tags: ['orig'],
    });
    const rbUpdate = await h.engine.updateItem(OWNER_PRINCIPAL, rbTarget.id, {
      title: 'Changed title',
      tags: ['changed'],
      ifMatchEtag: rbTarget.etag,
    });
    assert.equal(rbUpdate.mode, 'applied');
    const rbRes = await h.engine.rollbackRun(OWNER_PRINCIPAL, rbUpdate.runId);
    assert.equal(rbRes.revertedCount, 1);
    const afterRb = await h.engine.getItemDetail(OWNER_PRINCIPAL, rbTarget.id);
    assert.equal(afterRb.title, 'Original title');
    assert.deepEqual(afterRb.tags, ['orig']);

    // 14. Private tags excluded from knownTags, proposal redacted on private move, and owner PAT rotation preserves capture idempotency
    await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Private medical record',
      listSlug: 'private',
      visibility: 'private',
      horizon: 'today',
      tags: ['secret-diagnosis-xyz'],
    });
    const snapCheck = await h.engine.getContextSnapshot(OWNER_PRINCIPAL);
    assert.equal(snapCheck.knownTags.includes('secret-diagnosis-xyz'), false);

    const propLeakTarget = await h.engine.createItem(OWNER_PRINCIPAL, {
      title: 'Public before secret 881122',
      listSlug: 'ai',
      horizon: 'today',
    });
    const leakProp = await h.engine.createProposal(OWNER_PRINCIPAL, {
      operations: [
        { op: 'update_item', itemId: propLeakTarget.id, ifMatchEtag: propLeakTarget.etag, patch: { title: 'Edited 881122' } },
      ],
    });
    await h.engine.updateItem(OWNER_PRINCIPAL, propLeakTarget.id, { listSlug: 'private', visibility: 'private' });
    const afterMaskProps = await h.engine.listProposals(OWNER_PRINCIPAL, 'pending');
    const foundMaskProp = afterMaskProps.find((p) => p.id === leakProp.id);
    assert.ok(foundMaskProp);
    assert.equal(foundMaskProp.serverDiffSummary.includes('881122'), false);

    const rotPatA = await createCapabilityToken(h.db, h.pepper, {
      name: 'iPhone PAT A',
      kind: 'pat',
      scopes: [...ALL_SCOPES],
      writeMode: 'direct_safe',
    });
    const rotPatB = await createCapabilityToken(h.db, h.pepper, {
      name: 'iPhone PAT B',
      kind: 'pat',
      scopes: [...ALL_SCOPES],
      writeMode: 'direct_safe',
    });
    const pA = await authenticateBearerToken(h.db, h.pepper, rotPatA.plaintextToken, { surface: 'http' });
    const pB = await authenticateBearerToken(h.db, h.pepper, rotPatB.plaintextToken, { surface: 'http' });
    const capFirst = await h.engine.appendCapture(pA, { rawText: 'Rotated device capture', idempotencyKey: 'rot-key-1' });
    const capReplay = await h.engine.appendCapture(pB, { rawText: 'Rotated device capture', idempotencyKey: 'rot-key-1' });
    assert.equal(capReplay.deduplicated, true);
    assert.equal(capReplay.capture.id, capFirst.capture.id);
  } finally {
    await h.cleanup();
  }
});

test('calendar: Shanghai midnight, DST, local presets and strict recurrence rules', () => {
  const zone = 'Asia/Shanghai';
  const now = Date.parse('2025-01-31T15:01:00Z');
  assert.equal(todayStartMs(zone, now), Date.parse('2025-01-30T16:00:00Z'));
  assert.equal(todayStartMs(zone, now + 3_600_000), Date.parse('2025-01-31T16:00:00Z'));
  assert.equal(todayStartMs('America/New_York', Date.parse('2025-03-09T18:00Z')), Date.parse('2025-03-09T05:00Z'));
  assert.equal(snoozeTime('tonight', zone, now), '2025-02-01T12:00:00.000Z');
  assert.equal(snoozeTime('tomorrow_9am', zone, now), '2025-02-01T01:00:00.000Z');
  assert.equal(snoozeTime('1h', zone, now), '2025-01-31T16:01:00.000Z');
  assert.equal(RecurrenceRuleSchema.parse('weekly:7,1,1,3'), 'weekly:1,3,7');
  for (const invalid of ['monthly:0', 'monthly:32', 'weekly:0', 'weekly:1,', 'weekly:8', 'after_done:366', 'daily:1', 'after_done:0']) {
    assert.equal(RecurrenceRuleSchema.safeParse(invalid).success, false);
  }
  for (const [rule, expected] of [
    ['daily', '2025-02-01'], ['weekdays', '2025-02-03'], ['weekly:2,4', '2025-02-04'],
    ['monthly:31', '2025-02-28'], ['after_done:365', '2026-01-31'],
  ]) {
    assert.equal(nextOccurrence(rule, '2020-01-01T01:47:42Z', zone, now).remindAt, expected + 'T01:47:00.000Z');
  }
  assert.equal(nextOccurrence('daily', '2025-03-08T14:30Z', 'America/New_York', Date.parse('2025-03-08T15:00Z')).remindAt,
    '2025-03-09T13:30:00.000Z');
  // B3 regressions: early completion advances past scheduled date; missed monthly picks upcoming target in current month
  assert.equal(
    nextOccurrence('daily', '2026-02-04T01:00:00Z', zone, Date.parse('2026-02-03T12:00:00Z')).remindAt,
    '2026-02-05T01:00:00.000Z'
  );
  assert.equal(
    nextOccurrence('weekly:5', '2026-02-06T01:00:00Z', zone, Date.parse('2026-02-05T12:00:00Z')).remindAt,
    '2026-02-13T01:00:00.000Z'
  );
  assert.equal(
    nextOccurrence('monthly:15', '2026-03-15T01:00:00Z', zone, Date.parse('2026-02-20T12:00:00Z')).remindAt,
    '2026-04-15T01:00:00.000Z'
  );
  assert.equal(
    nextOccurrence('monthly:15', '2026-01-15T01:00:00Z', zone, Date.parse('2026-02-03T12:00:00Z')).remindAt,
    '2026-02-15T01:00:00.000Z'
  );
});

test('reminder provenance survives Agent no-ops and approved changes, rollback and migration', async t => {
  const h = await createTestHarness();
  t.after(h.cleanup);
  const { engine, db } = h;
  const { plaintextToken } = await createCapabilityToken(db, h.pepper, {
    name: 'Agent', kind: 'agt', scopes: ['tasks:read', 'tasks:create', 'tasks:organize', 'runs:rollback'],
  });
  const agent = await authenticateBearerToken(db, h.pepper, plaintextToken);
  const when = '2032-05-01T00:00:00.000Z';
  const item = await engine.createItem(agent, { title: 'agent' });
  // W6 regression: Z without .000 canonicalizes to .000Z
  const first = await engine.updateItem(agent, item.id, { remindAt: '2032-05-01T00:00:00Z', ifMatchEtag: item.etag });
  assert.equal(first.item.remindAt, when);
  assert.equal(first.item.remindOrigin, 'agent');
  await engine.rollbackRun(agent, first.runId);
  assert.equal((await engine.getItemDetail(agent, item.id)).remindAt, null);
  await engine.updateItem(OWNER_PRINCIPAL, item.id, { remindAt: when });
  await runMigrations(db);
  const human = await engine.getItemDetail(agent, item.id);
  assert.equal(human.remindOrigin, 'human');
  const same = await engine.updateItem(agent, item.id, { remindAt: '2032-05-01T00:00:00Z', ifMatchEtag: human.etag });
  assert.equal(same.item.remindOrigin, 'human');
  for (const remindAt of [null, '2033-05-01T02:00:00.000Z']) {
    const result = await engine.updateItem(agent, item.id, { remindAt, ifMatchEtag: same.item.etag });
    assert.equal(result.mode, 'proposed');
    assert.equal((await engine.getItemDetail(agent, item.id)).remindAt, when);
    if (remindAt) {
      const { appliedItems: [approved] } = await engine.approveProposal(OWNER_PRINCIPAL, result.proposal.id);
      assert.equal(approved.remindOrigin, 'human');
      assert.equal(approved.remindAt, remindAt);
    }
  }
  // B1 regression: Agent cannot alter recurrenceRule on a human/scheduled/recurring item without approval
  const recOwned = await engine.createItem(OWNER_PRINCIPAL, {
    title: 'daily meds',
    remindAt: '2026-12-01T01:00:00Z',
    recurrenceRule: 'daily',
  });
  const tamperRec = await engine.updateItem(agent, recOwned.id, {
    recurrenceRule: 'after_done:365',
    ifMatchEtag: recOwned.etag,
  });
  assert.equal(tamperRec.mode, 'proposed');
  const wipeRec = await engine.updateItem(agent, recOwned.id, {
    recurrenceRule: null,
    ifMatchEtag: recOwned.etag,
  });
  assert.equal(wipeRec.mode, 'proposed');
});

test('recurrence: atomic completion creates one encrypted next item, skips missed dates and existing open siblings', async t => {
  const h = await createTestHarness();
  t.after(h.cleanup);
  const { db, engine } = h;
  const owner = OWNER_PRINCIPAL;
  const item = await engine.createItem(owner, {
    title: 'private recurring', bodyMd: 'secret', listSlug: 'private', horizon: 'now',
    remindAt: '2020-01-01T00:34:00Z', recurrenceRule: 'daily',
  });
  assert.equal(item.recurrenceSeq, 1);
  assert.match(item.recurrenceSeriesId, /^rec_/);
  const complete = () => engine.updateItem(owner, item.id, { status: 'done', ifMatchEtag: item.etag });
  const results = await Promise.allSettled([complete(), complete()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.httpStatus, 412);
  const result = results.find(r => r.status === 'fulfilled').value;
  const next = await engine.getItemDetail(owner, result.nextOccurrenceItemId);
  assert.equal(next.title, item.title);
  assert.equal(next.bodyMd, item.bodyMd);
  assert.equal(next.recurrenceSeq, 2);
  assert.equal(next.horizon, 'soon');
  assert.equal(next.remindAt, nextOccurrence('daily', item.remindAt, 'Asia/Shanghai', Date.parse(result.item.completedAt)).remindAt);
  assert.equal(next.remindOrigin, 'human');
  assert.equal(next.encrypted, true);
  assert.equal((await engine.updateItem(owner, item.id, { status: 'done' })).nextOccurrenceItemId, undefined);
  // B2 regression: reopening #1 archives untouched #2 so only 1 open exists, and re-completing #1 cleanly creates #3
  await engine.updateItem(owner, item.id, { status: 'open' });
  const openAfterReopen = await db.all(
    "SELECT id FROM items WHERE recurrence_series_id=?1 AND status NOT IN ('done','wont_do','archived')",
    [item.recurrenceSeriesId]
  );
  assert.equal(openAfterReopen.length, 1);
  assert.equal(openAfterReopen[0].id, item.id);
  const recompleted = await engine.updateItem(owner, item.id, { status: 'done' });
  assert.ok(recompleted.nextOccurrenceItemId);
  const seq3 = await engine.getItemDetail(owner, recompleted.nextOccurrenceItemId);
  assert.equal(seq3.recurrenceSeq, 3);
  await assert.rejects(db.run('UPDATE items SET recurrence_seq=1 WHERE id=?1', [next.id]), /UNIQUE/);

  // B2 rollback regressions (standard recurring item completed by owner AND by Agent)
  const stdRec = await engine.createItem(owner, {
    title: 'std recurring',
    remindAt: '2020-01-01T00:34:00Z',
    recurrenceRule: 'daily',
  });
  const ownerDone = await engine.updateItem(owner, stdRec.id, { status: 'done' });
  assert.ok(ownerDone.nextOccurrenceItemId);
  await engine.rollbackRun(owner, ownerDone.runId);
  const openAfterOwnerRb = await db.all(
    "SELECT id FROM items WHERE recurrence_series_id=?1 AND status NOT IN ('done','wont_do','archived')",
    [stdRec.recurrenceSeriesId]
  );
  assert.equal(openAfterOwnerRb.length, 1);
  assert.equal(openAfterOwnerRb[0].id, stdRec.id);
  // Agent completes human recurring item, then rolls back -> child archived & parent reopened, chain stays intact
  const { plaintextToken } = await createCapabilityToken(db, h.pepper, {
    name: 'RecAgent', kind: 'agt', scopes: ['tasks:read', 'tasks:complete', 'runs:rollback'],
  });
  const recAgent = await authenticateBearerToken(db, h.pepper, plaintextToken);
  const latestStd = await engine.getItemDetail(recAgent, stdRec.id);
  const agentDone = await engine.updateItem(recAgent, stdRec.id, { status: 'done', ifMatchEtag: latestStd.etag });
  assert.ok(agentDone.nextOccurrenceItemId);
  await engine.rollbackRun(recAgent, agentDone.runId);
  const openAfterAgentRb = await db.all(
    "SELECT id FROM items WHERE recurrence_series_id=?1 AND status NOT IN ('done','wont_do','archived')",
    [stdRec.recurrenceSeriesId]
  );
  assert.equal(openAfterAgentRb.length, 1);
  assert.equal(openAfterAgentRb[0].id, stdRec.id);
  const afterRbComplete = await engine.updateItem(owner, stdRec.id, { status: 'done' });
  assert.ok(afterRbComplete.nextOccurrenceItemId);
  assert.equal((await engine.getItemDetail(owner, afterRbComplete.nextOccurrenceItemId)).recurrenceSeq, 4);
  const plain = await engine.createItem(owner, { title: 'plain' });
  const added = await engine.updateItem(owner, plain.id, { recurrenceRule: 'weekly:5,2,2' });
  assert.equal(added.item.recurrenceRule, 'weekly:2,5');
  assert.equal(added.item.recurrenceSeq, 1);
  assert.equal((await engine.updateItem(owner, plain.id, { recurrenceRule: null })).item.recurrenceSeriesId, null);
});

test('encrypted backup includes complete attachment inventory and verified counts', async t => {
  const h = await createTestHarness();
  t.after(h.cleanup);
  const owner = OWNER_PRINCIPAL;
  const item = await h.engine.createItem(owner, { title: 'x', visibility: 'private', steps: [{ title: 'step' }] });
  const att = await h.engine.createAttachment(owner, {
    itemId: item.id, filename: 'private.jpg', mimeType: 'image/jpeg', bytes: new Uint8Array([1, 2]),
  });
  const { counts, envelope } = await h.engine.exportEncryptedBackup(owner);
  assert.equal(counts.attachments, 1);
  assert.equal((await h.engine.verifyEncryptedBackup(envelope)).counts.attachments, 1);
  assert.equal(JSON.stringify(envelope).includes('private.jpg'), false);
  const restored = await decryptBackupEnvelope(h.encryptionKey, envelope);
  assert.deepEqual(restored.attachments, [att]);
  assert.equal(restored.items[0].steps[0].title, 'step');
});

test('queryItems hydrates 200 items with two ordered child reads, including encrypted and empty children', async t => {
  const h = await createTestHarness();
  t.after(h.cleanup);
  const { engine, db } = h;
  const owner = OWNER_PRINCIPAL;
  const expected = [];
  for (const visibility of ['standard', 'private']) {
    const item = await engine.createItem(owner, {
      title: visibility, visibility, steps: [{ title: visibility + ' 1' }, { title: visibility + ' 2' }],
    });
    await engine.annotateItem(owner, { itemId: item.id, annotationContent: 'first ' + visibility });
    await engine.annotateItem(owner, { itemId: item.id, annotationContent: 'second ' + visibility });
    expected.push(await engine.getItemDetail(owner, item.id));
  }
  await db.batch(Array.from({ length: 198 }, (_, i) => ({
    sql: `INSERT INTO items(id,kind,title,sort_rank,etag,created_by_actor_id,created_at,moved_at,updated_at)
          VALUES(?1,'task','empty','000','etag','act_owner',?2,?2,?2)`, params: ['empty' + i, new Date().toISOString()],
  })));
  const reads = t.mock.method(db, 'all');
  const items = await engine.queryItems(owner, { includeChildren: true, limit: 200 });
  assert.equal(items.length, 200);
  assert.equal(reads.mock.callCount(), 3);
  for (const table of ['steps', 'annotations']) {
    assert.equal(reads.mock.calls.filter(call => call.arguments[0].includes('FROM ' + table + ' ')).length, 1);
  }
  for (const detail of expected) assert.deepEqual(items.find(item => item.id === detail.id), detail);
  assert.equal(items.filter(item => !item.steps.length && !item.annotations.length).length, 198);
});

test('token usage is asynchronous and throttled for 60 seconds, even across parallel requests', async t => {
  const h = await createTestHarness();
  t.after(h.cleanup);
  const { db, pepper } = h;
  const { plaintextToken, record } = await createCapabilityToken(db, pepper, {
    name: 'usage', kind: 'agt', scopes: ['tasks:read'],
  });
  const pending = [];
  const auth = () => authenticateBearerToken(db, pepper, plaintextToken, { waitUntil: p => pending.push(p) });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const writes = t.mock.method(db, 'run');
  await Promise.all([auth(), auth(), auth()]);
  const results = await Promise.all(pending.splice(0));
  assert.equal(results.reduce((n, r) => n + r.changes, 0), 1);
  const firstCount = writes.mock.callCount();
  clock.mock.mockImplementation(() => now + 60_000);
  await auth();
  assert.equal(writes.mock.callCount(), firstCount);
  assert.equal(pending.length, 0);
  clock.mock.mockImplementation(() => now + 60_001);
  await auth();
  assert.equal(pending.length, 1);
  await Promise.all(pending.splice(0));
  const usage = await db.get('SELECT last_used_at FROM tokens WHERE id = ?1', [record.id]);
  assert.equal(Date.parse(usage.last_used_at), now + 60_001);
  clock.mock.mockImplementation(() => now + 120_002);
  const deferred = Promise.withResolvers();
  writes.mock.mockImplementation(() => deferred.promise);
  const warning = t.mock.method(console, 'warn', () => {});
  assert.equal((await auth()).tokenId, record.id);
  deferred.reject(new Error('usage write failed'));
  await Promise.all(pending);
  assert.equal(warning.mock.callCount(), 1);
});

test('schema version stamps only complete upgrades and skips all DDL on warm starts', async t => {
  const db = new NodeSqliteAdapter(':memory:');
  t.after(() => db.close());
  await db.run(`CREATE TABLE lists(id TEXT PRIMARY KEY, slug TEXT UNIQUE, name TEXT, ai_hidden INTEGER,
    sort_rank TEXT, created_at TEXT, updated_at TEXT)`);
  await db.run("INSERT INTO lists VALUES ('old','legacy','kept',0,'1','2020','2020')");
  assert.equal((await db.get('PRAGMA user_version')).user_version, 0);
  await runMigrations(db);
  const version = (await db.get('PRAGMA user_version')).user_version;
  assert.ok(version > 0);
  assert.deepEqual(await db.get("SELECT name,icon,pinned,authored_by FROM lists WHERE id='old'"),
    { name: 'kept', icon: 'folder', pinned: 0, authored_by: 'system' });
  assert.ok(await db.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_audit_reverts'"));
  const reads = t.mock.method(db, 'get');
  const all = t.mock.method(db, 'all');
  const batches = t.mock.method(db, 'batch');
  const writes = t.mock.method(db, 'run');
  await runMigrations(db);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(all.mock.callCount() + batches.mock.callCount() + writes.mock.callCount(), 0);
  await db.run('ALTER TABLE lists DROP COLUMN pinned');
  await db.run('ALTER TABLE items DROP COLUMN recurrence_rule');
  await runMigrations(db);
  assert.equal((await db.get("SELECT pinned FROM lists WHERE id='old'")).pinned, 0);
  assert.ok((await db.all('PRAGMA table_info(items)')).some(row => row.name === 'recurrence_rule'));
  const empty = new NodeSqliteAdapter(':memory:');
  t.after(() => empty.close());
  await empty.run('PRAGMA user_version = ' + version);
  await runMigrations(empty);
  assert.ok(await empty.get("SELECT 1 FROM settings WHERE key='workspace_rev'"));
});

test('D1 avoids PRAGMA user_version writes, retains a completed schema marker and propagates unrelated failures', async t => {
  const db = new NodeSqliteAdapter(':memory:');
  t.after(() => db.close());
  const d1 = {
    dialect: 'cloudflare-d1',
    async batch(stmts) {
      for (const s of stmts) {
        if (/pragma\s+user_version/i.test(s.sql)) throw new Error('D1 forbids PRAGMA user_version writes');
      }
      return db.batch(stmts);
    },
    run: db.run.bind(db),
    all: db.all.bind(db),
    async get(sql, params) {
      if (/pragma_user_version/i.test(sql)) throw new Error('D1 should not query pragma_user_version');
      return db.get(sql, params);
    },
  };
  await runMigrations(d1);
  const reads = t.mock.method(d1, 'get');
  const batches = t.mock.method(d1, 'batch');
  await runMigrations(d1);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(batches.mock.callCount(), 0);
  assert.ok(await db.get("SELECT 1 FROM settings WHERE key='schema_version'"));
  await assert.rejects(runMigrations({ ...d1, async get() { throw new Error('D1 unavailable'); } }), /D1 unavailable/);
});

test('migration keeps legacy reminders human-owned and cancels outstanding deliveries on close, edit or delete', async t => {
  const db = new NodeSqliteAdapter(':memory:');
  t.after(() => db.close());
  await db.batch(SCHEMA_STATEMENTS.filter(sql => !/reminder|telegram_updates/.test(sql)).map(sql => ({ sql })));
  await db.run("INSERT INTO actors(id,kind,display_name,created_at) VALUES('act_owner','human','owner','2020')");
  const remindAt = '2033-01-01T00:00:00Z';
  await db.run(`INSERT INTO items(id,kind,title,remind_at,sort_rank,etag,created_by_actor_id,created_at,moved_at,updated_at)
      VALUES('legacy','task','existing',?1,'1','legacy','act_owner','2020','2020','2020')`, [remindAt]);
  await runMigrations(db);
  await runMigrations(db);
  const engine = new FolioEngine({ db });
  const item = await engine.getItemDetail(OWNER_PRINCIPAL, 'legacy');
  assert.equal(item.title, 'existing');
  assert.equal(item.remindAt, remindAt);
  assert.equal(item.remindOrigin, 'human');
  assert.equal(item.recurrenceSeriesId, null);
  for (const patch of [{ status: 'archived' }, { status: 'done' }, { status: 'wont_do' }, { remindAt: null },
    { remindAt: '2034-05-01T00:00:00Z' }, null]) {
    const current = await engine.createItem(OWNER_PRINCIPAL, { title: 'cancel', remindAt });
    await db.run(`INSERT INTO reminder_deliveries(id,item_id,remind_at,channel,state,created_at,updated_at)
      VALUES(?1,?1,?2,'telegram','pending','2020','2020')`, [current.id, current.remindAt]);
    if (patch) await engine.updateItem(OWNER_PRINCIPAL, current.id, patch);
    else await db.run('DELETE FROM items WHERE id=?1', [current.id]);
    assert.equal((await db.get('SELECT state FROM reminder_deliveries WHERE item_id=?1', [current.id])).state, 'cancelled');
  }
});
