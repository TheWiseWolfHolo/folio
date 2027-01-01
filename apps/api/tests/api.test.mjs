import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ALL_SCOPES,
  CloudflareR2BindingAdapter,
  createCapabilityToken,
  FolioEngine,
  hashOwnerPassphrase,
  OWNER_PRINCIPAL,
  randomHex,
  runMigrations,
  todayStartMs,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { createFolioApp } from '../dist/app.js';
import { InMemoryRealtimeHub } from '../dist/realtime.js';
import { TelegramBot } from '../dist/telegram.js';
import { deliverDue, nextWakeup } from '../dist/reminder-scheduler.js';
import worker, { WorkspaceSyncDO } from '../dist/entry-cf.js';

test('api: fail-closed passphrase auth, CSRF/Origin guard on /mcp, Cloud-Agent MCP over Streamable HTTP & sync delta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'folio-api-test-'));
  const db = new NodeSqliteAdapter(join(dir, 'folio.db'));
  await runMigrations(db);
  const archive = new LocalFsArchiveAdapter(join(dir, 'archive'));
  const pepper = randomHex(32);
  const sessionSecret = randomHex(32);
  const encryptionKey = randomHex(32);
  const ownerHash = await hashOwnerPassphrase('super-strong-passphrase', 20000);
  const realtime = new InMemoryRealtimeHub();
  const seenEvents = [];
  realtime.subscribe((ev) => seenEvents.push(ev));

  const engine = new FolioEngine({
    db,
    archive,
    encryptionKey,
    onSyncEvent: (ev) => realtime.publish({ type: 'sync', ...ev, ts: new Date().toISOString() }),
  });

  const app = createFolioApp({
    engine,
    tokenPepper: pepper,
    sessionSecret,
    ownerPassphrase: ownerHash,
    allowLocalOwnerBypass: false,
    realtime,
  });

  try {
    // 1. Fail-closed: unauthenticated snapshot must return 401
    const unauth = await app.request('http://127.0.0.1:8787/api/v1/snapshot');
    assert.equal(unauth.status, 401);

    // 2. Owner signs in -> receives HttpOnly SameSite=Strict cookie
    const badLogin = await app.request('http://127.0.0.1:8787/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const loginRes = await app.request('http://127.0.0.1:8787/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: 'super-strong-passphrase' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('folio_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));
    const cookieHeader = setCookie.split(';')[0];

    // Owner creates a private encrypted item via REST API
    const privRes = await app.request('http://127.0.0.1:8787/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        title: '私密医疗档案编号 314159',
        listSlug: 'private',
        horizon: 'vault',
      }),
    });
    assert.equal(privRes.status, 201);

    // 3. Issue a scoped Cloud Agent token via REST API
    const tokRes = await app.request('http://127.0.0.1:8787/api/v1/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        name: 'Cloud Agent HTTP',
        kind: 'agt',
        scopes: ['capture:append', 'capture:read', 'tasks:read', 'tasks:create', 'tasks:annotate'],
      }),
    });
    assert.equal(tokRes.status, 201);
    const tokBody = await tokRes.json();
    const agentBearer = tokBody.plaintextToken;
    assert.ok(agentBearer.startsWith('td_agt_live_'));

    // 4. DNS-rebinding / Origin guard: /mcp MUST reject browser Origin headers (including null)
    const originBlocked = await app.request('http://127.0.0.1:8787/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Origin: 'https://evil.example',
        Authorization: `Bearer ${agentBearer}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(originBlocked.status, 403);

    // 5. Legitimate Cloud Agent connects over Streamable HTTP /mcp
    const listToolsRes = await app.request('http://127.0.0.1:8787/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${agentBearer}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listToolsRes.status, 200);
    const toolsJson = await listToolsRes.json();
    const names = toolsJson.result.tools.map((t) => t.name);
    assert.ok(names.includes('capture_append'));
    assert.ok(names.includes('triage_capture'));
    assert.ok(!names.includes('rollback_run')); // Not granted!

    // Cloud Agent captures a thought via REST /api/v1/captures -> Realtime wakeup fires immediately!
    const capRes = await app.request('http://127.0.0.1:8787/api/v1/captures', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentBearer}`,
        'Idempotency-Key': 'cloud-agent-cap-1',
      },
      body: JSON.stringify({
        rawText: '云端 Agent 帮我记一下：明早测试手机 PWA 离线捕获和 R2 加密备份',
        kind: 'voice',
        sourceChannel: 'cloud_agent',
      }),
    });
    assert.equal(capRes.status, 201);
    assert.ok(seenEvents.length >= 1);

    // Phone catches up via GET /api/v1/sync?since=0
    const syncRes = await app.request('http://127.0.0.1:8787/api/v1/sync?since=0', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.ok(syncData.rev >= 2);
    assert.ok(syncData.events.length >= 2);

    // Agent cannot list tokens or export backups (human-only)
    const forbidTok = await app.request('http://127.0.0.1:8787/api/v1/tokens', {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(forbidTok.status, 403);

    // Owner triggers AES-256-GCM encrypted backup
    const bakRes = await app.request('http://127.0.0.1:8787/api/v1/backups/export', {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(bakRes.status, 200);
    const bakJson = await bakRes.json();
    assert.ok(bakJson.archiveKey.startsWith('backups/'));
    assert.equal(bakJson.counts.captures, 1);

    // Security header check
    assert.equal(bakRes.headers.get('x-frame-options'), 'DENY');
    assert.ok((bakRes.headers.get('content-security-policy') || '').includes("default-src 'self'"));

    // 6. Auth status reports realtimeMode
    const statusRes = await app.request('http://127.0.0.1:8787/api/v1/auth/status', {
      headers: { Cookie: cookieHeader },
    });
    const statusData = await statusRes.json();
    assert.equal(statusData.realtimeMode, 'sse');

    // 7. Malformed percent-encoded cookie must NOT 500 (B15)
    const badCookieRes = await app.request('http://127.0.0.1:8787/api/v1/auth/status', {
      headers: { Cookie: 'bad=%E0%A4%A; folio_session=invalid' },
    });
    assert.equal(badCookieRes.status, 200);

    // 8. Non-Bearer Authorization header must fail closed 401 even with valid cookie (W3)
    const badScheme = await app.request('http://127.0.0.1:8787/api/v1/snapshot', {
      headers: { Authorization: 'Basic dGVzdDp0ZXN0', Cookie: cookieHeader },
    });
    assert.equal(badScheme.status, 401);

    // 9. Cross-origin logout blocked by CSRF middleware (W3)
    const crossLogout = await app.request('http://127.0.0.1:8787/api/v1/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Cookie: cookieHeader },
    });
    assert.equal(crossLogout.status, 403);

    // 10. Agent token AND restricted PAT cannot read /api/v1/sync, /api/v1/events, or /api/v1/ws (B4/B5 + Final Block #1)
    const restrictedPat = await createCapabilityToken(db, pepper, {
      name: 'Scoped AI PAT',
      kind: 'pat',
      scopes: ['tasks:read'],
      allowedLists: ['ai'],
    });
    const agentSync = await app.request('http://127.0.0.1:8787/api/v1/sync?since=0', {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(agentSync.status, 403);
    const patSync = await app.request('http://127.0.0.1:8787/api/v1/sync?since=0', {
      headers: { Authorization: `Bearer ${restrictedPat.plaintextToken}` },
    });
    assert.equal(patSync.status, 403);
    const agentEvents = await app.request('http://127.0.0.1:8787/api/v1/events', {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(agentEvents.status, 403);
    const patEvents = await app.request('http://127.0.0.1:8787/api/v1/events', {
      headers: { Authorization: `Bearer ${restrictedPat.plaintextToken}` },
    });
    assert.equal(patEvents.status, 403);

    // 11. Blind cap token POST /api/v1/captures returns receipt metadata ONLY (no rawText) (B6)
    const capTokRes = await createCapabilityToken(db, pepper, {
      name: 'Blind Shortcut API',
      kind: 'cap',
      scopes: ['capture:append'],
    });
    const blindCap = await app.request('http://127.0.0.1:8787/api/v1/captures', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${capTokRes.plaintextToken}` },
      body: JSON.stringify({ rawText: 'Secret voice note blind drop' }),
    });
    assert.equal(blindCap.status, 201);
    const blindJson = await blindCap.json();
    assert.equal('rawText' in blindJson.capture, false);
    assert.ok(blindJson.capture.receiptNo >= 1);

    // 12. DNS-rebinding Host spoofing (`localhost.evil.com`) blocked even with allowLocalOwnerBypass (B2)
    const devApp = createFolioApp({
      engine,
      tokenPepper: pepper,
      sessionSecret,
      allowLocalOwnerBypass: true,
      realtimeMode: 'ws',
      onWebSocketUpgrade: async () => new Response('ws-upgraded-ok', { status: 200 }),
    });
    const rebind = await devApp.request('http://localhost.evil.com:8787/api/v1/snapshot', {
      headers: { Host: 'localhost.evil.com:8787' },
    });
    assert.equal(rebind.status, 401);

    // 13. WebSocket /api/v1/ws rejects unauthenticated, missing-Origin, cross-Origin, and Agent tokens; allows Owner same-origin (B1)
    const wsApp = createFolioApp({
      engine,
      tokenPepper: pepper,
      sessionSecret,
      ownerPassphrase: ownerHash,
      allowLocalOwnerBypass: false,
      realtimeMode: 'ws',
      onWebSocketUpgrade: async () => new Response('ws-ok', { status: 200 }),
      releasesStore: {
        async get(key) {
          if (key === 'ios/latest.json') {
            const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, platform: 'ios', build: 2 }));
            return { body: bytes, size: bytes.byteLength, contentType: 'application/json' };
          }
          if (key === 'ios/packages/folio-ios-v1.0.0-b2.ipa') {
            const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
            return { body: bytes, size: bytes.byteLength, contentType: 'application/octet-stream' };
          }
          return null;
        },
      },
    });
    const wsUnauth = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Origin: 'https://folio.example.com' },
    });
    assert.equal(wsUnauth.status, 401);

    const wsCrossOrigin = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Origin: 'https://evil.example', Cookie: cookieHeader },
    });
    assert.equal(wsCrossOrigin.status, 403);

    const wsNoOrigin = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Cookie: cookieHeader },
    });
    assert.equal(wsNoOrigin.status, 403);

    const wsAgent = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(wsAgent.status, 403);

    const wsRestrictedPat = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Authorization: `Bearer ${restrictedPat.plaintextToken}` },
    });
    assert.equal(wsRestrictedPat.status, 403);

    const wsOwner = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Origin: 'https://folio.example.com', Cookie: cookieHeader },
    });
    assert.equal(wsOwner.status, 200);

    // 14. Full Owner Device PAT succeeds on /api/v1/auth/status, /api/v1/snapshot (private included), /api/v1/sync, /api/v1/ws, and stays 403 on /mcp
    const devicePat = await createCapabilityToken(db, pepper, {
      name: 'Personal iPhone',
      kind: 'pat',
      scopes: [...ALL_SCOPES],
      writeMode: 'direct_safe',
      allowedLists: [],
      dailyWriteLimit: 10000,
      minuteWriteLimit: 120,
    });
    const deviceStatus = await app.request('http://127.0.0.1:8787/api/v1/auth/status', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(deviceStatus.status, 200);
    const deviceStatusJson = await deviceStatus.json();
    assert.equal(deviceStatusJson.authenticated, true);
    assert.equal(deviceStatusJson.ownerAccess, true);
    assert.equal(deviceStatusJson.tokenKind, 'pat');

    const deviceSnap = await app.request('http://127.0.0.1:8787/api/v1/snapshot', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(deviceSnap.status, 200);
    const deviceSnapJson = await deviceSnap.json();
    assert.ok(deviceSnapJson.allItems.some((it) => it.title.includes('314159')));

    const deviceSync = await app.request('http://127.0.0.1:8787/api/v1/sync?since=0', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(deviceSync.status, 200);

    const wsDevicePat = await wsApp.request('https://folio.example.com/api/v1/ws', {
      headers: { Upgrade: 'websocket', Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(wsDevicePat.status, 200);

    const mcpDevicePat = await app.request('http://127.0.0.1:8787/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${devicePat.plaintextToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpDevicePat.status, 403);

    // 15. Narrow tokens:admin PAT cannot escalate privileges by minting a full PAT or broader scopes
    const narrowAdminPat = await createCapabilityToken(db, pepper, {
      name: 'Narrow Token Admin PAT',
      kind: 'pat',
      scopes: ['tokens:admin'],
      writeMode: 'direct_safe',
    });
    const escalateRes = await app.request('http://127.0.0.1:8787/api/v1/tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${narrowAdminPat.plaintextToken}`,
      },
      body: JSON.stringify({
        name: 'Escalated Full PAT',
        kind: 'pat',
        scopes: [...ALL_SCOPES],
      }),
    });
    assert.equal(escalateRes.status, 403);

    // 16. Private R2 self-update channel: owner-only, strict filename/platform validation, no-store manifest
    const updUnauth = await wsApp.request('https://folio.example.com/api/v1/updates/ios/latest.json');
    assert.equal(updUnauth.status, 401);
    const updAgent = await wsApp.request('https://folio.example.com/api/v1/updates/ios/latest.json', {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(updAgent.status, 403);
    const updRestricted = await wsApp.request('https://folio.example.com/api/v1/updates/ios/latest.json', {
      headers: { Authorization: `Bearer ${restrictedPat.plaintextToken}` },
    });
    assert.equal(updRestricted.status, 403);
    const updManifest = await wsApp.request('https://folio.example.com/api/v1/updates/ios/latest.json', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(updManifest.status, 200);
    assert.ok((updManifest.headers.get('cache-control') || '').includes('no-store'));
    const updBadPkg = await wsApp.request('https://folio.example.com/api/v1/updates/ios/packages/folio-windows-v1.0.0-b2.exe', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(updBadPkg.status, 400);
    const updPkg = await wsApp.request('https://folio.example.com/api/v1/updates/ios/packages/folio-ios-v1.0.0-b2.ipa', {
      headers: { Authorization: `Bearer ${devicePat.plaintextToken}` },
    });
    assert.equal(updPkg.status, 200);
    assert.equal(updPkg.headers.get('content-length'), '4');

    // 17. Live in-place PATCH /api/v1/tokens/:id updates scopes/writeMode/limits/TTL without recreating token, and blocks escalation
    const patchTokRes = await app.request(`http://127.0.0.1:8787/api/v1/tokens/${tokBody.record.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        name: 'Cloud Agent HTTP Updated',
        writeMode: 'propose_only',
        dailyWriteLimit: 2500,
        scopes: ['capture:read', 'tasks:read', 'tasks:organize', 'proposals:create', 'proposals:read'],
        ttlDays: null,
      }),
    });
    assert.equal(patchTokRes.status, 200);
    const patchedTok = await patchTokRes.json();
    assert.equal(patchedTok.record.name, 'Cloud Agent HTTP Updated');
    assert.equal(patchedTok.record.writeMode, 'propose_only');
    assert.equal(patchedTok.record.dailyWriteLimit, 2500);
    assert.equal(patchedTok.record.expiresAt, null);

    // Non-PAT cannot be granted human-only scopes via PATCH
    const badPatchScope = await app.request(`http://127.0.0.1:8787/api/v1/tokens/${tokBody.record.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ scopes: ['tasks:read', 'private:access'] }),
    });
    assert.equal(badPatchScope.status, 400);

    // Narrow tokens:admin PAT cannot escalate privileges via PATCH
    const narrowPatchEsc = await app.request(`http://127.0.0.1:8787/api/v1/tokens/${tokBody.record.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${narrowAdminPat.plaintextToken}` },
      body: JSON.stringify({ scopes: ['tasks:read', 'tasks:complete'] }),
    });
    assert.equal(narrowPatchEsc.status, 403);

    // 18. Living semantic groups REST API: owner + high-privilege lists:manage Agent CRUD & merge; unprivileged Agent blocked
    const createListOwner = await app.request('http://127.0.0.1:8787/api/v1/lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        name: '影音囤货',
        icon: 'film',
        tone: 'plum',
        kind: 'collection',
        description: '想看的纪录片、电影和播客清单',
      }),
    });
    assert.equal(createListOwner.status, 201);
    const createdListJson = await createListOwner.json();
    assert.equal(createdListJson.list.icon, 'film');
    assert.equal(createdListJson.list.tone, 'plum');
    assert.equal(createdListJson.list.kind, 'collection');
    assert.ok(createdListJson.list.slug.startsWith('grp-'));

    const updateListOwner = await app.request(`http://127.0.0.1:8787/api/v1/lists/${createdListJson.list.slug}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ name: '影音与播客', pinned: true, archived: false }),
    });
    assert.equal(updateListOwner.status, 200);
    const updatedListJson = await updateListOwner.json();
    assert.equal(updatedListJson.list.name, '影音与播客');
    assert.equal(updatedListJson.list.pinned, true);

    // Agent without lists:manage is blocked (403); Steward Agent with lists:manage can create non-private groups
    const unprivListRes = await app.request('http://127.0.0.1:8787/api/v1/lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentBearer}` },
      body: JSON.stringify({ name: 'Should Fail' }),
    });
    assert.equal(unprivListRes.status, 403);

    const stewardPat = await createCapabilityToken(db, pepper, {
      name: 'Agent Steward',
      kind: 'agt',
      scopes: ['tasks:read', 'tasks:organize', 'lists:manage'],
      writeMode: 'direct_safe',
    });
    const stewardListRes = await app.request('http://127.0.0.1:8787/api/v1/lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stewardPat.plaintextToken}` },
      body: JSON.stringify({ slug: 'ops-daily', name: '日常运维', icon: 'sparkles', tone: 'cobalt', kind: 'area' }),
    });
    assert.equal(stewardListRes.status, 201);
    const stewardPrivRes = await app.request('http://127.0.0.1:8787/api/v1/lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stewardPat.plaintextToken}` },
      body: JSON.stringify({ slug: 'sneaky-priv', name: 'Sneaky', aiHidden: true }),
    });
    assert.equal(stewardPrivRes.status, 403);

    // 19. Binary R2 Attachments: standard + AES-256-GCM encrypted private + XSS-safe SVG attachment disposition + Agent isolation
    const imgForm = new FormData();
    imgForm.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], { type: 'image/png' }), 'note.png');
    imgForm.append('visibility', 'private');
    const upPrivAtt = await app.request('http://127.0.0.1:8787/api/v1/attachments', {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: imgForm,
    });
    assert.equal(upPrivAtt.status, 201);
    const privAttJson = await upPrivAtt.json();
    assert.equal(privAttJson.attachment.encrypted, true);
    assert.equal(privAttJson.attachment.kind, 'image');
    assert.equal(privAttJson.attachment.filename, 'note.png');

    // Stored raw blob on disk/R2 MUST start with FLB1 magic (encrypted, NOT raw PNG header)
    const rawStored = await archive.get(privAttJson.attachment.storageKey);
    assert.ok(rawStored && rawStored[0] === 0x46 && rawStored[1] === 0x4c && rawStored[2] === 0x42 && rawStored[3] === 0x31);

    // Owner decrypts exact original bytes; Agent gets 404 on private attachment!
    const ownerBlobRes = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${privAttJson.attachment.id}/blob`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(ownerBlobRes.status, 200);
    assert.equal(ownerBlobRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(ownerBlobRes.headers.get('pragma'), 'no-cache');
    const decryptedBytes = new Uint8Array(await ownerBlobRes.arrayBuffer());
    assert.deepEqual(Array.from(decryptedBytes), [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    const agentPrivBlob = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${privAttJson.attachment.id}/blob`, {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(agentPrivBlob.status, 404);

    // SVG upload MUST force Content-Disposition: attachment + application/octet-stream (anti-XSS)
    const svgForm = new FormData();
    svgForm.append('file', new Blob(['<svg onload=alert(1)></svg>'], { type: 'image/svg+xml' }), 'xss.svg');
    const upSvg = await app.request('http://127.0.0.1:8787/api/v1/attachments', {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: svgForm,
    });
    assert.equal(upSvg.status, 201);
    const svgAtt = await upSvg.json();
    const svgBlobRes = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${svgAtt.attachment.id}/blob`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(svgBlobRes.status, 200);
    assert.equal(svgBlobRes.headers.get('content-type'), 'application/octet-stream');
    assert.ok((svgBlobRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    const delAtt = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${privAttJson.attachment.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(delAtt.status, 200);

    // 20. Attachment security regressions: standard->private re-encryption and non-multipart guard
    const stdItem = await engine.createItem(OWNER_PRINCIPAL, { title: 'Item with attachment to move private', listSlug: 'ai', horizon: 'today' });
    const stdAttForm = new FormData();
    stdAttForm.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7])], { type: 'image/png' }), 'doc.png');
    stdAttForm.append('itemId', stdItem.id);
    const stdAttUp = await app.request('http://127.0.0.1:8787/api/v1/attachments', {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: stdAttForm,
    });
    assert.equal(stdAttUp.status, 201);
    const stdAttJson = await stdAttUp.json();
    assert.equal(stdAttJson.attachment.encrypted, false);
    const oldKey = stdAttJson.attachment.storageKey;

    // Move parent item standard -> private: attachment MUST re-encrypt to FLB1, delete old .bin, and disappear from Agents!
    await engine.updateItem(OWNER_PRINCIPAL, stdItem.id, { listSlug: 'private', visibility: 'private' });
    assert.equal(await archive.get(oldKey), null);
    const agentAfterPriv = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${stdAttJson.attachment.id}/blob`, {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(agentAfterPriv.status, 404);
    const ownerAfterPriv = await app.request(`http://127.0.0.1:8787/api/v1/attachments/${stdAttJson.attachment.id}/blob`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(ownerAfterPriv.status, 200);
    assert.deepEqual(Array.from(new Uint8Array(await ownerAfterPriv.arrayBuffer())), [0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);

    // Non-multipart POST /api/v1/attachments returns 400 (not 500)
    const badMimeUp = await app.request('http://127.0.0.1:8787/api/v1/attachments', {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badMimeUp.status, 400);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function reminderFixture(t, extraTelegram = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'folio-reminders-'));
  const db = new NodeSqliteAdapter(':memory:');
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await runMigrations(db);
  const tokenPepper = randomHex(32);
  const engine = new FolioEngine({ db, archive: new LocalFsArchiveAdapter(dir), encryptionKey: randomHex(32) });
  const telegram = {
    TELEGRAM_BOT_TOKEN: randomHex(16),
    TELEGRAM_CHAT_ID: '1234',
    TELEGRAM_WEBHOOK_SECRET: randomHex(16),
    ...extraTelegram,
  };
  const calls = [];
  const wakeups = [];
  const bot = new TelegramBot(telegram);
  const app = createFolioApp({ engine, tokenPepper, sessionSecret: randomHex(32), telegram,
    reschedule: async () => { wakeups.push(await nextWakeup(db)); } });
  const pat = await createCapabilityToken(db, tokenPepper, { name: 'Device', kind: 'pat', scopes: [...ALL_SCOPES] });
  const agent = await createCapabilityToken(db, tokenPepper, { name: 'Agent', kind: 'agt', scopes: ['tasks:read', 'tasks:organize'] });
  async function request(path, data, token = pat.plaintextToken) {
    return app.request('https://todo.test/api/v1/' + path, {
      method: data === undefined ? 'GET' : path === 'settings' ? 'PATCH' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  }
  const webhook = (payload, secret = telegram.TELEGRAM_WEBHOOK_SECRET) =>
    app.request('https://todo.test/api/v1/telegram/webhook', { method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': secret, 'content-type': 'application/json' },
      body: JSON.stringify(payload) });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.telegram.org');
    assert.equal(init.redirect, 'manual');
    const method = url.split('/').at(-1);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, body });
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'photos/file.jpg' } });
    if (method === 'file.jpg') {
      assert.equal(url, 'https://api.telegram.org/file/bot' + telegram.TELEGRAM_BOT_TOKEN + '/photos/file.jpg');
      return new Response(new Uint8Array([1, 2, 3]));
    }
    return Response.json({ ok: true, result: { message_id: calls.length } });
  });
  return { db, engine, app, tokenPepper, pat: pat.plaintextToken, telegram, bot, request, webhook, calls, fetchMock, wakeups, agent: agent.plaintextToken };
}

