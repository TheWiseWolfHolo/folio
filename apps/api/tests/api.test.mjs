import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ALL_SCOPES,
  createCapabilityToken,
  FolioEngine,
  hashOwnerPassphrase,
  OWNER_PRINCIPAL,
  randomHex,
  runMigrations,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { createFolioApp } from '../dist/app.js';
import { InMemoryRealtimeHub } from '../dist/realtime.js';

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

    // 20. Pluggable Extensions & Speech API: owner-only, SSRF guard, encrypted key never returned, browser fallback TTS
    const extAgent = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      headers: { Authorization: `Bearer ${agentBearer}` },
    });
    assert.equal(extAgent.status, 403);

    const extGet = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(extGet.status, 200);
    const extJson = await extGet.json();
    assert.equal(extJson.config.ttsDriver, 'fish-audio');
    assert.equal(extJson.config.ttsModel, 's2.1-pro-free');
    assert.ok(extJson.drivers.some((d) => d.id === 'custom-http'));

    // SSRF guard blocks loopback / metadata URLs in extensions
    const ssrfExt = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ ttsBaseUrl: 'https://169.254.169.254/latest' }),
    });
    assert.equal(ssrfExt.status, 400);

    // Storing custom API key encrypts it and NEVER returns plaintext
    const patchExt = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        ttsApiKey: 'sk-super-secret-tts-key',
        voicePresets: [
          ...extJson.config.voicePresets,
          { id: 'v_custom', name: '收藏音色', driver: 'fish-audio', voiceId: 'abc123def456' },
        ],
        activeVoicePresetId: 'v_custom',
      }),
    });
    assert.equal(patchExt.status, 200);
    const patchedExtText = await patchExt.text();
    assert.equal(patchedExtText.includes('sk-super-secret-tts-key'), false);
    const patchedExtJson = JSON.parse(patchedExtText);
    assert.equal(patchedExtJson.config.hasCustomTtsKey, true);

    // Switching to browser mode returns clean spoken briefing script with private items excluded
    await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ ttsDriver: 'browser' }),
    });
    const ttsRes = await app.request('http://127.0.0.1:8787/api/v1/speech/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ mode: 'today_briefing' }),
    });
    assert.equal(ttsRes.status, 200);
    const ttsJson = await ttsRes.json();
    assert.equal(ttsJson.fallback, 'browser');
    assert.equal(ttsJson.text.includes('314159'), false);

    // 21. Audit security regressions: attachment standard->private re-encryption, IPv6/host-template SSRF blocks, propose_only/ro upload guards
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

    // IPv6 & trailing-dot & host-template SSRF bypasses ALL blocked (400)
    for (const badUrl of [
      'https://[::1]/v1/tts',
      'https://[::ffff:127.0.0.1]/v1/tts',
      'https://[::ffff:7f00:1]/v1/tts',
      'https://localhost./v1/tts',
      'https://100.64.0.1/v1/tts',
    ]) {
      const r = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ ttsBaseUrl: badUrl }),
      });
      assert.equal(r.status, 400, `Expected 400 for SSRF URL ${badUrl}`);
    }
    const hostTplBad = await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ customHttp: { url: 'https://{{model}}/tts' } }),
    });
    assert.equal(hostTplBad.status, 400);

    // Fish Audio typo model fails closed (400) instead of billing paid s3-pro
    await app.request('http://127.0.0.1:8787/api/v1/extensions', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ ttsDriver: 'fish-audio', ttsModel: 's3-pro-freee' }),
    });
    const typoTts = await app.request('http://127.0.0.1:8787/api/v1/speech/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ mode: 'custom', text: '测试拼写拦截' }),
    });
    assert.equal(typoTts.status, 400);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
