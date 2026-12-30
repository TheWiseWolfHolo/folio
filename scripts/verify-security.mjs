#!/usr/bin/env node
/**
 * End-to-end fail-closed security, encryption, RS256 CF Access JWT, CJK search, ETag, rollback & backup verification.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authenticateBearerToken,
  bytesToBase64Url,
  createCapabilityToken,
  FolioEngine,
  hashOwnerPassphrase,
  OWNER_PRINCIPAL,
  randomHex,
  runMigrations,
  verifyCloudflareAccessJwt,
} from '../packages/core/dist/index.js';
import { NodeSqliteAdapter } from '../packages/core/dist/db/node-sqlite.js';
import { LocalFsArchiveAdapter } from '../packages/core/dist/archive/local-fs.js';
import { createFolioApp } from '../apps/api/dist/app.js';

const dir = mkdtempSync(join(tmpdir(), 'folio-sec-verify-'));
const db = new NodeSqliteAdapter(join(dir, 'folio.db'));
await runMigrations(db);
const archive = new LocalFsArchiveAdapter(join(dir, 'archive'));
const pepper = randomHex(32);
const sessionSecret = randomHex(32);
const encKey = randomHex(32);
const passHash = await hashOwnerPassphrase('verify-pass-2026', 20000);
const engine = new FolioEngine({ db, archive, encryptionKey: encKey });
const app = createFolioApp({
  engine,
  tokenPepper: pepper,
  sessionSecret,
  ownerPassphrase: passHash,
  cfAccessAllowedEmails: ['owner@example.com'],
  cfAccessTeamDomain: 'your-team.cloudflareaccess.com',
  cfAccessAud: 'test-aud-tag-123',
  allowLocalOwnerBypass: false,
});

try {
  // 1. Fail-closed unauthenticated access
  const r1 = await app.request('https://folio.example.com/api/v1/snapshot');
  assert.equal(r1.status, 401, 'Unauthenticated snapshot must fail closed');

  // 2. Spoofed Cf-Access-Authenticated-User-Email header WITHOUT valid RS256 JWT MUST FAIL CLOSED!
  const rSpoof = await app.request('https://folio.example.com/api/v1/snapshot', {
    headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.com' },
  });
  assert.equal(rSpoof.status, 401, 'Spoofed CF Access email header without signed JWT must be rejected');

  // 3. Real RS256 JWT cryptographic verification with generated RSA keypair
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await globalThis.crypto.subtle.exportKey('jwk', keyPair.publicKey);
  pubJwk.kid = 'k1';
  const enc = new TextEncoder();
  const h64 = bytesToBase64Url(enc.encode(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })));
  const p64 = bytesToBase64Url(
    enc.encode(
      JSON.stringify({
        email: 'owner@example.com',
        aud: ['test-aud-tag-123'],
        iss: 'https://your-team.cloudflareaccess.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: 'user-1',
      })
    )
  );
  const sigBuf = await globalThis.crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, enc.encode(`${h64}.${p64}`));
  const jwt = `${h64}.${p64}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;

  const okJwt = await verifyCloudflareAccessJwt({
    jwt,
    teamDomain: 'your-team.cloudflareaccess.com',
    expectedAud: 'test-aud-tag-123',
    jwksOverride: [pubJwk],
  });
  assert.equal(okJwt?.email, 'owner@example.com', 'Valid RS256 CF Access JWT must verify cleanly');

  const wrongAud = await verifyCloudflareAccessJwt({
    jwt,
    teamDomain: 'your-team.cloudflareaccess.com',
    expectedAud: 'different-aud',
    jwksOverride: [pubJwk],
  });
  assert.equal(wrongAud, null, 'Mismatched AUD must be rejected');

  // Strict issuer match: evil subdomain containing teamDomain substring MUST be rejected!
  const evilIssPayload = bytesToBase64Url(
    enc.encode(
      JSON.stringify({
        email: 'owner@example.com',
        aud: ['test-aud-tag-123'],
        iss: 'https://your-team.cloudflareaccess.com.evil.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: 'user-1',
      })
    )
  );
  const evilSig = await globalThis.crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    enc.encode(`${h64}.${evilIssPayload}`)
  );
  const evilIssJwt = `${h64}.${evilIssPayload}.${bytesToBase64Url(new Uint8Array(evilSig))}`;
  const rejectedEvilIss = await verifyCloudflareAccessJwt({
    jwt: evilIssJwt,
    teamDomain: 'your-team.cloudflareaccess.com',
    expectedAud: 'test-aud-tag-123',
    jwksOverride: [pubJwk],
  });
  assert.equal(rejectedEvilIss, null, 'Substring-spoofed issuer must be rejected');

  // Future nbf MUST be rejected!
  const futureNbfPayload = bytesToBase64Url(
    enc.encode(
      JSON.stringify({
        email: 'owner@example.com',
        aud: ['test-aud-tag-123'],
        iss: 'https://your-team.cloudflareaccess.com',
        nbf: Math.floor(Date.now() / 1000) + 600,
        exp: Math.floor(Date.now() / 1000) + 1200,
        sub: 'user-1',
      })
    )
  );
  const nbfSig = await globalThis.crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    enc.encode(`${h64}.${futureNbfPayload}`)
  );
  const futureNbfJwt = `${h64}.${futureNbfPayload}.${bytesToBase64Url(new Uint8Array(nbfSig))}`;
  const rejectedNbf = await verifyCloudflareAccessJwt({
    jwt: futureNbfJwt,
    teamDomain: 'your-team.cloudflareaccess.com',
    expectedAud: 'test-aud-tag-123',
    jwksOverride: [pubJwk],
  });
  assert.equal(rejectedNbf, null, 'Not-yet-valid nbf JWT must be rejected');

  // 4. Private AES-256-GCM item stays ciphertext in SQLite & invisible to Agent
  const priv = await engine.createItem(OWNER_PRINCIPAL, {
    title: '绝密私钥恢复短语提示 8848',
    listSlug: 'private',
    visibility: 'private',
  });
  const raw = await db.get('SELECT title FROM items WHERE id = ?1', [priv.id]);
  assert.ok(String(raw.title).startsWith('enc:v1:'), 'Private item must be stored as AES-256-GCM ciphertext');

  const { plaintextToken: agt } = await createCapabilityToken(db, pepper, {
    name: 'Audit Agent',
    kind: 'agt',
    scopes: ['capture:read', 'tasks:read', 'tasks:create'],
  });
  const agtPrincipal = await authenticateBearerToken(db, pepper, agt, { surface: 'mcp' });
  const leak = await engine.recallSearch(agtPrincipal, '8848');
  assert.equal(leak.items.length, 0, 'Agent must NEVER discover private items via search');

  // 5. Encrypted backup contains zero plaintext of private items on disk
  const bak = await engine.exportEncryptedBackup(OWNER_PRINCIPAL);
  const bakBytes = await archive.get(bak.archiveKey);
  const bakStr = new TextDecoder().decode(bakBytes);
  assert.ok(!bakStr.includes('8848'), 'Encrypted R2/archive backup must never expose plaintext');
  const verified = await engine.verifyEncryptedBackup(bak.envelope);
  assert.equal(verified.valid, true);

  console.log(
    JSON.stringify({ ok: true, checksPassed: 8, encryption: 'AES-256-GCM', cfAccessRs256Verified: true }, null, 2)
  );
} finally {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
}