test('snapshot shares settings, lists, active items and children, validates scope before conditional reads', async t => {
  const { app, engine, db, pat, agent, tokenPepper } = await reminderFixture(t);
  const owner = OWNER_PRINCIPAL;
  const get = (etag, token = pat) => app.request('https://todo.test/api/v1/snapshot', {
    headers: { Authorization: 'Bearer ' + token, ...(etag ? { 'If-None-Match': etag } : {}) },
  });
  const item = await engine.createItem(owner, { title: 'private', listSlug: 'private', horizon: 'now', steps: [{ title: 'one' }] });
  const { list } = await engine.createList(owner, { name: 'archived group' });
  await engine.updateList(owner, list.slug, { archived: true });
  await db.batch(Array.from({ length: 205 }, (_, i) => ({
    sql: `INSERT INTO items(id,kind,title,status,horizon,sort_rank,etag,created_by_actor_id,created_at,moved_at,updated_at)
          VALUES(?1,'task','other','open','evening','000','etag','act_owner',?2,?2,?2)`, params: ['other' + i, new Date().toISOString()],
  })));
  const all = t.mock.method(db, 'all');
  const first = t.mock.method(db, 'get');
  const res = await get();
  assert.equal(res.status, 200);
  const etag = res.headers.get('etag');
  assert.match(etag, /^"snap:\d+:\d{4}-\d{2}-\d{2}:[a-f0-9]+"$/);
  assert.equal(res.headers.get('cache-control'), 'private, no-cache');
  const snap = await res.json();
  assert.ok(snap.lists.some(l => l.id === list.id && l.archivedAt));
  assert.equal(snap.todayItems[0].steps[0].title, 'one');
  assert.equal(snap.todayItems[0].id, item.id);
  assert.equal(snap.eveningItems.length, 50);
  assert.equal(snap.allItems.length, 206);
  assert.ok(snap.allItems.some(i => i.id === item.id));
  assert.equal(snap.resurface.todayCount, 1);
  const reads = () => [...first.mock.calls, ...all.mock.calls].map(call => call.arguments[0]);
  for (const table of ['settings', 'lists', 'steps', 'annotations']) {
    assert.equal(reads().filter(sql => sql.includes('FROM ' + table)).length, 1, table);
  }
  assert.equal(reads().filter(sql => sql.includes("FROM items WHERE status IN ('inbox','open','active','blocked')") && !sql.includes('horizon =')).length, 1);
  assert.equal(reads().filter(sql => sql.includes("FROM items WHERE status IN ('done','wont_do','archived')")).length, 1);
  all.mock.resetCalls();
  first.mock.resetCalls();
  const hit = await get('"other", W/' + etag);
  assert.equal(hit.status, 304);
  assert.equal(hit.body, null);
  assert.equal(hit.headers.get('etag'), etag);
  assert.equal(hit.headers.get('cache-control'), 'private, no-cache');
  assert.equal(reads().length, 2);
  assert.match(all.mock.calls[0].arguments[0], /FROM settings .*workspace_rev.*timezone/);
  const restricted = await get(etag, agent);
  assert.equal(restricted.status, 200);
  assert.notEqual(restricted.headers.get('etag'), etag);
  assert.equal((await restricted.json()).todayItems.length, 0);
  const actor = await db.get("SELECT id FROM tokens WHERE name='Agent'");
  const restrictedTag = restricted.headers.get('etag');
  await engine.updateToken(owner, actor.id, { name: 'renamed', allowedLists: ['ai'] });
  const scoped = await get(restrictedTag, agent);
  assert.equal(scoped.status, 200);
  assert.equal((await scoped.json()).allItems.length, 0);
  assert.notEqual((await get(etag)).headers.get('etag'), etag);
  const cap = await createCapabilityToken(db, tokenPepper, { name: 'capture', kind: 'cap', scopes: ['capture:append'] });
  assert.equal((await get('*', cap.plaintextToken)).status, 403);
  const beforeSettings = (await get()).headers.get('etag');
  await engine.updateSettings(owner, { todayCapacityLimit: 7 });
  const changed = await get(beforeSettings);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), beforeSettings);
  assert.equal((await changed.json()).settings.todayCapacityLimit, 7);
});

