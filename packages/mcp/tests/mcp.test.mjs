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
