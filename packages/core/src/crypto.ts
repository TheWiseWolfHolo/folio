const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const enc = new TextEncoder();
const dec = new TextDecoder();

type SubtleBuffer = ArrayBuffer | ArrayBufferView<ArrayBuffer>;

function toSubtleBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

// Precomputed IEEE 802.3 CRC32 table for offline token checksum verification
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(input: Uint8Array | string): number {
  const bytes = typeof input === 'string' ? enc.encode(input) : input;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (CRC_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeBase62Uint32(n: number, padLen = 6): string {
  let v = n >>> 0;
  let out = '';
  while (v > 0) {
    out = (BASE62[v % 62] ?? '0') + out;
    v = Math.floor(v / 62);
  }
  return out.padStart(padLen, '0');
}

export function randomBase62(length: number): string {
  // Rejection sampling to avoid modulo bias (62 * 4 = 248)
  const chars: string[] = [];
  const buf = new Uint8Array(Math.ceil(length * 1.5));
  while (chars.length < length) {
    globalThis.crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < length; i++) {
      const b = buf[i] ?? 255;
      if (b < 248) {
        chars.push(BASE62[b % 62] ?? '0');
      }
    }
  }
  return chars.join('');
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(str: string): Uint8Array {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const binary = atob(b64 + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomHex(byteLength = 32): string {
  const b = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(b);
  return bytesToHex(b);
}

/** Constant-time equality comparison for fixed or variable byte buffers. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i % ab.length] ?? 0) ^ (bb[i % bb.length] ?? 0);
  }
  return diff === 0;
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', toSubtleBuffer(data));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toSubtleBuffer(enc.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, toSubtleBuffer(enc.encode(message)));
  return bytesToHex(new Uint8Array(sig));
}

export async function hmacSha256Raw(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toSubtleBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, toSubtleBuffer(enc.encode(message)));
  return new Uint8Array(sig);
}

export type OpaqueTokenKind = 'cap' | 'ro' | 'agt' | 'pat';

export interface GeneratedToken {
  plaintext: string;
  keyId: string;
  kind: OpaqueTokenKind;
  prefix: string;
}

/**
 * Generates an identifiable, CRC32-checksummed, 256-bit opaque capability token:
 *   td_<kind>_live_<keyId8>_<secret43><crc32_6>
 * Double-click selectable, scannable by secret scanners, offline typo-detectable.
 */
export function generateOpaqueToken(kind: OpaqueTokenKind, env: 'live' | 'test' = 'live'): GeneratedToken {
  const keyId = randomBase62(8).toLowerCase();
  const secret = randomBase62(43); // > 256 bits of entropy (62^43 > 2^256)
  const body = `td_${kind}_${env}_${keyId}_${secret}`;
  const checksum = encodeBase62Uint32(crc32(body), 6);
  return {
    plaintext: `${body}${checksum}`,
    keyId,
    kind,
    prefix: `td_${kind}_${env}_${keyId}`,
  };
}

export interface ParsedTokenHeader {
  kind: OpaqueTokenKind;
  env: 'live' | 'test';
  keyId: string;
  prefix: string;
}

/**
 * Offline validation of token prefix structure and CRC32 checksum before any DB query.
 * Never logs or echoes the secret body.
 */
export function parseAndVerifyTokenSyntax(token: string): ParsedTokenHeader | null {
  const match = /^td_(cap|ro|agt|pat)_(live|test)_([a-z0-9]{8})_([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/.exec(token.trim());
  if (!match) return null;
  const [, kind, env, keyId, secret, checksum] = match;
  if (!kind || !env || !keyId || !secret || !checksum) return null;
  const body = `td_${kind}_${env}_${keyId}_${secret}`;
  const expected = encodeBase62Uint32(crc32(body), 6);
  if (!timingSafeEqualStr(checksum, expected)) return null;
  return {
    kind: kind as OpaqueTokenKind,
    env: env as 'live' | 'test',
    keyId,
    prefix: `td_${kind}_${env}_${keyId}`,
  };
}

export async function hashCapabilityToken(pepper: string, fullToken: string): Promise<string> {
  if (!pepper || pepper.length < 16) {
    throw new Error('Token pepper must be at least 16 characters');
  }
  return hmacSha256Hex(pepper, `folio-token-v1:${fullToken.trim()}`);
}

type AesSubKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.deriveKey>>;

/**
 * Derives a 256-bit AES-GCM subkey via HKDF-SHA256 from master secret + domain purpose.
 */
async function deriveAesKey(masterSecret: string, purpose: string): Promise<AesSubKey> {
  if (!masterSecret || masterSecret.trim().length < 16) {
    throw new Error('Encryption master secret must be at least 16 characters');
  }
  const rawSecret = /^[0-9a-fA-F]{64}$/.test(masterSecret.trim())
    ? hexToBytes(masterSecret.trim())
    : enc.encode(masterSecret);
  const ikm = await globalThis.crypto.subtle.importKey('raw', toSubtleBuffer(rawSecret), 'HKDF', false, ['deriveKey']);
  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toSubtleBuffer(enc.encode('folio-envelope-salt-v1')),
      info: toSubtleBuffer(enc.encode(`folio:${purpose}`)),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

const ENC_PREFIX = 'enc:v1:';

export function isEncryptedValue(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * AES-256-GCM field-level encryption with AAD binding (prevents cross-record ciphertext transplant).
 */
export async function encryptField(masterSecret: string, plaintext: string, aad: string): Promise<string> {
  const key = await deriveAesKey(masterSecret, 'field-encryption-v1');
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(aad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(enc.encode(plaintext))
  );
  return `${ENC_PREFIX}${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptField(masterSecret: string, encoded: string, aad: string): Promise<string> {
  if (!encoded.startsWith(ENC_PREFIX)) {
    throw new Error('Expected encrypted field prefix enc:v1:');
  }
  const rest = encoded.slice(ENC_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) throw new Error('Malformed encrypted field');
  const iv = base64UrlToBytes(rest.slice(0, sep));
  if (iv.length !== 12) throw new Error('Invalid AES-GCM IV length');
  const ciphertext = base64UrlToBytes(rest.slice(sep + 1));
  const key = await deriveAesKey(masterSecret, 'field-encryption-v1');
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(aad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(ciphertext)
  );
  return dec.decode(plainBuf);
}

const BIN_MAGIC = new Uint8Array([0x46, 0x4c, 0x42, 0x31]); // "FLB1"

/**
 * Binary AES-256-GCM encryption for private R2 attachments (4-byte magic + 12-byte IV + ciphertext).
 */
export async function encryptBinaryBlob(
  masterSecret: string,
  plaintext: Uint8Array,
  aad: string
): Promise<Uint8Array> {
  const key = await deriveAesKey(masterSecret, 'attachment-encryption-v1');
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(aad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(plaintext)
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const out = new Uint8Array(4 + 12 + cipherBytes.byteLength);
  out.set(BIN_MAGIC, 0);
  out.set(iv, 4);
  out.set(cipherBytes, 16);
  return out;
}

export async function decryptBinaryBlob(
  masterSecret: string,
  encoded: Uint8Array,
  aad: string
): Promise<Uint8Array> {
  if (
    encoded.byteLength < 4 + 12 + 16 ||
    encoded[0] !== BIN_MAGIC[0] ||
    encoded[1] !== BIN_MAGIC[1] ||
    encoded[2] !== BIN_MAGIC[2] ||
    encoded[3] !== BIN_MAGIC[3]
  ) {
    throw new Error('Malformed encrypted attachment blob');
  }
  const iv = encoded.subarray(4, 16);
  const ciphertext = encoded.subarray(16);
  const key = await deriveAesKey(masterSecret, 'attachment-encryption-v1');
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(aad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(ciphertext)
  );
  return new Uint8Array(plainBuf);
}

export interface EncryptedBackupEnvelope {
  format: 'folio-encrypted-backup-v1';
  cipher: 'AES-256-GCM';
  kdf: 'HKDF-SHA256';
  createdAt: string;
  aad: string;
  iv: string;
  ciphertext: string;
  plaintextSha256: string;
}

/**
 * Encrypts a full JSON snapshot/archive for safe offsite storage in Cloudflare R2 / S3 / disk.
 */
export async function encryptBackupEnvelope(
  masterSecret: string,
  payload: unknown,
  createdAt = new Date().toISOString()
): Promise<EncryptedBackupEnvelope> {
  const plaintext = JSON.stringify(payload);
  const plaintextSha256 = await sha256Hex(plaintext);
  const aad = `folio-backup-v1:${createdAt}`;
  const key = await deriveAesKey(masterSecret, 'backup-envelope-v1');
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(aad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(enc.encode(plaintext))
  );
  return {
    format: 'folio-encrypted-backup-v1',
    cipher: 'AES-256-GCM',
    kdf: 'HKDF-SHA256',
    createdAt,
    aad,
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
    plaintextSha256,
  };
}

export async function decryptBackupEnvelope<T = unknown>(
  masterSecret: string,
  envelope: EncryptedBackupEnvelope
): Promise<T> {
  if (envelope.format !== 'folio-encrypted-backup-v1') {
    throw new Error(`Unsupported backup envelope format: ${String(envelope.format)}`);
  }
  const expectedAad = `folio-backup-v1:${envelope.createdAt}`;
  if (envelope.aad !== expectedAad) {
    throw new Error('Backup envelope AAD mismatch');
  }
  const key = await deriveAesKey(masterSecret, 'backup-envelope-v1');
  const iv = base64UrlToBytes(envelope.iv);
  if (iv.length !== 12) throw new Error('Invalid backup AES-GCM IV length');
  const ciphertext = base64UrlToBytes(envelope.ciphertext);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toSubtleBuffer(iv),
      additionalData: toSubtleBuffer(enc.encode(expectedAad)),
      tagLength: 128,
    },
    key,
    toSubtleBuffer(ciphertext)
  );
  const plaintext = dec.decode(plainBuf);
  if (envelope.plaintextSha256) {
    const actualSha = await sha256Hex(plaintext);
    if (!timingSafeEqualStr(actualSha, envelope.plaintextSha256)) {
      throw new Error('Backup integrity SHA-256 mismatch');
    }
  }
  const payload: unknown = JSON.parse(plaintext);
  if (payload && typeof payload === 'object' && 'schemaVersion' in payload &&
      (payload.schemaVersion === 1 || payload.schemaVersion === 2) && 'items' in payload && Array.isArray(payload.items)) {
    for (const item of payload.items as unknown[]) {
      if (item && typeof item === 'object' && !('remindTier' in item)) Object.assign(item, { remindTier: 'standard' });
    }
  }
  return payload as T;
}

/**
 * WebCrypto-portable PBKDF2-SHA256 owner passphrase hashing.
 * Default 100,000 iterations matches Cloudflare Workers production WebCrypto ceiling (100k max).
 */
export async function hashOwnerPassphrase(passphrase: string, iterations = 100000): Promise<string> {
  const safeIterations = Math.max(10000, Math.min(100000, Math.floor(iterations)));
  const salt = new Uint8Array(16);
  globalThis.crypto.getRandomValues(salt);
  const key = await globalThis.crypto.subtle.importKey('raw', toSubtleBuffer(enc.encode(passphrase)), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const derived = await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toSubtleBuffer(salt), iterations: safeIterations },
    key,
    256
  );
  return `pbkdf2$sha256$${safeIterations}$${bytesToBase64Url(salt)}$${bytesToBase64Url(new Uint8Array(derived))}`;
}

export async function verifyOwnerPassphrase(passphrase: string, stored: string): Promise<boolean> {
  if (!stored.startsWith('pbkdf2$sha256$')) {
    // Compare fixed-length HMAC digests so variable passphrase byte length is never leaked via timing
    const nonce = randomHex(16);
    const [a, b] = await Promise.all([hmacSha256Hex(nonce, passphrase), hmacSha256Hex(nonce, stored)]);
    return timingSafeEqualStr(a, b);
  }
  const parts = stored.split('$');
  if (parts.length !== 5) return false;
  const iterations = Number.parseInt(parts[2] ?? '0', 10);
  const salt = base64UrlToBytes(parts[3] ?? '');
  const expected = parts[4] ?? '';
  if (!Number.isFinite(iterations) || iterations < 10000 || salt.length < 8) return false;
  const key = await globalThis.crypto.subtle.importKey('raw', toSubtleBuffer(enc.encode(passphrase)), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const derived = await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toSubtleBuffer(salt), iterations },
    key,
    256
  );
  return timingSafeEqualStr(bytesToBase64Url(new Uint8Array(derived)), expected);
}

export interface CloudflareAccessJwtPayload {
  email: string;
  aud: string[];
  iss: string;
  exp: number;
  sub: string;
}

interface JwkKey {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
}

const jwksCache = new Map<string, { fetchedAt: number; keys: JwkKey[] }>();

/**
 * Cryptographically verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` RS256 JWT
 * against `https://<teamDomain>/cdn-cgi/access/certs`, checking signature, `aud`, `exp`, and `iss`.
 * 100% WebCrypto portable across Node 24 and Cloudflare Workers.
 */
export async function verifyCloudflareAccessJwt(opts: {
  jwt: string;
  teamDomain: string; // e.g. 'your-team.cloudflareaccess.com'
  expectedAud: string;
  nowSec?: number;
  jwksOverride?: JwkKey[];
}): Promise<CloudflareAccessJwtPayload | null> {
  const parts = opts.jwt.trim().split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header: { alg?: string; kid?: string };
  let payload: { email?: string; aud?: string | string[]; iss?: string; exp?: number; nbf?: number; sub?: string };
  let signature: Uint8Array;
  try {
    header = JSON.parse(dec.decode(base64UrlToBytes(headerB64)));
    payload = JSON.parse(dec.decode(base64UrlToBytes(payloadB64)));
    signature = base64UrlToBytes(sigB64);
  } catch {
    return null;
  }

  if (header.alg !== 'RS256') return null;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null;

  const audList = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === 'string' ? [payload.aud] : [];
  if (!audList.includes(opts.expectedAud)) return null;

  // Strict exact issuer match (never substring .includes()!)
  const cleanDomain = opts.teamDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  const expectedIss = `https://${cleanDomain}`;
  const actualIss = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '').toLowerCase() : '';
  if (actualIss !== expectedIss) return null;
  if (!payload.email || typeof payload.email !== 'string') return null;

  const fetchJwks = async (forceRefresh = false): Promise<JwkKey[]> => {
    if (opts.jwksOverride && opts.jwksOverride.length > 0) return opts.jwksOverride;
    const cached = jwksCache.get(cleanDomain);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 300_000) {
      return cached.keys;
    }
    if (forceRefresh && cached && Date.now() - cached.fetchedAt < 30_000) {
      return cached.keys;
    }
    try {
      const res = await fetch(`https://${cleanDomain}/cdn-cgi/access/certs`);
      if (!res.ok) return [];
      const body = (await res.json()) as { keys?: JwkKey[] };
      const fresh = body.keys ?? [];
      jwksCache.set(cleanDomain, { fetchedAt: Date.now(), keys: fresh });
      return fresh;
    } catch {
      return [];
    }
  };

  let keys = await fetchJwks(false);
  if (header.kid && !keys.some((k) => k.kid === header.kid)) {
    // Support seamless Cloudflare Access JWKS key rotation
    keys = await fetchJwks(true);
  }

  const candidateKeys = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
  const signingInput = enc.encode(`${headerB64}.${payloadB64}`);

  for (const jwk of candidateKeys) {
    if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) continue;
    try {
      const pubKey = await globalThis.crypto.subtle.importKey(
        'jwk',
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg, ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      const valid = await globalThis.crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        pubKey,
        toSubtleBuffer(signature),
        toSubtleBuffer(signingInput)
      );
      if (valid) {
        return {
          email: payload.email.trim().toLowerCase(),
          aud: audList,
          iss: expectedIss,
          exp: payload.exp,
          sub: payload.sub ?? payload.email,
        };
      }
    } catch {
      // try next key
    }
  }
  return null;
}

export interface SessionPayload {
  sub: string;
  actorId: string;
  iat: number;
  exp: number;
}

export async function signSessionCookie(secret: string, payload: SessionPayload): Promise<string> {
  const body = bytesToBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = await hmacSha256Hex(secret, `folio-session-v1:${body}`);
  return `v1.${body}.${sig}`;
}

export async function verifySessionCookie(
  secret: string,
  cookie: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<SessionPayload | null> {
  const parts = cookie.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const body = parts[1] ?? '';
  const sig = parts[2] ?? '';
  const expected = await hmacSha256Hex(secret, `folio-session-v1:${body}`);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(dec.decode(base64UrlToBytes(body))) as SessionPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < nowSec) return null;
    if (typeof parsed.sub !== 'string' || typeof parsed.actorId !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}