test('snapshot invalidates for writes including conflicting proposals, reminders, archiving and local midnight', async t => {
  const { engine } = await reminderFixture(t);
  const owner = OWNER_PRINCIPAL;
  const tag = () => engine.getSnapshotEtag(owner);
  const write = async operation => {
    const before = await tag();
    const result = await operation();
    assert.notEqual(await tag(), before);
    return result;
  };
  const { list } = await write(() => engine.createList(owner, { name: 'mutable' }));
  await write(() => engine.updateList(owner, list.slug, { archived: true }));
  await write(() => engine.appendCapture(owner, { kind: 'text', rawText: 'capture', sourceChannel: 'test' }));
  const item = await write(() => engine.createItem(owner, { title: 'task' }));
  const proposal = await write(() => engine.createProposal(owner, {
    operations: [{ op: 'update_item', itemId: item.id, ifMatchEtag: item.etag, patch: { effortMin: 5 } }],
  }));
  await write(() => engine.updateItem(owner, item.id, { remindAt: new Date(Date.now() + 60_000).toISOString() }));
  await write(() => assert.rejects(engine.approveProposal(owner, proposal.id), /conflicted/));
  const att = await write(() => engine.createAttachment(owner, {
    itemId: item.id, bytes: new Uint8Array([1]), filename: 'a', mimeType: 'audio/mpeg',
  }));
  await write(() => engine.deleteAttachment(owner, att.id));
  await write(() => engine.updateItem(owner, item.id, { status: 'archived' }));
  await write(() => engine.updateSettings(owner, { timezone: 'America/New_York' }));
  const clock = t.mock.method(Date, 'now', () => Date.parse('2026-12-31T04:59:59Z'));
  const before = await tag();
  clock.mock.mockImplementation(() => Date.parse('2026-12-31T05:00:00Z'));
  assert.notEqual(await tag(), before);
});

test('update manifest and packages support weak validators and single byte ranges on a get-only store', async t => {
  const { engine, tokenPepper, pat, agent } = await reminderFixture(t);
  const app = createFolioApp({ engine, tokenPepper, sessionSecret: randomHex(32),
    releasesStore: { async get() { return { body: new TextEncoder().encode('0123456789') }; } } });
  const get = (path, headers = {}, token = pat) => app.request('https://todo.test/api/v1/updates/ios/' + path, {
    headers: { Authorization: 'Bearer ' + token, ...headers },
  });
  const pkg = 'packages/folio-ios-v1.2-b2.ipa';
  for (const path of ['latest.json', pkg]) {
    const full = await get(path);
    assert.equal(full.status, 200);
    assert.equal(await full.text(), '0123456789');
    const etag = full.headers.get('etag');
    assert.match(etag, /^"[a-f0-9]{64}"$/);
    if (path === pkg) assert.equal(full.headers.get('accept-ranges'), 'bytes');
    const cache = path === pkg ? 'private, max-age=31536000, immutable' : 'no-store, no-cache, must-revalidate';
    assert.equal(full.headers.get('cache-control'), cache);
    const hit = await get(path, { 'If-None-Match': 'W/"other", W/' + etag });
    assert.equal(hit.status, 304);
    assert.equal(hit.body, null);
    assert.equal(hit.headers.get('cache-control'), cache);
    assert.equal(hit.headers.get('etag'), etag);
    assert.equal((await get(path, { 'If-None-Match': '*' }, agent)).status, 403);
  }
  for (const [range, expected, contentRange] of [
    ['2-4', '234', '2-4'], ['7-', '789', '7-9'], ['-2', '89', '8-9'], ['9-999', '9', '9-9'], ['-20', '0123456789', '0-9'],
  ]) {
    const res = await get(pkg, { Range: 'bytes=' + range });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes ' + contentRange + '/10');
    assert.equal(res.headers.get('content-length'), String(expected.length));
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(await res.text(), expected);
  }
  for (const range of ['bytes=-0', 'bytes=10-', 'bytes=4-2', 'bytes=0-1,3-4', 'bytes=-', 'items=0-2', 'bytes=xyz']) {
    const res = await get(pkg, { Range: range });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
    assert.equal(res.body, null);
  }
});

