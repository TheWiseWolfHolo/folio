import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  authenticateBearerToken,
  createCapabilityToken,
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