test('R2 attachments stream public ranges, validate after permissions, and authenticate complete private ciphertext', async t => {
  const { db, tokenPepper, pat, agent } = await reminderFixture(t);
  const objects = new Map();
  const reads = [];
  const archive = new CloudflareR2BindingAdapter({
    async put(key, value) { objects.set(key, value); return { size: value.length, etag: 'stored' }; },
    async get(key, opts) {
      reads.push({ key, opts });
      const bytes = objects.get(key);
      const range = opts?.range;
      const data = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
      return { body: new Response(data).body, async arrayBuffer() {
        assert.ok(key.endsWith('.enc'), 'public bytes must stay streamed');
        return data.slice().buffer;
      } };
    },
  });
  const engine = new FolioEngine({ db, archive, encryptionKey: randomHex(32) });
  const app = createFolioApp({ engine, tokenPepper, sessionSecret: randomHex(32) });
  const get = (att, headers = {}, token = pat) => app.request('https://todo.test/api/v1/attachments/' + att.id + '/blob', {
    headers: { Authorization: 'Bearer ' + token, ...headers },
  });
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const audio = { bytes, filename: 'note.mp3', mimeType: 'audio/mpeg' };
  const standard = await engine.createAttachment(OWNER_PRINCIPAL, audio);
  const full = await get(standard);
  assert.equal(full.headers.get('cache-control'), 'private, max-age=86400, immutable');
  assert.equal(full.headers.get('etag'), '"' + standard.sha256 + '"');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(await full.bytes(), bytes);
  const partial = await get(standard, { Range: 'bytes=-2' });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 3-4/5');
  assert.equal(partial.headers.get('content-length'), '2');
  assert.deepEqual(await partial.bytes(), bytes.slice(3));
  assert.deepEqual(reads[1].opts, { range: { offset: 3, length: 2 } });
  const conditional = { 'If-None-Match': 'W/' + full.headers.get('etag') };
  assert.equal((await get(standard, conditional)).status, 304);
  assert.equal((await get(standard, conditional, agent)).status, 404);
  assert.equal((await get(standard, { Range: 'bytes=5-' })).status, 416);
  assert.equal(reads.length, 2);
  const privateAtt = await engine.createAttachment(OWNER_PRINCIPAL, { ...audio, visibility: 'private' });
  const privateRes = await get(privateAtt, { ...conditional, Range: 'bytes=1-2' });
  assert.equal(privateRes.status, 200);
  assert.equal(privateRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(privateRes.headers.get('pragma'), 'no-cache');
  assert.equal(privateRes.headers.get('accept-ranges'), null);
  assert.deepEqual(await privateRes.bytes(), bytes);
  assert.equal(reads.at(-1).opts, undefined);
  const ciphertext = objects.get(reads.at(-1).key);
  ciphertext[ciphertext.length - 1] ^= 1;
  assert.equal((await get(privateAtt, conditional)).status, 500);
});

test('Worker serves static files with security headers without initializing D1', async () => {
  const env = {
    get DB() { throw new Error('unexpected D1 initialization'); },
    ASSETS: { async fetch(req) { return new Response(new URL(req.url).pathname); } },
  };
  const res = await worker.fetch(new Request('https://todo.test/assets/app.js'), env);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await res.text(), '/assets/app.js');
  for (const path of ['/api/v1/health', '/mcp']) {
    await assert.rejects(worker.fetch(new Request('https://todo.test' + path), env), /unexpected D1/);
  }
});

test('reminder routes require owner, bypass snapshot limit, replace per-device acks and preserve deadlines', async t => {
  const { db, engine, request, agent, wakeups, calls } = await reminderFixture(t);
  for (const [path, data] of [['reminders/upcoming'], ['reminders/acks', {}], ['reminders/id/snooze', {}],
    ['items/carryover', {}], ['push/status'], ['push/test', {}]]) {
    assert.equal((await request(path, data, agent)).status, 403);
  }
  assert.equal((await request('settings', { timezone: 'Invalid/City' })).status, 400);
  assert.equal((await (await request('settings', { timezone: 'Asia/Shanghai' })).json()).settings.timezone, 'Asia/Shanghai');
  const now = Date.now();
  const when = new Date(now + 3_600_000).toISOString();
  const deadline = '2040-05-05T00:00:00Z';
  await db.batch(Array.from({ length: 205 }, (_, i) => ({
    sql: `INSERT INTO items(id,kind,title,status,sort_rank,etag,created_by_actor_id,created_at,moved_at,updated_at)
          VALUES(?1,'task','other','open','000','etag','act_owner',?2,?2,?2)`, params: ['other' + i, new Date().toISOString()],
  })));
  const item = await engine.createItem(OWNER_PRINCIPAL, {
    title: 'private title', listSlug: 'private', remindAt: when, hardDeadlineAt: deadline, recurrenceRule: 'weekdays',
  });
  assert.equal((await engine.queryItems(OWNER_PRINCIPAL, { limit: 200 })).some(i => i.id === item.id), false);
  const upcoming = async () => (await (await request('reminders/upcoming?limit=64')).json()).items;
  const [row] = await upcoming();
  assert.equal(row.title, 'private title');
  assert.equal(row.remindOrigin, 'human');
  assert.equal(row.recurrenceRule, 'weekdays');
  assert.deepEqual(row.deliverySummary, { iosScheduled: false, telegramState: null, telegramError: null });
  const ack = async (deviceId, scheduled) => (await (await request('reminders/acks', { deviceId, scheduled })).json()).count;
  const pair = { itemId: item.id, remindAt: when };
  assert.equal(await ack('phone', [pair, { ...pair, itemId: 'missing' }]), 1);
  assert.equal(wakeups.at(-1), now + 4_500_000);
  assert.equal(await ack('tablet', [pair]), 1);
  assert.equal(await ack('phone', []), 0);
  assert.equal((await upcoming())[0].deliverySummary.iosScheduled, true);
  const snooze = await request('reminders/' + item.id + '/snooze', { preset: 'tomorrow_9am' });
  const changed = (await snooze.json()).item;
  assert.equal(changed.remindOrigin, 'human');
  assert.equal(changed.remindAt, new Date(todayStartMs('Asia/Shanghai') + 33 * 3_600_000).toISOString());
  assert.equal((await upcoming())[0].deliverySummary.iosScheduled, false);
  assert.equal(await ack('phone', [pair]), 0);
  const midnight = todayStartMs('Asia/Shanghai');
  await db.run("UPDATE items SET moved_at=?1 WHERE id IN ('other0','other1','other2','other3','other4','other5','other6','other7','other8','other9','other10',?2)",
    [new Date(midnight - 1).toISOString(), item.id]);
  await db.run("UPDATE items SET moved_at=?1 WHERE id='other11'", [new Date(midnight).toISOString()]);
  const brief = await engine.getResurfaceBrief(OWNER_PRINCIPAL);
  assert.equal(brief.morningCarryoverCount, 12);
  assert.equal(brief.morningCarryover.length, 10);
  for (const [action, horizon] of [['keep_today','today'],['defer_soon','soon'],['defer_someday','someday']]) {
    await db.run("UPDATE items SET horizon='today', moved_at=?1 WHERE id=?2", [new Date(midnight - 1).toISOString(), item.id]);
    const res = await request('items/carryover', { action, itemIds: [item.id, 'other11'] });
    const { count, items } = await res.json();
    assert.equal(count, 1);
    assert.equal(items[0].horizon, horizon);
    assert.equal(items[0].remindAt, changed.remindAt);
    assert.equal(items[0].hardDeadlineAt, deadline);
    assert.ok(Date.parse(items[0].movedAt) >= midnight);
  }
  assert.equal((await request('push/test', {})).status, 200);
  assert.equal(calls[0].body.text, 'Folio 提醒通道已连通');
  const status = await (await request('push/status')).json();
  assert.ok(status.telegramConfigured && status.telegramChatBound && status.webhookConfigured);
  assert.doesNotMatch(JSON.stringify(status), /private title|1234|BOT_TOKEN/);
});

test('delivery: iOS grace, redaction, atomic claims, closure and no duplicate sends', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { db, engine, bot, calls } = await reminderFixture(t, { FOLIO_PUBLIC_URL: 'https://folio.example.com' });
  const now = Date.now();
  const remindAt = new Date(now).toISOString();
  const privateItem = await engine.createItem(OWNER_PRINCIPAL, { title: 'secret title', remindAt, visibility: 'private' });
  const hidden = await engine.createItem(OWNER_PRINCIPAL, { title: 'secret hidden', remindAt, listSlug: 'focus' });
  await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='focus'");
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'task\n' + 'a'.repeat(120), bodyMd: 'body', remindAt });
  await engine.replaceReminderAcks(OWNER_PRINCIPAL, 'device', [{ itemId: item.id, remindAt }]);
  await Promise.all([deliverDue(engine, bot, now), deliverDue(engine, bot, now)]);
  assert.equal(calls.length, 2);
  for (const { body } of calls) {
    assert.equal(body.text, '有一项私密提醒到了时间');
    assert.deepEqual(body.reply_markup.inline_keyboard, [[{ text: '打开 Folio', url: 'https://folio.example.com' }]]);
    assert.equal(JSON.stringify(body).includes(privateItem.id), false);
    assert.equal(JSON.stringify(body).includes(hidden.id), false);
  }
  assert.equal(await nextWakeup(db), now + 900_000);
  await deliverDue(engine, bot, now + 899_999);
  assert.equal(calls.length, 2);
  await deliverDue(engine, bot, now + 900_000);
  await deliverDue(engine, bot, now + 900_001);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.text.split('\n')[0].length, 100);
  assert.equal(calls[2].body.reply_markup.inline_keyboard[0].length, 3);
  assert.doesNotMatch(JSON.stringify(calls[2].body), /parse_mode|body/);
  assert.equal(await nextWakeup(db), null);
  const result = await engine.updateItem(OWNER_PRINCIPAL, item.id, { status: 'done' });
  assert.deepEqual(result.cancelledTelegramMessageIds, ['3']);
  assert.equal(calls.at(-1).body.text, '✅ 已完成');
  assert.deepEqual(calls.at(-1).body.reply_markup.inline_keyboard, []);
  assert.equal((await db.all('SELECT * FROM device_reminder_acks')).length, 0);

  // When FOLIO_PUBLIC_URL is unset or non-HTTPS, private reminder omits inline open-URL button cleanly
  const noUrlBot = new TelegramBot({ TELEGRAM_BOT_TOKEN: randomHex(16), TELEGRAM_CHAT_ID: '1234', FOLIO_PUBLIC_URL: 'http://insecure.example' });
  assert.equal(noUrlBot.publicUrl, null);
  const privWithoutUrl = await engine.createItem(OWNER_PRINCIPAL, { title: 'secret no url', remindAt: new Date(now + 60_000).toISOString(), visibility: 'private' });
  const prevCalls = calls.length;
  await deliverDue(engine, noUrlBot, now + 60_000);
  assert.equal(calls.length, prevCalls + 1);
  assert.equal(calls.at(-1).body.text, '有一项私密提醒到了时间');
  assert.equal(calls.at(-1).body.reply_markup, undefined);
  assert.equal(JSON.stringify(calls.at(-1).body).includes(privWithoutUrl.id), false);
});

test('delivery: unknown is terminal, HTTP 4xx is final, HTTP 5xx backs off twice and cancellation clears retries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { db, engine, bot, fetchMock } = await reminderFixture(t);
  const now = Date.now();
  let attempts = 0;
  fetchMock.mock.mockImplementation(async (_url, init) => {
    attempts++;
    const title = JSON.parse(init.body).text;
    if (title.startsWith('timeout')) throw new Error('private response text');
    return new Response('untrusted server text', { status: title.startsWith('bad') ? 403 : 503 });
  });
  const create = title => engine.createItem(OWNER_PRINCIPAL, { title, remindAt: new Date(now).toISOString() });
  const unknown = await create('timeout');
  const denied = await create('bad');
  const retry = await create('retry');
  const cancelled = await create('cancel');
  const delivery = item => db.get('SELECT * FROM reminder_deliveries WHERE item_id=?1', [item.id]);
  await deliverDue(engine, bot, now);
  assert.equal((await delivery(unknown)).state, 'unknown');
  assert.equal((await delivery(denied)).state, 'failed');
  assert.equal((await delivery(retry)).state, 'failed');
  assert.equal(await nextWakeup(db), now + 60_000);
  await engine.updateItem(OWNER_PRINCIPAL, cancelled.id, { remindAt: null });
  assert.equal((await delivery(cancelled)).state, 'cancelled');
  await deliverDue(engine, bot, now + 59_999);
  assert.equal(attempts, 4);
  await deliverDue(engine, bot, now + 60_000);
  assert.equal(await nextWakeup(db), now + 180_000);
  await deliverDue(engine, bot, now + 180_000);
  await deliverDue(engine, bot, now + 600_000);
  assert.equal((await delivery(retry)).attempts, 3);
  assert.equal(attempts, 6);
  assert.equal(await nextWakeup(db), null);
  assert.doesNotMatch(JSON.stringify(await db.all('SELECT last_error FROM reminder_deliveries')), /private|untrusted/);
});

test('Telegram webhook: secret, chat allowlist, deduplication, blind text/media capture and triage buttons', async t => {
  const { engine, db, webhook, calls } = await reminderFixture(t);
  const chat = { type: 'private', id: 1234 };
  const msg = { message_id: 9, chat, text: '/delete everything' };
  const payload = { update_id: 11, message: msg };
  assert.equal((await webhook(payload, 'bad')).status, 403);
  for (const other of [{ ...chat, id: 567 }, { ...chat, type: 'group' }]) {
    assert.equal((await webhook({ ...payload, message: { ...msg, chat: other } })).status, 200);
  }
  assert.equal((await db.all('SELECT * FROM telegram_updates')).length, 0);
  assert.equal((await webhook(payload)).status, 200);
  assert.equal((await webhook(payload)).status, 200);
  const [cap] = await engine.listCaptures(OWNER_PRINCIPAL);
  assert.equal(cap.rawText, msg.text);
  assert.equal(cap.sourceChannel, 'telegram');
  assert.match(cap.idempotencyKey, /tg:11$/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.text, '已收 #1');
  const button = (update_id, data) => webhook({ update_id, callback_query: {
    id: 'q' + update_id, message: { message_id: 1, chat }, data,
  } });
  const buttons = calls[0].body.reply_markup.inline_keyboard[0];
  assert.equal(buttons[0].callback_data, 'cap:today:' + cap.id);
  assert.equal((await button(12, buttons[0].callback_data)).status, 200);
  assert.equal((await button(13, buttons[0].callback_data)).status, 200);
  assert.equal(calls.at(-1).body.text, '操作已失效');
  const tasks = await engine.queryItems(OWNER_PRINCIPAL);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].horizon, 'today');
  assert.equal(tasks[0].sourceCaptureId, cap.id);
  assert.equal((await webhook({ update_id: 14, message: {
    chat, message_id: 10, caption: 'photo', forward_origin: { type: 'user' }, photo: [{ file_id: 'f' }],
  } })).status, 200);
  const photo = (await engine.listCaptures(OWNER_PRINCIPAL)).find(c => c.kind === 'image');
  const [attachment] = await engine.listAttachments(OWNER_PRINCIPAL, { captureId: photo.id });
  assert.equal(attachment.sizeBytes, 3);
  assert.equal(attachment.kind, 'image');
  assert.equal(calls.at(-1).body.text, '已收 #2（图片）');
  await button(15, 'cap:park:' + photo.id);
  assert.equal((await engine.getCaptureById(OWNER_PRINCIPAL, photo.id)).triageState, 'parked');
  await webhook({ update_id: 16, message: {
    chat, message_id: 11, voice: { file_id: 'audio', duration: 3, mime_type: 'audio/ogg' },
  } });
  assert.equal((await engine.listAttachments(OWNER_PRINCIPAL)).some(a => a.durationMs === 3000 && a.kind === 'audio'), true);
  const downloads = calls.filter(c => c.method === 'getFile').length;
  await webhook({ update_id: 17, message: {
    chat, message_id: 12, document: { file_id: 'huge', file_size: 15 * 1024 * 1024 + 1 },
  } });
  assert.equal(calls.filter(c => c.method === 'getFile').length, downloads);
  assert.match(calls.at(-1).body.text, /附件未保存/);
  const unconfigured = createFolioApp({ engine, tokenPepper: randomHex(32), sessionSecret: randomHex(32) });
  assert.equal((await unconfigured.request('/api/v1/telegram/webhook', { method: 'POST' })).status, 503);
});

test('Telegram reminder buttons only apply to a sent message for the current schedule', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { engine, bot, calls, webhook } = await reminderFixture(t);
  let seq = 100;
  for (const action of ['s1h', 'done', 'stmr']) {
    const item = await engine.createItem(OWNER_PRINCIPAL, { title: action, remindAt: new Date(Date.now() - 500).toISOString() });
    await deliverDue(engine, bot);
    const message_id = calls.length;
    const cb = { id: String(seq), data: 'rem:' + action + ':' + item.id,
      message: { chat: { type: 'private', id: 1234 }, message_id }, from: { id: 1234 } };
    const click = () => webhook({ update_id: ++seq, callback_query: cb });
    assert.equal((await click()).status, 200);
    const after = await engine.getItemDetail(OWNER_PRINCIPAL, item.id);
    assert.equal(calls.at(-2).method, 'editMessageText');
    assert.equal(calls.at(-2).body.message_id, message_id);
    assert.equal(calls.at(-1).method, 'answerCallbackQuery');
    if (action === 'done') assert.equal(after.status, 'done');
    else if (action === 's1h') assert.ok(Math.abs(Date.parse(after.remindAt) - Date.now() - 3_600_000) < 5000);
    else assert.equal(Date.parse(after.remindAt), todayStartMs('Asia/Shanghai') + 33 * 3_600_000);
    assert.equal((await click()).status, 200);
    assert.equal(calls.at(-1).body.text, '操作已失效');
    assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, item.id)).etag, after.etag);
  }
});

function asD1(db) {
  return {
    prepare(sql) {
      return {
        sql, params: [],
        bind(...args) { this.params = args; return this; },
        async all() { return { results: await db.all(sql, this.params) }; },
        async first() { return db.get(sql, this.params); },
        async run() { return { meta: await db.run(sql, this.params) }; },
      };
    },
    async batch(stmts) { return (await db.batch(stmts)).map(meta => ({ meta })); },
  };
}

test('Worker: DO alarm re-arms, waitUntil reschedules writes and daily cron also exports encrypted backup', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { db, engine, telegram, calls } = await reminderFixture(t);
  const d1 = asD1(db);
  const writes = new Map();
  const scheduled = [];
  const pending = [];
  const env = {
    ...telegram, DB: d1, FOLIO_ENCRYPTION_KEY: randomHex(32), FOLIO_TOKEN_PEPPER: randomHex(32),
    ARCHIVE: { async put(key, body) { writes.set(key, body); return { etag: 'ok', size: body.length }; } },
    SYNC_HUB: { idFromName: name => name, get: () => ({ fetch: (url, init) => hub.fetch(new Request(url, init)) }) },
  };
  const hub = new WorkspaceSyncDO({
    storage: { async setAlarm(ms) { scheduled.push(ms); }, async deleteAlarm() { scheduled.push(null); } },
    getWebSockets: () => [],
  }, env);
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  const then = Date.now() + 3600_000;
  await engine.createItem(OWNER_PRINCIPAL, { title: 'future', remindAt: new Date(then).toISOString() });
  const pat = await createCapabilityToken(db, env.FOLIO_TOKEN_PEPPER, { name: 'Device', kind: 'pat', scopes: [...ALL_SCOPES] });
  const releaseReads = [];
  env.RELEASES = {
    async head() { return { size: 7, etag: 'release' }; },
    async get(key, opts) {
      releaseReads.push({ key, opts });
      return { size: 7, etag: 'release', httpEtag: '"release"', body: new Response('234').body };
    },
  };
  const download = headers => worker.fetch(new Request('https://todo.test/api/v1/updates/ios/packages/folio-ios-v2-b1.ipa', {
    headers: { Authorization: 'Bearer ' + pat.plaintextToken, ...headers },
  }), env, ctx);
  const partial = await download({ Range: 'bytes=2-4' });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('etag'), '"release"');
  assert.equal(partial.headers.get('content-range'), 'bytes 2-4/7');
  assert.equal(await partial.text(), '234');
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal((await download({ 'If-None-Match': '"release"' })).status, 304);
  assert.equal((await download({ Range: 'bytes=7-' })).status, 416);
  assert.deepEqual(releaseReads, [
    { key: 'ios/packages/folio-ios-v2-b1.ipa', opts: { range: { offset: 2, length: 3 } } },
  ]);
  const now = Date.now();
  const response = await worker.fetch(new Request('https://todo.test/api/v1/items', {
    method: 'POST', headers: { Authorization: 'Bearer ' + pat.plaintextToken, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'overdue', remindAt: new Date(now).toISOString() }),
  }), env, ctx);
  assert.equal(response.status, 201);
  await Promise.all(pending);
  assert.ok(scheduled.at(-1) >= now + 1000 && scheduled.at(-1) <= Date.now() + 1000);
  await hub.alarm();
  assert.equal(calls.length, 1);
  assert.equal(scheduled.at(-1), then);
  await worker.scheduled({}, env, ctx);
  assert.equal(scheduled.length, 3);
  assert.equal(scheduled.at(-1), then);
  const backup = [...writes.entries()].find(([key]) => key.endsWith('.enc.json'));
  assert.ok(backup);
  assert.doesNotMatch(backup[1], /overdue/);
});

test('audit regressions: HTTP 429 retry_after, 24h stale floor, 0-byte attachment returns 200, scheduled survives DO failure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { db, engine, bot, fetchMock, webhook, calls, telegram } = await reminderFixture(t);
  const now = Date.now();
  // W3: ancient reminder (>24h ago) is ignored so deploy never blasts historical backlog
  await engine.createItem(OWNER_PRINCIPAL, { title: 'ancient', remindAt: new Date(now - 30 * 3_600_000).toISOString() });
  assert.equal(await nextWakeup(db, now), null);
  await deliverDue(engine, bot, now);
  assert.equal(calls.length, 0);

  // W2: HTTP 429 with retry_after schedules retry instead of dropping forever
  let tgCalls = 0;
  fetchMock.mock.mockImplementation(async () => {
    tgCalls++;
    if (tgCalls === 1) {
      return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 12 } }), { status: 429 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
  });
  const rlItem = await engine.createItem(OWNER_PRINCIPAL, { title: 'rate-limited', remindAt: new Date(now).toISOString() });
  await deliverDue(engine, bot, now);
  assert.equal(await nextWakeup(db, now), now + 12_000);
  await deliverDue(engine, bot, now + 12_000);
  const dlv = await db.get('SELECT state, external_message_id FROM reminder_deliveries WHERE item_id=?1', [rlItem.id]);
  assert.equal(dlv.state, 'sent');
  assert.equal(dlv.external_message_id, '77');

  // W4: 0-byte document attachment returns 200 with receipt note instead of infinite 503 retry loop
  fetchMock.mock.mockImplementation(async (url) => {
    const s = String(url);
    if (s.includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/empty.txt', file_size: 0 } }));
    if (s.includes('/file/bot')) return new Response(new Uint8Array(0), { status: 200 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 88 } }));
  });
  const emptyDocRes = await webhook({
    update_id: 901,
    message: { chat: { type: 'private', id: 1234 }, message_id: 50, document: { file_id: 'empty', file_name: 'empty.txt' } },
  });
  assert.equal(emptyDocRes.status, 200);

  // W1: scheduled() still finishes encrypted backup even if DO reschedule rejects
  const d1 = asD1(db);
  const writes = new Map();
  const brokenEnv = {
    ...telegram, DB: d1, FOLIO_ENCRYPTION_KEY: randomHex(32), FOLIO_TOKEN_PEPPER: randomHex(32),
    ARCHIVE: { async put(key, body) { writes.set(key, body); return { etag: 'ok', size: body.length }; } },
    SYNC_HUB: { idFromName: n => n, get: () => ({ fetch: async () => new Response('boom', { status: 500 }) }) },
  };
  await assert.rejects(() => worker.scheduled({}, brokenEnv, { waitUntil() {} }));
  assert.ok([...writes.keys()].some(k => k.endsWith('.enc.json')));

  // Snooze endpoint enforces optional If-Match header so offline snoozes never overwrite newer reschedules
  const pepper = randomHex(32);
  const pat2 = await createCapabilityToken(db, pepper, { name: 'Snooze PAT', kind: 'pat', scopes: [...ALL_SCOPES] });
  const snoozeApp = createFolioApp({ engine, tokenPepper: pepper, sessionSecret: randomHex(32), telegram });
  const target = await engine.createItem(OWNER_PRINCIPAL, {
    title: 'snooze etag guard',
    remindAt: new Date(now + 3_600_000).toISOString(),
  });
  const newerTime = new Date(now + 7_200_000).toISOString();
  await engine.updateItem(OWNER_PRINCIPAL, target.id, { remindAt: newerTime, ifMatchEtag: target.etag });
  const staleRes = await snoozeApp.request(`https://todo.test/api/v1/reminders/${target.id}/snooze`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + pat2.plaintextToken,
      'Content-Type': 'application/json',
      'If-Match': target.etag,
    },
    body: JSON.stringify({ remindAt: new Date(now + 5_400_000).toISOString() }),
  });
  assert.equal(staleRes.status, 412);
  const afterStale = await engine.getItemDetail(OWNER_PRINCIPAL, target.id);
  assert.equal(afterStale.remindAt, newerTime);
  const freshTime = new Date(now + 10_800_000).toISOString();
  const freshRes = await snoozeApp.request(`https://todo.test/api/v1/reminders/${target.id}/snooze`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + pat2.plaintextToken,
      'Content-Type': 'application/json',
      'If-Match': afterStale.etag,
    },
    body: JSON.stringify({ remindAt: freshTime }),
  });
  assert.equal(freshRes.status, 200);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, target.id)).remindAt, freshTime);
});

test('B1/B2/B5: snooze and preset renewal preserve monthly charges through later completions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T03:00Z') });
  const { request, app, pat } = await reminderFixture(t);
  for (const mode of ['legacy', 'reminder', 'snooze']) {
    const schedule = { basis: 'reminder', anchorDate: '2031-01-01', timeZone: 'Asia/Shanghai',
      leadDays: 3, reminderLocalTime: '11:00' };
    let { item } = await (await request('items', { title: mode, recurrenceRule: 'monthly:1',
      hardDeadlineAt: '2031-01-04', remindAt: '2031-01-01T03:00:00Z',
      ...(mode === 'reminder' ? { schedule } : {}) })).json();
    const patch = data => app.request('https://todo.test/api/v1/items/' + item.id, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + pat, 'content-type': 'application/json' },
      body: JSON.stringify({ ifMatchEtag: item.etag, ...data }),
    });
    assert.equal((await patch({ snoozedUntil: 'tomorrow' })).status, 400);
    if (mode === 'snooze') {
      item = (await (await request('reminders/' + item.id + '/snooze', { preset: 'tomorrow_9am' })).json()).item;
      assert.equal(item.remindAt, '2031-01-02T01:00:00.000Z');
      assert.deepEqual(item.schedule, schedule);
    }
    for (const month of ['02', '03', '04']) {
      const res = await request('items/' + item.id + '/renew', {
        ifMatchEtag: item.etag, ...(month === '02' ? { preset: '1m' } : {}),
      });
      assert.equal(res.status, 200);
      item = (await res.json()).nextItem;
      assert.equal(item.hardDeadlineAt, '2031-' + month + '-04');
      assert.equal(item.remindAt, '2031-' + month + '-01T03:00:00.000Z');
    }
  }
});

test('v2 API: legacy full Device PAT gets billing and renewal, scoped agents cannot renew or read billing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00Z') });
  const { request, app, db, tokenPepper, agent, engine } = await reminderFixture(t);
  const { plaintextToken: device } = await createCapabilityToken(db, tokenPepper, {
    name: 'Legacy', kind: 'pat', scopes: ALL_SCOPES.filter(s => !s.startsWith('billing:') && s !== 'lists:manage'),
  });
  const billing = { amount: '12.30', currency: 'USD', paymentAlias: 'Alias', settle: 'auto', mode: 'notify' };
  const res = await request('items', { title: 'subscription', tags: ['go'], bodyMd: 'memo', listSlug: 'ai',
    schedule: { basis: 'deadline', anchorDate: '2031-01-31', timeZone: 'Asia/Shanghai', leadDays: 2, reminderLocalTime: '09:00' },
    recurrenceRule: 'monthly:31', hardDeadlineAt: '2031-01-31', remindAt: '2031-01-29T01:00:00Z', billing }, device);
  assert.equal(res.status, 201);
  const { item } = await res.json();
  assert.deepEqual(item.billing, billing);
  assert.equal((await request('billing/summary', undefined, agent)).status, 403);
  assert.equal((await request('billing/summary?days=0', undefined, device)).status, 400);
  assert.equal((await request('agenda?days=366')).status, 400);
  const summary = await (await request('billing/summary?days=90', undefined, device)).json();
  assert.equal(summary.overallTotals.USD, '36.90');
  const agenda = await (await request('agenda?days=90', undefined, agent)).json();
  assert.equal(agenda.upcoming.filter(e => e.projected).length, 2);
  assert.doesNotMatch(JSON.stringify(agenda), /Alias|12\.30/);
  const path = 'items/' + item.id + '/renew';
  const body = { ifMatchEtag: item.etag, preset: '3m' };
  assert.equal((await request(path, body, agent)).status, 403);
  assert.equal((await request(path, { ...body, ifMatchEtag: 'old' }, device)).status, 412);
  const renewed = await (await request(path, body, device)).json();
  assert.equal(renewed.completedItem.status, 'done');
  const next = renewed.nextItem;
  assert.equal(next.hardDeadlineAt, '2031-04-30');
  assert.equal(next.remindAt, '2031-04-28T01:00:00.000Z');
  assert.deepEqual(next.billing, billing);
  for (const field of ['title', 'bodyMd', 'listSlug', 'tags']) assert.deepEqual(next[field], item[field]);
  const query = 'activeOnly=true&hasRecurrence=true&hasBilling=true&dueFrom=2031-04-01&dueTo=2031-05-01';
  for (const prefix of ['items?', 'search?q=subscription&']) {
    const result = await (await request(prefix + query, undefined, device)).json();
    assert.deepEqual(result.items.map(i => i.id), [next.id]);
  }
  const edited = await engine.updateItem(OWNER_PRINCIPAL, next.id, { title: 'edited' });
  const reopen = await app.request('https://todo.test/api/v1/items/' + item.id, {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + device, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'open', ifMatchEtag: renewed.completedItem.etag }),
  });
  assert.equal(reopen.status, 409);
  const stop = await (await request('items/' + next.id + '/renew', { ifMatchEtag: edited.item.etag, stopRenewing: true }, device)).json();
  assert.equal(stop.completedItem.recurrenceRule, null);
  assert.equal(stop.nextItem, null);
  assert.equal((await db.get("SELECT count(*) AS n FROM items WHERE status='open'")).n, 0);
});

test('v2 API: group CRUD, list versions, system protection, atomic reorder and dissolve preserve tasks', async t => {
  const { app, db, pat, engine } = await reminderFixture(t);
  const call = (path, method = 'GET', data) => app.request('https://todo.test/api/v1/' + path, {
    method, headers: { Authorization: 'Bearer ' + pat, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const group = (await (await call('list-groups', 'POST', { name: 'A' })).json()).group;
  assert.match(group.id, /^grp_/);
  const path = 'list-groups/' + group.id;
  const updated = await (await call(path, 'PATCH', { name: 'B', ifMatchVersion: 1 })).json();
  assert.equal(updated.group.version, 2);
  assert.equal((await call(path, 'PATCH', { name: 'C', ifMatchVersion: 1 })).status, 412);
  const list = (await (await call('lists/ai', 'PATCH', { groupId: group.id, ifMatchVersion: 1 })).json()).list;
  assert.equal(list.version, 2);
  assert.equal(list.groupId, group.id);
  assert.equal((await call('lists/ai', 'PATCH', { groupId: null, ifMatchVersion: 1 })).status, 412);
  for (const slug of ['inbox', 'private']) {
    assert.equal((await call('lists/' + slug, 'PATCH', { name: 'X' })).status, 409);
    assert.equal((await call('lists/' + slug, 'PATCH', { groupId: group.id })).status, 409);
  }
  const task = await engine.createItem(OWNER_PRINCIPAL, { title: 'kept', listSlug: 'ai' });
  const before = await db.all('SELECT * FROM lists');
  const order = { orderedGroupIds: [group.id], orderedSlugs: ['deploy', 'ai'], moves: [{ slug: 'deploy', groupId: group.id }] };
  const invalid = { ...order, moves: [...order.moves, { slug: 'missing', groupId: group.id }] };
  assert.equal((await call('lists/reorder', 'POST', invalid)).status, 409);
  assert.deepEqual(await db.all('SELECT * FROM lists'), before);
  const reordered = await (await call('lists/reorder', 'POST', order)).json();
  assert.ok(reordered.lists.findIndex(l => l.slug === 'deploy') < reordered.lists.findIndex(l => l.slug === 'ai'));
  assert.equal((await (await call('snapshot')).json()).listGroups[0].version, 3);
  assert.equal((await call(path, 'DELETE')).status, 409);
  assert.equal((await call(path + '?dissolve=true', 'DELETE')).status, 200);
  assert.deepEqual((await (await call('list-groups')).json()).groups, []);
  assert.equal(await db.get('SELECT 1 FROM lists WHERE group_id IS NOT NULL'), null);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, task.id)).listSlug, 'ai');
  const audits = await db.all("SELECT op FROM audit_events WHERE entity_type='list' AND op LIKE 'group.%' ORDER BY seq");
  assert.deepEqual(audits.map(a => a.op), ['group.create', 'group.update', 'group.reorder', 'group.delete']);
});

const briefingDay = '2031-01-02';
const morning = Date.parse(briefingDay + 'T03:00Z');
const evening = Date.parse(briefingDay + 'T13:00Z');
const minute = 60_000;
const day = 1440 * minute;
const telegramButton = (webhook, update_id, message_id, data) => webhook({
  update_id, callback_query: { id: String(update_id), data, from: { id: 1234 },
    message: { message_id, chat: { type: 'private', id: 1234 } } },
});

test('v2.1 settings reschedule, device fields redact first steps, snoozes use workspace rhythm', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T18:30Z') });
  const { request, engine, db, wakeups, calls, agent } = await reminderFixture(t);
  const rhythm = { dayStartTime: '11:45', eveningTime: '22:40', morningBriefingEnabled: false,
    eveningBriefingEnabled: false, briefingChannel: 'off' };
  for (const [key,value] of Object.entries({ ...rhythm, timezone: 'Asia/Singapore' })) {
    const before = wakeups.length;
    assert.equal((await request('settings', { [key]: value })).status, 200);
    assert.equal(wakeups.length, before + 1);
  }
  assert.equal((await request('settings', { dayStartTime: '24:00' })).status, 400);
  assert.equal(wakeups.length, 6);
  assert.deepEqual((await (await request('push/status')).json()).rhythm, rhythm);
  const create = (listSlug, firstStep) => engine.createItem(OWNER_PRINCIPAL, { listSlug, title: listSlug,
    firstStep, remindAt: '2031-01-01T18:30Z', remindTier: 'alarm' });
  const item = await create('ai', 'visible');
  await create('private', 'secret');
  await create('focus', 'secret');
  await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='focus'");
  const { items } = await (await request('reminders/upcoming')).json();
  assert.equal(items.length, 3);
  for (const row of items) {
    assert.equal(row.remindTier, 'alarm');
    assert.equal(row.firstStep, row.id === item.id ? 'visible' : null);
  }
  for (const [preset, time] of Object.entries({ next_start: '02T03:45', tonight: '02T14:40', tomorrow_9am: '03T01:00' })) {
    const result = await (await request('reminders/' + item.id + '/snooze', { preset })).json();
    assert.equal(result.item.remindAt, '2031-01-' + time + ':00.000Z');
  }
  assert.equal((await request('reminders/' + item.id + '/snooze', { preset: '15m' })).status, 200);
  assert.equal((await request('reminders/' + item.id + '/snooze', { preset: '15m', remindAt: item.remindAt })).status, 400);
  assert.equal((await request('push/briefing/test', { kind: 'morning' }, agent)).status, 403);
  assert.equal((await request('push/briefing/test', { kind: 'noon' })).status, 400);
  assert.equal((await request('push/briefing/test', { kind: 'morning' })).status, 200);
  assert.match(calls.at(-1).body.text, /^\[测试\]/);
  assert.doesNotMatch(calls.at(-1).body.text, /secret|focus|private/);
  assert.deepEqual((await (await request('push/status')).json()).recentBriefings, []);
});

test('v2.1 silent tasks never wake Telegram, alarm waits for ACK grace and nudges exactly once, then both messages close', async t => {
  const now = morning - 90 * minute;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { engine, db, bot, calls, webhook } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'ios', dayStartTime: '11:20' });
  const remindAt = new Date(now).toISOString();
  await engine.createItem(OWNER_PRINCIPAL, { title: 'silent', remindAt, remindTier: 'passive' });
  assert.equal(await nextWakeup(db, now, bot), null);
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'loud', remindAt, remindTier: 'alarm' });
  await engine.replaceReminderAcks(OWNER_PRINCIPAL, 'phone', [{ itemId: item.id, remindAt }]);
  const deliver = ms => deliverDue(engine, bot, now + ms);
  assert.equal(await nextWakeup(db, now, bot), now + 15 * minute);
  await deliver(15 * minute - 1);
  assert.equal(calls.length, 0);
  await Promise.all([deliver(15 * minute), deliver(15 * minute)]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /^🔔 强提醒\nloud/);
  const keyboard = calls[0].body.reply_markup.inline_keyboard;
  assert.deepEqual(keyboard.map(line => line.map(b => b.text)), [['完成','15 分钟','1 小时'],['下次开盘 11:20']]);
  assert.equal(await nextWakeup(db, now + 15 * minute, bot), now + 30 * minute);
  await deliver(30 * minute - 1);
  assert.equal(calls.length, 1);
  await Promise.all([deliver(30 * minute), deliver(30 * minute)]);
  await deliver(80 * minute);
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.text, /^⏰ 跟进提醒.*\nloud/);
  assert.deepEqual(calls[1].body.reply_markup.inline_keyboard, keyboard);
  assert.equal(await nextWakeup(db, now + 80 * minute, bot), null);
  await telegramButton(webhook, 1, 2, 'rem:done:' + item.id);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, item.id)).status, 'done');
  assert.deepEqual(calls.filter(c => c.method === 'editMessageText').map(c => c.body.message_id), [1, 2]);
  await telegramButton(webhook, 2, 1, 'rem:done:' + item.id);
  assert.equal(calls.at(-1).body.text, '操作已失效');
});

test('v2.1 alarm and nudge redact private and hidden lists, edited or snoozed schedules suppress old nudges', async t => {
  const now = morning - 60 * minute;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { engine, db, bot, calls, webhook } = await reminderFixture(t, { FOLIO_PUBLIC_URL: 'https://folio.example.com' });
  const create = (listSlug, title) => engine.createItem(OWNER_PRINCIPAL, { title, listSlug, remindTier: 'alarm',
    remindAt: new Date(now).toISOString() });
  await create('private','secret');
  await create('focus','secret hidden');
  await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='focus'");
  const downgrade = await create('inbox','downgrade');
  const closed = await create('inbox','closed');
  const first = await create('inbox','first');
  const second = await create('inbox','second');
  await deliverDue(engine, bot, now);
  assert.equal(calls.length, 6);
  await engine.updateItem(OWNER_PRINCIPAL, downgrade.id, { remindTier: 'standard' });
  await engine.updateItem(OWNER_PRINCIPAL, closed.id, { status: 'archived' });
  for (const [index, item, action, target] of [[1,first,'s15m',now + 15 * minute],[2,second,'snext',morning]]) {
    const messageId = calls.findIndex(c => c.body.text.includes('\n' + item.title + '\n')) + 1;
    await telegramButton(webhook, index, messageId, 'rem:' + action + ':' + item.id);
    assert.equal(Date.parse((await engine.getItemDetail(OWNER_PRINCIPAL, item.id)).remindAt), target);
  }
  await deliverDue(engine, bot, now + 15 * minute);
  const sent = calls.filter(c => c.method === 'sendMessage').map(c => c.body);
  const hidden = sent.filter(c => c.text.includes('私密'));
  assert.equal(hidden.filter(c => c.text === '🔔 有一项私密强提醒到了时间').length, 2);
  assert.equal(hidden.filter(c => c.text.startsWith('⏰')).length, 2);
  for (const body of hidden) assert.equal(body.reply_markup.inline_keyboard[0][0].text, '打开 Folio');
  assert.doesNotMatch(JSON.stringify(hidden), /secret|callback_data/);
  assert.equal(sent.filter(c => c.text.startsWith('⏰')).length, 2);
  assert.equal(sent.filter(c => c.text.includes('\nfirst\n')).length, 2);
});

for (const [name, patch, tier, delay] of [
  ['private', { visibility: 'private' }, 'alarm', 5],
  ['hidden list', { listSlug: 'focus' }, 'alarm', 5],
  ['passive', { remindTier: 'passive' }, 'alarm', 5],
  ['private after standard', { visibility: 'private' }, 'standard', 5],
  ['passive after nudge', { remindTier: 'passive' }, 'alarm', 20],
]) {
  test('v2.1 clears Telegram messages and cancels follow-ups on change to ' + name, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: morning });
    const { engine, db, bot, calls } = await reminderFixture(t);
    await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'off' });
    await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='focus'");
    const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'visible first', remindTier: tier,
      remindAt: new Date(morning).toISOString() });
    await deliverDue(engine, bot);
    assert.match(calls[0].body.text, /visible first/);
    if (delay > 15) await deliverDue(engine, bot, morning + 15 * minute);
    t.mock.timers.setTime(morning + delay * minute);
    const result = await engine.updateItem(OWNER_PRINCIPAL, item.id, patch);
    const ids = delay > 15 ? [1, 2] : [1];
    assert.deepEqual(result.cancelledTelegramMessageIds, ids.map(String));
    const edits = calls.filter(c => c.method === 'editMessageText');
    assert.deepEqual(edits.map(c => c.body.message_id), ids);
    for (const { body } of edits) {
      assert.equal(body.text, '已取消');
      assert.deepEqual(body.reply_markup.inline_keyboard, []);
    }
    if (tier === 'alarm' && delay < 15) {
      const nudge = await db.get("SELECT state FROM reminder_deliveries WHERE channel='telegram_nudge'");
      assert.equal(nudge.state, 'cancelled');
    }
    assert.equal(await nextWakeup(db, Date.now(), bot), null);
    await deliverDue(engine, bot, morning + Math.max(delay, 15) * minute);
    assert.equal(calls.filter(c => c.method === 'sendMessage').length, ids.length);
  });
}

test('v2.1 privacy change during Telegram send cancels the lease and scrubs the arriving message', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { engine, db, bot, calls, fetchMock } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'off' });
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'in transit', remindTier: 'alarm',
    remindAt: new Date(morning).toISOString() });
  fetchMock.mock.mockImplementationOnce(async () => {
    await engine.updateItem(OWNER_PRINCIPAL, item.id, { visibility: 'private' });
    return Response.json({ ok: true, result: { message_id: 22 } });
  });
  await deliverDue(engine, bot);
  assert.deepEqual(calls.map(c => [c.method, c.body.message_id, c.body.text]), [['editMessageText', 22, '已取消']]);
  assert.deepEqual(await db.all('SELECT channel,state,lease_until FROM reminder_deliveries'),
    [{ channel: 'telegram', state: 'cancelled', lease_until: null }]);
  assert.equal(await nextWakeup(db, morning, bot), null);
});

test('v2.1 late worker never sends an alarm follow-up past the one-hour limit', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { engine, db, bot, calls } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'off' });
  await engine.createItem(OWNER_PRINCIPAL, { title: 'expired', remindTier: 'alarm', remindAt: new Date(morning).toISOString() });
  await deliverDue(engine, bot);
  const expiry = morning + 60 * minute;
  assert.equal(await nextWakeup(db, expiry, bot), morning + 15 * minute);
  assert.equal(await nextWakeup(db, expiry + 1, bot), null);
  await deliverDue(engine, bot, expiry + 1);
  assert.equal(calls.length, 1);
});

test('v2.1 only primary alarms can nudge and downgrades permanently cancel the pending slot', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { engine, db, bot, calls } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'off' });
  const create = remindTier => engine.createItem(OWNER_PRINCIPAL, { title: remindTier, remindTier,
    remindAt: new Date(morning).toISOString() });
  const early = await create('standard');
  const late = await create('standard');
  const alarm = await create('alarm');
  await deliverDue(engine, bot);
  t.mock.timers.tick(5 * minute);
  await engine.updateItem(OWNER_PRINCIPAL, early.id, { remindTier: 'alarm' });
  await engine.updateItem(OWNER_PRINCIPAL, alarm.id, { remindTier: 'standard' });
  await engine.updateItem(OWNER_PRINCIPAL, alarm.id, { remindTier: 'alarm' });
  assert.equal(await nextWakeup(db, Date.now(), bot), null);
  await deliverDue(engine, bot, morning + 15 * minute);
  t.mock.timers.setTime(morning + 180 * minute);
  await engine.updateItem(OWNER_PRINCIPAL, late.id, { remindTier: 'alarm' });
  assert.equal(await nextWakeup(db, Date.now(), bot), null);
  await deliverDue(engine, bot);
  assert.equal(calls.length, 3);
});

test('v2.1 a 02:00 carryover wakes at 14:00 on the same local day', async t => {
  const start = Date.parse('2031-01-01T18:00Z');
  const opening = Date.parse('2031-01-02T06:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { engine, bot, calls, webhook } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { dayStartTime: '14:00', eveningTime: '02:00' });
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'night shift', horizon: 'today' });
  await deliverDue(engine, bot);
  await telegramButton(webhook, 21, 1, 'brf:carry:' + briefingDay);
  assert.equal((await engine.getItemDetail(OWNER_PRINCIPAL, item.id)).movedAt, new Date(opening).toISOString());
  const before = await engine.getWorkspaceSnapshot(OWNER_PRINCIPAL);
  assert.equal(before.snapshot.todayReasonsById[item.id], undefined);
  t.mock.timers.setTime(opening);
  const after = await engine.getWorkspaceSnapshot(OWNER_PRINCIPAL, tag => tag === before.etag);
  assert.deepEqual(after.snapshot.todayReasonsById[item.id], ['planned']);
  await deliverDue(engine, bot);
  assert.match(calls.at(-1).body.text, /今日开盘 · 2031-01-02[\s\S]*night shift/);
  const [next] = await engine.carryover(OWNER_PRINCIPAL, 'tomorrow', [item.id]);
  assert.equal(next.movedAt, '2031-01-02T16:00:00.000Z');
});

test('v2.1 delayed evening briefing retries across midnight under the original slot and sends once', async t => {
  const late = Date.parse('2031-01-02T16:05Z');
  t.mock.timers.enable({ apis: ['Date'], now: late - 20 * minute });
  const { engine, db, bot, calls, fetchMock, webhook } = await reminderFixture(t);
  await engine.updateSettings(OWNER_PRINCIPAL, { eveningTime: '23:50' });
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'late plan', horizon: 'today' });
  await engine.createItem(OWNER_PRINCIPAL, { title: 'preview only', horizon: 'soon', hardDeadlineAt: '2031-01-03' });
  t.mock.timers.setTime(late);
  assert.equal(await nextWakeup(db, late, bot), late);
  fetchMock.mock.mockImplementationOnce(async () => new Response('', { status: 503 }));
  await deliverDue(engine, bot);
  assert.equal(await nextWakeup(db, late, bot), late + minute);
  t.mock.timers.tick(minute);
  await Promise.all([deliverDue(engine, bot), deliverDue(engine, bot)]);
  await deliverDue(engine, bot);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /晚间简报 · 2031-01-02[\s\S]*late plan[\s\S]*明日预告[\s\S]*preview only/);
  const action = calls[0].body.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(action, 'brf:carry:' + briefingDay);
  assert.deepEqual(await db.all('SELECT workspace_date,kind,state,attempts FROM briefing_deliveries'),
    [{ workspace_date: briefingDay, kind: 'evening', state: 'sent', attempts: 2 }]);
  assert.equal(await nextWakeup(db, Date.now(), bot), morning + day);
  await telegramButton(webhook, 22, 1, action);
  assert.equal(Date.parse((await engine.getItemDetail(OWNER_PRINCIPAL, item.id)).movedAt), morning + day);
});

test('v2.1 briefing windows include 30 minutes, skip empty slots once, respect switches and roll to tomorrow', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { db, bot, engine, calls, request } = await reminderFixture(t);
  const wake = now => nextWakeup(db, now, bot);
  assert.equal(await nextWakeup(db, morning, new TelegramBot({})), null);
  assert.equal(await wake(morning - 1), morning);
  assert.equal(await wake(morning + 30 * minute), morning + 30 * minute);
  assert.equal(await wake(morning + 30 * minute + 1), evening);
  assert.equal(await wake(evening + 31 * minute), morning + day);
  await deliverDue(engine, bot, morning + 30 * minute);
  await engine.createItem(OWNER_PRINCIPAL, { title: 'after skip' });
  await deliverDue(engine, bot, morning + 30 * minute);
  assert.equal(calls.length, 0);
  assert.equal(await wake(morning), evening);
  await deliverDue(engine, bot, evening + 31 * minute);
  const { recentBriefings } = await (await request('push/status')).json();
  assert.equal(recentBriefings.length, 1);
  assert.equal(recentBriefings[0].state, 'skipped');
  assert.equal(recentBriefings[0].attempts, 0);
  await engine.updateSettings(OWNER_PRINCIPAL, { morningBriefingEnabled: false });
  assert.equal(await wake(evening + 31 * minute), evening + day);
  await engine.updateSettings(OWNER_PRINCIPAL, { eveningBriefingEnabled: false });
  assert.equal(await wake(morning), null);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'off', eveningBriefingEnabled: true });
  assert.equal(await wake(morning), null);
  await deliverDue(engine, bot, evening);
  assert.equal(calls.length, 0);
  await engine.updateSettings(OWNER_PRINCIPAL, { briefingChannel: 'telegram', morningBriefingEnabled: true });
  await deliverDue(engine, bot, morning + day);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /2031-01-03/);
  assert.equal(await wake(morning + day), evening + day);
});

test('v2.1 concurrent daily briefings mask secrets, preview tomorrow and bind carryover to original public items and message', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { db, engine, bot, calls, webhook, request } = await reminderFixture(t, { FOLIO_PUBLIC_URL: 'https://folio.example.com' });
  const create = (title, fields = {}) => engine.createItem(OWNER_PRINCIPAL, { title, ...fields });
  const item = await create('planned work');
  const edited = await create('edited later');
  const hidden = await create('secret hidden', { listSlug: 'focus' });
  const secret = await create('secret private', { listSlug: 'private' });
  await db.run("UPDATE lists SET ai_hidden=1 WHERE slug='focus'");
  const due = await create('due today', { horizon: 'soon', hardDeadlineAt: briefingDay });
  await create('overdue work', { horizon: 'soon', hardDeadlineAt: '2031-01-01' });
  await create('preview', { horizon: 'soon', remindAt: '2031-01-02T19:00Z', remindTier: 'passive' });
  await create('done task', { status: 'done' });
  const alarmEngine = new FolioEngine({ db });
  const fire = async now => Promise.all([deliverDue(alarmEngine, bot, now), deliverDue(alarmEngine, bot, now)]);
  await fire(morning);
  await fire(morning + minute);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /今日开盘.*2031-01-02/);
  assert.match(calls[0].body.text, /overdue work.*due today.*planned work/s);
  assert.doesNotMatch(calls[0].body.text, /preview/);
  t.mock.timers.setTime(evening);
  await fire(evening);
  assert.equal(calls.length, 2);
  const message = calls[1].body;
  assert.match(message.text, /晚间简报.*今日剩余.*明日预告.*preview/s);
  for (const { body } of calls) {
    assert.match(body.text, /另有 2 项私密事项，打开 Folio 查看/);
    assert.doesNotMatch(JSON.stringify(body), /secret|focus|done task/);
    assert.equal(body.reply_markup.inline_keyboard[0].at(-1).text, '打开 Folio');
  }
  const action = message.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(action, 'brf:carry:' + briefingDay);
  const newer = await create('added after');
  await engine.updateItem(OWNER_PRINCIPAL, edited.id, { title: 'changed' });
  await telegramButton(webhook, 11, 1, action);
  assert.equal(calls.at(-1).body.text, '操作已失效');
  await telegramButton(webhook, 12, 2, action);
  assert.equal(calls.at(-2).method, 'editMessageText');
  assert.match(calls.at(-2).body.text, /3 项顺延到明天/);
  const read = row => engine.getItemDetail(OWNER_PRINCIPAL, row.id);
  assert.equal((await read(item)).movedAt, '2031-01-02T16:00:00.000Z');
  assert.equal((await read(due)).hardDeadlineAt, briefingDay);
  for (const row of [secret, hidden, newer, edited]) assert.equal((await read(row)).movedAt, row.movedAt);
  assert.equal((await engine.getContextSnapshot(OWNER_PRINCIPAL)).todayReasonsById[item.id], undefined);
  await telegramButton(webhook, 13, 2, action);
  assert.equal(calls.at(-1).body.text, '操作已失效');
  const { recentBriefings } = await (await request('push/status')).json();
  assert.deepEqual(recentBriefings.map(row => [row.kind, row.state]), [['evening','sent'],['morning','sent']]);
  t.mock.timers.setTime(morning + day);
  assert.deepEqual((await engine.getContextSnapshot(OWNER_PRINCIPAL)).todayReasonsById[item.id], ['planned']);
});

test('v2.1 empty evening test bypasses skip and official slot, failed sends back off and unknown outcomes stay terminal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning });
  const { db, bot, engine, calls, request, fetchMock } = await reminderFixture(t);
  assert.equal((await request('push/briefing/test', { kind: 'evening' })).status, 200);
  assert.match(calls.at(-1).body.text, /^\[测试\] 晚间简报/);
  await deliverDue(engine, bot, evening);
  assert.equal(calls.length, 1);
  assert.equal((await db.get("SELECT state FROM briefing_deliveries WHERE kind='evening'")).state, 'skipped');
  await engine.createItem(OWNER_PRINCIPAL, { title: 'next' });
  let attempts = 0;
  fetchMock.mock.mockImplementation(async () => {
    attempts++;
    if (attempts === 1) return new Response('secret body', { status: 503 });
    throw new Error('ambiguous outcome');
  });
  const next = morning + day;
  await deliverDue(engine, bot, next);
  assert.equal(await nextWakeup(db, next, bot), next + minute);
  await deliverDue(engine, bot, next + minute);
  await deliverDue(engine, bot, next + 5 * minute);
  assert.equal(attempts, 2);
  const record = await db.get("SELECT * FROM briefing_deliveries WHERE kind='morning'");
  assert.equal(record.state, 'unknown');
  assert.doesNotMatch(JSON.stringify(record), /secret body|ambiguous outcome/);
});

test('v2.1 Worker PATCH schedules a briefing without timed reminders and the DO rearms or clears immediately', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: morning - 60 * minute });
  const { db, engine, telegram, calls, pat, tokenPepper } = await reminderFixture(t);
  const scheduled = [];
  const env = { ...telegram, DB: asD1(db), FOLIO_TOKEN_PEPPER: tokenPepper,
    SYNC_HUB: { idFromName: name => name, get: () => ({ fetch: (url, init) => hub.fetch(new Request(url, init)) }) } };
  const hub = new WorkspaceSyncDO({
    storage: { async setAlarm(ms) { scheduled.push(ms); }, async deleteAlarm() { scheduled.push(null); } },
    getWebSockets: () => [],
  }, env);
  const patch = async body => {
    const pending = [];
    const response = await worker.fetch(new Request('https://todo.test/api/v1/settings', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + pat, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), env, { waitUntil: promise => pending.push(promise) });
    assert.equal(response.status, 200);
    await Promise.all(pending);
  };
  await engine.createItem(OWNER_PRINCIPAL, { title: 'only private', visibility: 'private' });
  await patch({ dayStartTime: '10:30' });
  assert.equal(scheduled.at(-1), morning - 30 * minute);
  t.mock.timers.setTime(morning - 30 * minute);
  await hub.alarm();
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /另有 1 项私密事项/);
  assert.doesNotMatch(calls[0].body.text, /only private/);
  assert.equal(scheduled.at(-1), evening);
  await patch({ briefingChannel: 'ios' });
  assert.equal(scheduled.at(-1), null);
});

test('v2.1 follow-up time starts at actual Telegram response, snooze clears primary and follow-up IDs', async t => {
  const start = morning - 90 * minute;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, engine, bot, fetchMock } = await reminderFixture(t);
  const item = await engine.createItem(OWNER_PRINCIPAL, { title: 'slow delivery', remindAt: new Date(start).toISOString(), remindTier: 'alarm' });
  let count = 0;
  fetchMock.mock.mockImplementation(async () => {
    t.mock.timers.tick(5000);
    return Response.json({ ok: true, result: { message_id: ++count } });
  });
  await deliverDue(engine, bot);
  const nudgeAt = start + 5000 + 15 * minute;
  assert.equal(await nextWakeup(db, Date.now(), bot), nudgeAt);
  t.mock.timers.setTime(nudgeAt);
  await deliverDue(engine, bot);
  assert.equal(count, 2);
  const result = await engine.updateItem(OWNER_PRINCIPAL, item.id, { remindAt: new Date(nudgeAt + day).toISOString() });
  assert.deepEqual(result.cancelledTelegramMessageIds, ['1','2']);
});
