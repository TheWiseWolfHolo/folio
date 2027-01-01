import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { briefingMessage } from './briefing.js';
import { snooze, TelegramBot, type TelegramEnv } from './telegram.js';
import {
  assertAnyReadScope,
  assertHumanOnly,
  assertRealtimeOwner,
  assertScope,
  authenticateBearerToken,
  createCapabilityToken,
  FolioEngine,
  FolioError,
  isOwnerPrincipal,
  listCapabilityTokens,
  MAX_ATTACHMENT_BYTES,
  OWNER_PRINCIPAL,
  ReminderTimeSchema, RHYTHM_KEYS, SNOOZE_PRESETS,
  DateOnlySchema, WindowDaysSchema,
  revokeCapabilityToken,
  sha256Hex,
  signSessionCookie,
  verifyCloudflareAccessJwt,
  verifyOwnerPassphrase,
  verifySessionCookie,
  type AuthPrincipal,
  type ByteRange,
  type Horizon,
  type ItemKind,
  type ItemStatus,
  type TriageState,
  type Visibility,
} from '@folio/core';
import { handleStatelessMcpHttpRequest } from '@folio/mcp';
import type { RealtimeHub } from './realtime.js';

export type RealtimeMode = 'sse' | 'ws' | 'poll';

export interface ReleaseObjectResult {
  body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer;
  contentType?: string;
  size?: number;
  etag?: string;
}

export interface ReleasesBucketStore {
  /** Ranged reads return only the requested bytes. size always denotes the complete object. */
  get(key: string, opts?: { range: ByteRange }): Promise<ReleaseObjectResult | null>;
  head?(key: string): Promise<{ size: number; etag: string; contentType?: string } | null>;
}

export interface FolioAppDeps {
  telegram?: TelegramEnv;
  reschedule?: () => Promise<void>;
  waitUntil?: (promise: Promise<unknown>) => void;
  engine: FolioEngine;
  tokenPepper: string;
  sessionSecret: string;
  /** Optional passphrase or PBKDF2 hash. When set, Web UI requires login (fail-closed). */
  ownerPassphrase?: string | null;
  /** Optional allowlisted emails when deployed behind Cloudflare Zero Trust Access. */
  cfAccessAllowedEmails?: string[];
  /** Cloudflare Access team domain (e.g. your-team.cloudflareaccess.com) for RS256 JWKS verification. */
  cfAccessTeamDomain?: string | null;
  /** Cloudflare Access Application Audience (AUD) tag for RS256 JWT verification. */
  cfAccessAud?: string | null;
  /** Allows unauthenticated loopback owner access ONLY in local dev when passphrase & CF Access are unset. */
  allowLocalOwnerBypass?: boolean;
  realtime?: RealtimeHub;
  realtimeMode?: RealtimeMode;
  /** Authenticated WebSocket upgrade hook (used by Cloudflare Workers Durable Object). */
  onWebSocketUpgrade?: (request: Request, principal: AuthPrincipal) => Promise<Response>;
  /** Optional private R2 bucket store (`folio-releases`) for authenticated self-updates. */
  releasesStore?: ReleasesBucketStore;
}

const queryBoolean = z.enum(['true', 'false', '1', '0']).transform(v => v === 'true' || v === '1');
const itemFilters = z.object({
  activeOnly: queryBoolean.optional(), dueFrom: DateOnlySchema.optional(), dueTo: DateOnlySchema.optional(),
  hasBilling: queryBoolean.optional(), hasRecurrence: queryBoolean.optional(),
});
const windowDays = z.preprocess(value => value == null ? undefined : Number(value), WindowDaysSchema);
const SESSION_COOKIE_NAME = 'folio_session';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_FAILURES = 10;

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const rawVal = part.slice(eq + 1).trim();
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      try {
        out[k] = decodeURIComponent(rawVal);
      } catch {
        out[k] = rawVal;
      }
    }
  }
  return out;
}

function extractHostOnly(hostHeader: string): string {
  const clean = hostHeader.trim().toLowerCase();
  if (!clean) return '';
  if (clean.startsWith('[')) {
    const closeIdx = clean.indexOf(']');
    return closeIdx > 0 ? clean.slice(0, closeIdx + 1) : clean;
  }
  const colonIdx = clean.indexOf(':');
  return colonIdx > 0 ? clean.slice(0, colonIdx) : clean;
}

function isLoopbackRequest(c: Context): boolean {
  try {
    const urlHost = new URL(c.req.url).hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(urlHost)) return false;
    const rawHostHeader = c.req.header('host');
    if (rawHostHeader) {
      const headerHost = extractHostOnly(rawHostHeader);
      if (!LOOPBACK_HOSTS.has(headerHost)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isHttpsRequest(c: Context): boolean {
  const proto = c.req.header('x-forwarded-proto') || new URL(c.req.url).protocol.replace(':', '');
  return proto === 'https';
}

function isSameOriginCheck(c: Context, opts: { requireOrigin: boolean; allowDevLoopback: boolean }): boolean {
  const secFetchSite = (c.req.header('sec-fetch-site') || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = c.req.header('origin');
  if (!origin) return !opts.requireOrigin;
  if (origin === 'null') return false;

  try {
    const reqUrl = new URL(c.req.url);
    const origUrl = new URL(origin);
    // Account for reverse proxies forwarding https -> http internally
    const effectiveProto = (c.req.header('x-forwarded-proto') || reqUrl.protocol.replace(':', '')).toLowerCase();
    const expectedOrigin = `${effectiveProto}://${reqUrl.host.toLowerCase()}`;
    if (origUrl.origin.toLowerCase() === expectedOrigin || origUrl.origin.toLowerCase() === reqUrl.origin.toLowerCase()) {
      return true;
    }
    // Allow local Vite dev proxy -> loopback API ONLY in local dev bypass mode
    if (opts.allowDevLoopback && isLoopbackRequest(c)) {
      return LOOPBACK_HOSTS.has(origUrl.hostname.toLowerCase());
    }
    return false;
  } catch {
    return false;
  }
}

function matchesEtag(value: string | undefined, etag: string): boolean {
  if (!value) return false;
  if (value.trim() === '*') return true;
  const tags = value.match(/(?:W\/)?"[^"]*"/gi);
  return tags?.some(tag => tag.replace(/^W\//i, '') === etag.replace(/^W\//i, '')) ?? false;
}

function parseRange(value: string, size: number): ByteRange | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || size <= 0) return null;
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length > 0 ? { offset: size - length, length } : null;
  }
  const offset = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}

async function download(
  c: Context, headers: Headers, size: number, etag: string,
  read: (range?: ByteRange) => Promise<ReleaseObjectResult['body']>, allowRange = true
) {
  headers.set('ETag', etag);
  if (allowRange) headers.set('Accept-Ranges', 'bytes');
  const value = allowRange ? c.req.header('Range') : undefined;
  if (value === undefined && matchesEtag(c.req.header('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  const range = value === undefined ? undefined : parseRange(value, size);
  if (range === null) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 416, headers });
  }
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`);
  headers.set('Content-Length', String(range?.length ?? size));
  const body = await read(range);
  return new Response(body as ConstructorParameters<typeof Response>[0], { status: range ? 206 : 200, headers });
}

async function releaseResponse(c: Context, store: ReleasesBucketStore, key: string, filename?: string) {
  const missing = () => new FolioError({
    message: filename ? 'Update package not found.' : 'No release published yet for this platform.',
    type: 'not_found', httpStatus: 404, exitCode: 3,
  });
  const headers = new Headers({
    'Cache-Control': filename ? 'private, max-age=31536000, immutable' : 'no-store, no-cache, must-revalidate',
    'Content-Type': filename ? 'application/octet-stream' : 'application/json; charset=utf-8',
  });
  if (filename) headers.set('Content-Disposition', `attachment; filename="${filename}"`);
  const quote = (tag: string) => /^(?:W\/)?"[^"]*"$/.test(tag) ? tag : `"${tag}"`;

  // R2 can answer validators and unsatisfiable ranges without opening the body.
  if (store.head && (c.req.header('If-None-Match') !== undefined || (filename && c.req.header('Range') !== undefined))) {
    const meta = await store.head(key);
    if (!meta) throw missing();
    if (filename && meta.contentType) headers.set('Content-Type', meta.contentType);
    return download(c, headers, meta.size, quote(meta.etag), async range => {
      const obj = await store.get(key, range ? { range } : undefined);
      if (!obj) throw missing();
      if (obj.etag && quote(obj.etag) !== quote(meta.etag)) {
        if (obj.body instanceof ReadableStream) await obj.body.cancel();
        throw new FolioError({ message: 'Release changed during download.', type: 'etag_mismatch', httpStatus: 412, exitCode: 5 });
      }
      return obj.body;
    }, !!filename);
  }

  const obj = await store.get(key);
  if (!obj) throw missing();
  if (filename && obj.contentType) headers.set('Content-Type', obj.contentType);
  if (obj.body instanceof ReadableStream && obj.etag && obj.size !== undefined && c.req.header('Range') === undefined) {
    const response = await download(c, headers, obj.size, quote(obj.etag), async () => obj.body, !!filename);
    if (response.status === 304) await obj.body.cancel();
    return response;
  }
  // Legacy stores only supply get(key). Derive missing metadata from the full in-memory object.
  const bytes = obj.body instanceof Uint8Array ? obj.body
    : new Uint8Array(obj.body instanceof ArrayBuffer ? obj.body : await new Response(obj.body).arrayBuffer());
  const etag = quote(obj.etag ?? await sha256Hex(bytes));
  return download(c, headers, bytes.byteLength, etag,
    async range => range ? bytes.subarray(range.offset, range.offset + range.length) : bytes, !!filename);
}

export function createFolioApp(deps: FolioAppDeps): Hono {
  const app = new Hono();
  const { engine, tokenPepper, sessionSecret } = deps;
  const telegram = new TelegramBot(deps.telegram ?? {});
  engine.onReminderChange = async change => {
    const pending = Promise.all([telegram.onChange(change), deps.reschedule?.()]);
    if (deps.waitUntil) deps.waitUntil(pending);
    else await pending;
  };
  const requirePassphrase = Boolean(deps.ownerPassphrase && deps.ownerPassphrase.trim().length > 0);
  const cfEmails = new Set((deps.cfAccessAllowedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const localBypassEnabled = Boolean(deps.allowLocalOwnerBypass) && !requirePassphrase && cfEmails.size === 0;
  const realtimeMode: RealtimeMode =
    deps.realtimeMode ?? (deps.realtime?.subscribe ? 'sse' : deps.onWebSocketUpgrade ? 'ws' : 'poll');

  // Lightweight sliding-window login brute-force limiter
  const loginFailures = new Map<string, number[]>();

  // Hardened security headers on every response (zero external CDNs, CSP 'self')
  app.use('*', async (c, next) => {
    await next();
    // Never mutate or reconstruct WebSocket 101 Switching Protocols responses (throws RangeError in workerd!)
    if (c.res.status === 101) return;
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'"
    );
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), geolocation=()');
  });

  // CSRF Origin + Sec-Fetch-Site guard for ALL state-changing cookie-authenticated API routes (including login/logout!)
  app.use('/api/v1/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !c.req.header('authorization')) {
      if (!isSameOriginCheck(c, { requireOrigin: false, allowDevLoopback: localBypassEnabled })) {
        return c.json({ ok: false, error: { code: 4, type: 'origin_denied', message: 'Cross-origin mutation blocked.' } }, 403);
      }
    }
    await next();
  });

  async function resolvePrincipal(
    c: Context,
    opts: { surface?: 'http' | 'mcp'; allowAnonymous?: boolean } = {}
  ): Promise<AuthPrincipal | null> {
    const authHeader = c.req.header('authorization');
    if (authHeader !== undefined) {
      if (!authHeader.toLowerCase().startsWith('bearer ')) {
        throw new FolioError({
          message: 'Unsupported Authorization scheme. Supply Authorization: Bearer <token>.',
          type: 'unauthorized',
          httpStatus: 401,
          exitCode: 4,
        });
      }
      const rawToken = authHeader.slice(7).trim();
      return authenticateBearerToken(engine.db, tokenPepper, rawToken, {
        surface: opts.surface ?? 'http', waitUntil: deps.waitUntil,
      });
    }

    // Never allow cookie auth on /mcp (MCP must authenticate with explicit Bearer capability token)
    if (opts.surface === 'mcp') {
      throw new FolioError({
        message: 'MCP endpoint requires an Authorization: Bearer <scoped-token> header.',
        type: 'unauthorized',
        httpStatus: 401,
        exitCode: 4,
      });
    }

    // Cryptographically verify Cloudflare Access RS256 JWT (`Cf-Access-Jwt-Assertion` or `CF_Authorization` cookie)
    // NEVER blindly trust spoofable headers without verifying RS256 signature + AUD + ISS + EXP + email!
    if (cfEmails.size > 0 && deps.cfAccessTeamDomain && deps.cfAccessAud) {
      const cookies = parseCookies(c.req.header('cookie'));
      const jwt = c.req.header('cf-access-jwt-assertion') || cookies['CF_Authorization'] || '';
      if (jwt) {
        const verified = await verifyCloudflareAccessJwt({
          jwt,
          teamDomain: deps.cfAccessTeamDomain,
          expectedAud: deps.cfAccessAud,
        });
        if (verified && cfEmails.has(verified.email)) {
          return OWNER_PRINCIPAL;
        }
      }
    }

    // Check signed owner session cookie
    const cookies = parseCookies(c.req.header('cookie'));
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (cookieVal) {
      const payload = await verifySessionCookie(sessionSecret, cookieVal);
      if (payload) return OWNER_PRINCIPAL;
    }

    // Local dev loopback convenience ONLY when ownerPassphrase & CF Access are unset AND request is strict loopback
    if (localBypassEnabled && isLoopbackRequest(c)) {
      return OWNER_PRINCIPAL;
    }

    if (opts.allowAnonymous) return null;
    throw new FolioError({
      message: 'Authentication required. Sign in with owner passphrase or supply a scoped Bearer token.',
      type: 'unauthorized',
      httpStatus: 401,
      exitCode: 4,
    });
  }

  // Centralized error formatter (never leaks internal stack/DB errors on 500)
  app.onError((err, c) => {
    if (err instanceof FolioError) {
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            type: err.type,
            message: err.message,
            recoverable: err.recoverable,
            suggestions: err.suggestions,
          },
        },
        err.httpStatus as 400
      );
    }
    if (err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'ZodError') {
      const rawIssues = (err as unknown as { issues?: unknown }).issues;
      const issues = Array.isArray(rawIssues)
        ? (rawIssues as Array<{ path?: Array<string | number>; message?: string }>)
        : [];
      const first = issues[0];
      const field = first?.path?.length ? first.path.join('.') : '';
      const detail = first?.message ? (field ? `${field}: ${first.message}` : first.message) : 'Invalid request payload.';
      return c.json(
        {
          ok: false,
          error: {
            code: 2,
            type: 'validation_error',
            message: detail,
            recoverable: true,
            suggestions: [],
          },
        },
        400
      );
    }
    return c.json(
      {
        ok: false,
        error: {
          code: 1,
          type: 'internal_error',
          message: 'Internal server error',
          recoverable: false,
          suggestions: [],
        },
      },
      500
    );
  });

  // ==================== HEALTH & AUTH ====================

  app.get('/api/v1/health', async (c) => {
    const rev = await engine.getCurrentRev();
    const settings = await engine.getSettings();
    return c.json({
      ok: true,
      service: 'folio-todo',
      rev,
      realtimeMode,
      encryptionEnabled: settings.encryptionEnabled,
      archiveBackend: engine.archive.backendName,
      passphraseRequired: requirePassphrase,
      cfAccessConfigured: cfEmails.size > 0,
      serverTime: new Date().toISOString(),
    });
  });

  app.get('/api/v1/auth/status', async (c) => {
    let principal: AuthPrincipal | null = null;
    try {
      principal = await resolvePrincipal(c, { allowAnonymous: true });
    } catch {
      principal = null;
    }
    return c.json({
      ok: true,
      authenticated: Boolean(principal),
      principalKind: principal?.kind ?? null,
      tokenKind: principal?.tokenKind ?? null,
      ownerAccess: principal ? isOwnerPrincipal(principal) : false,
      displayName: principal?.displayName ?? null,
      realtimeMode,
      passphraseRequired: requirePassphrase,
      cfAccessConfigured: cfEmails.size > 0,
      localBypassActive: localBypassEnabled && isLoopbackRequest(c),
    });
  });

  app.post('/api/v1/auth/login', async (c) => {
    if (!requirePassphrase) {
      if (localBypassEnabled && isLoopbackRequest(c)) {
        return c.json({ ok: true, authenticated: true, message: 'Local owner mode active.' });
      }
      throw new FolioError({
        message: '口令登录已关闭，请通过 Cloudflare Access 验证',
        type: 'unauthorized',
        httpStatus: 401,
        exitCode: 4,
      });
    }

    const clientKey = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'local';
    const nowMs = Date.now();
    const recent = (loginFailures.get(clientKey) ?? []).filter((ts) => nowMs - ts < LOGIN_WINDOW_MS);
    if (recent.length >= LOGIN_MAX_FAILURES) {
      throw new FolioError({
        message: '登录失败次数过多，请几分钟后再试',
        type: 'rate_limit_exceeded',
        httpStatus: 429,
        exitCode: 6,
      });
    }

    const body = (await c.req.json().catch(() => ({}))) as { passphrase?: string };
    const pass = typeof body.passphrase === 'string' ? body.passphrase : '';
    const valid = await verifyOwnerPassphrase(pass, deps.ownerPassphrase!);
    if (!valid) {
      recent.push(nowMs);
      loginFailures.set(clientKey, recent);
      throw new FolioError({ message: '访问口令不正确', type: 'invalid_credentials', httpStatus: 401, exitCode: 4 });
    }
    loginFailures.delete(clientKey);

    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signSessionCookie(sessionSecret, {
      sub: 'owner',
      actorId: OWNER_PRINCIPAL.actorId,
      iat: nowSec,
      exp: nowSec + 14 * 86400,
    });
    const secureFlag = isHttpsRequest(c) ? '; Secure' : '';
    c.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${14 * 86400}${secureFlag}`
    );
    return c.json({ ok: true, authenticated: true });
  });

  app.post('/api/v1/auth/logout', async (c) => {
    const secureFlag = isHttpsRequest(c) ? '; Secure' : '';
    c.header('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`);
    return c.json({ ok: true });
  });

  // ==================== REALTIME SSE, WEBSOCKET & SYNC DELTA ====================

  app.get('/api/v1/ws', async (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return c.json({ ok: false, error: { code: 2, type: 'upgrade_required', message: 'WebSocket upgrade required.' } }, 426);
    }
    if (!deps.onWebSocketUpgrade) {
      return c.json({ ok: false, error: { code: 2, type: 'ws_unavailable', message: 'WebSocket hub unavailable on this runtime; use SSE or polling.' } }, 501);
    }
    // Strict CSWSH defense: cookie-authenticated browsers MUST send an exact same-origin Origin header
    if (!c.req.header('authorization')) {
      if (!isSameOriginCheck(c, { requireOrigin: true, allowDevLoopback: localBypassEnabled })) {
        return c.json({ ok: false, error: { code: 4, type: 'origin_denied', message: 'Cross-origin WebSocket rejected.' } }, 403);
      }
    }
    const principal = await resolvePrincipal(c);
    assertRealtimeOwner(principal!, 'realtime:ws');
    return deps.onWebSocketUpgrade(c.req.raw, principal!);
  });

  app.get('/api/v1/events', async (c) => {
    const principal = await resolvePrincipal(c);
    assertRealtimeOwner(principal!, 'realtime:events');
    if (!deps.realtime?.subscribe) {
      return c.json({ ok: true, mode: realtimeMode, rev: await engine.getCurrentRev() });
    }

    const encoder = new TextEncoder();
    const initialRev = await engine.getCurrentRev();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`event: ready\ndata: ${JSON.stringify({ rev: initialRev, ts: new Date().toISOString() })}\n\n`)
        );
        unsubscribe = deps.realtime!.subscribe!((payload) => {
          try {
            controller.enqueue(encoder.encode(`event: sync\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch {
            // stream closed
          }
        });
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: keepalive ${Date.now()}\n\n`));
          } catch {
            if (heartbeat) clearInterval(heartbeat);
          }
        }, 25_000);
      },
      cancel() {
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  });

  app.get('/api/v1/sync', async (c) => {
    const principal = await resolvePrincipal(c);
    const since = Number(c.req.query('since') || '0');
    const delta = await engine.getSyncDelta(principal!, Number.isFinite(since) ? since : 0);
    return c.json({ ok: true, ...delta });
  });

  // ==================== SNAPSHOT, SEARCH & RESURFACE ====================

  app.get('/api/v1/snapshot', async (c) => {
    const principal = await resolvePrincipal(c);
    const validator = c.req.header('If-None-Match');
    const { etag, snapshot } = await engine.getWorkspaceSnapshot(
      principal!, validator ? tag => matchesEtag(validator, tag) : undefined);
    c.header('Cache-Control', 'private, no-cache');
    c.header('ETag', etag);
    return snapshot ? c.json({ ok: true, ...snapshot }) : c.body(null, 304);
  });

  app.get('/api/v1/agenda', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, ...await engine.queryAgenda(principal!, windowDays.parse(c.req.query('days'))) });
  });

  app.get('/api/v1/billing/summary', async c => {
    const principal = await resolvePrincipal(c);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, ...await engine.getBillingSummary(principal!, windowDays.parse(c.req.query('days'))) });
  });

  app.get('/api/v1/search', async (c) => {
    const principal = await resolvePrincipal(c);
    const q = c.req.query('q') || '';
    const entityType = (c.req.query('type') || 'all') as 'all' | 'item' | 'capture';
    const res = await engine.recallSearch(principal!, q, { entityType, limit: 40, ...itemFilters.parse(c.req.query()) });
    return c.json({ ok: true, query: q, ...res });
  });

  // ==================== CAPTURES (IMMUTABLE ZERO-LOSS VAULT) ====================

  app.get('/api/v1/captures', async (c) => {
    const principal = await resolvePrincipal(c);
    const triageState = c.req.query('triageState') as TriageState | undefined;
    const limit = Number(c.req.query('limit') || '60');
    const captures = await engine.listCaptures(principal!, { triageState, limit });
    return c.json({ ok: true, count: captures.length, captures });
  });

  app.post('/api/v1/captures', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const headerIdem = c.req.header('idempotency-key');
    const res = await engine.appendCapture(principal!, {
      ...body,
      idempotencyKey: (body.idempotencyKey as string | undefined) ?? headerIdem ?? undefined,
    });

    // Blind `cap` tokens receive receipt metadata only (never reading back capture text)
    const captureOut =
      principal!.tokenKind === 'cap'
        ? {
            id: res.capture.id,
            receiptNo: res.capture.receiptNo,
            contentHash: res.capture.contentHash,
            triageState: res.capture.triageState,
            capturedAt: res.capture.capturedAt,
          }
        : res.capture;

    return c.json(
      {
        ok: true,
        deduplicated: res.deduplicated,
        receiptLabel: `已存入收件箱 #${String(res.capture.receiptNo).padStart(3, '0')}`,
        capture: captureOut,
      },
      res.deduplicated ? 200 : 201
    );
  });

  app.post('/api/v1/captures/:id/triage', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.triageCapture(principal!, { ...body, captureId: c.req.param('id') });
    return c.json({ ok: true, ...res }, 201);
  });

  // ==================== ITEMS & STEPS ====================

  async function deviceOwner(c: Context) {
    const principal = await resolvePrincipal(c);
    if (!principal || !isOwnerPrincipal(principal)) {
      throw new FolioError({ type: 'human_only_action', message: 'Owner access required.', httpStatus: 403, exitCode: 4 });
    }
    return principal;
  }

  app.get('/api/v1/reminders/upcoming', async c => {
    const principal = await deviceOwner(c);
    const items = await engine.upcomingReminders(principal, Number(c.req.query('limit') ?? 64));
    return c.json({ ok: true, count: items.length, items });
  });

  app.post('/api/v1/reminders/acks', async c => {
    const principal = await deviceOwner(c);
    const { deviceId, scheduled } = z.object({
      deviceId: z.string().trim().min(1).max(128),
      scheduled: z.array(z.object({ itemId: z.string().min(1).max(64), remindAt: ReminderTimeSchema })).max(64),
    }).parse(await c.req.json());
    const count = await engine.replaceReminderAcks(principal, deviceId, scheduled);
    return c.json({ ok: true, count });
  });

  app.post('/api/v1/reminders/:itemId/snooze', async c => {
    const principal = await deviceOwner(c);
    const input = z.union([
      z.object({ preset: z.enum(SNOOZE_PRESETS) }).strict(),
      z.object({ remindAt: ReminderTimeSchema }).strict(),
    ]).parse(await c.req.json());
    const ifMatch = c.req.header('if-match') ?? undefined;
    const { item } = await snooze(engine, principal, c.req.param('itemId'), input, ifMatch);
    return c.json({ ok: true, item });
  });

  app.post('/api/v1/items/carryover', async c => {
    const principal = await deviceOwner(c);
    const { action, itemIds } = z.object({
      action: z.enum(['keep_today', 'defer_soon', 'defer_someday', 'tomorrow']),
      itemIds: z.array(z.string().min(1).max(64)).optional(),
    }).parse(await c.req.json());
    const items = await engine.carryover(principal, action, itemIds);
    return c.json({ ok: true, count: items.length, items });
  });

  app.get('/api/v1/push/status', async c => {
    await deviceOwner(c);
    const { dayStartTime, eveningTime, morningBriefingEnabled, eveningBriefingEnabled, briefingChannel } = await engine.getSettings();
    const recentBriefings = await engine.db.all(
      `SELECT id,workspace_date AS workspaceDate,kind,channel,state,external_message_id AS externalMessageId,
        lease_until AS leaseUntil,attempts,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt
       FROM briefing_deliveries ORDER BY updated_at DESC,id DESC LIMIT 10`);
    const recentDeliveries = await engine.db.all(
      `SELECT channel,state,attempts,remind_at AS remindAt,updated_at AS updatedAt,last_error AS lastError
       FROM reminder_deliveries ORDER BY updated_at DESC LIMIT 20`);
    return c.json({
      rhythm: { dayStartTime, eveningTime, morningBriefingEnabled, eveningBriefingEnabled, briefingChannel },
      recentBriefings,
      ok: true, telegramConfigured: Boolean(deps.telegram?.TELEGRAM_BOT_TOKEN),
      telegramChatBound: Boolean(deps.telegram?.TELEGRAM_CHAT_ID),
      webhookConfigured: Boolean(deps.telegram?.TELEGRAM_WEBHOOK_SECRET), recentDeliveries,
    });
  });

  app.post('/api/v1/push/briefing/test', async c => {
    await deviceOwner(c);
    const { kind } = z.object({ kind: z.enum(['morning', 'evening']) }).strict().parse(await c.req.json());
    if (!telegram.configured) return c.json({ ok: false, error: { type: 'telegram_unconfigured' } }, 503);
    const { timezone } = await engine.getSettings();
    const sample = await briefingMessage(engine, kind, timezone, Date.now(), true, telegram.publicUrl);
    if (!sample) throw new Error('Expected a test briefing');
    try {
      await telegram.send(sample.text, sample.markup);
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false, error: { type: 'telegram_unavailable' } }, 502);
    }
  });

  app.post('/api/v1/push/test', async c => {
    await deviceOwner(c);
    if (!telegram.configured) return c.json({ ok: false, error: { type: 'telegram_unconfigured' } }, 503);
    try {
      await telegram.send('Folio 提醒通道已连通');
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false, error: { type: 'telegram_unavailable' } }, 502);
    }
  });

  app.post('/api/v1/telegram/webhook', async c => {
    const status = await telegram.webhook(engine, c.req.raw);
    return c.json({ ok: status === 200 }, status);
  });

  app.get('/api/v1/items', async (c) => {
    const principal = await resolvePrincipal(c);
    const items = await engine.queryItems(principal!, {
      ...itemFilters.parse(c.req.query()),
      kind: (c.req.query('kind') || undefined) as ItemKind | undefined,
      status: (c.req.query('status') || undefined) as ItemStatus | 'active_all' | undefined,
      horizon: (c.req.query('horizon') || undefined) as Horizon | undefined,
      listSlug: c.req.query('list') || undefined,
      tag: c.req.query('tag') || undefined,
      visibility: (c.req.query('visibility') || undefined) as Visibility | undefined,
      query: c.req.query('q') || undefined,
      includeChildren: c.req.query('includeChildren') !== 'false',
      limit: Number(c.req.query('limit') || '100'),
    });
    return c.json({ ok: true, count: items.length, items });
  });

  app.post('/api/v1/items', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const headerIdem = c.req.header('idempotency-key');
    const item = await engine.createItem(principal!, {
      ...body,
      idempotencyKey: (body.idempotencyKey as string | undefined) ?? headerIdem ?? undefined,
    });
    c.header('ETag', item.etag);
    return c.json({ ok: true, item }, 201);
  });

  app.get('/api/v1/items/:id', async (c) => {
    const principal = await resolvePrincipal(c);
    const item = await engine.getItemDetail(principal!, c.req.param('id'));
    c.header('ETag', item.etag);
    return c.json({ ok: true, item });
  });

  app.patch('/api/v1/items/:id', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const ifMatch = c.req.header('if-match') ?? (body.ifMatchEtag as string | undefined);
    const res = await engine.updateItem(principal!, c.req.param('id'), {
      ...body,
      ifMatchEtag: ifMatch,
    });
    if (res.mode === 'proposed') {
      return c.json({ ok: true, ...res }, 202);
    }
    c.header('ETag', res.item.etag);
    const { cancelledTelegramMessageIds, ...applied } = res;
    return c.json({ ok: true, ...applied, ...(isOwnerPrincipal(principal!) ? { cancelledTelegramMessageIds } : {}) });
  });

  app.post('/api/v1/items/:id/renew', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, ...await engine.renewItem(principal!, c.req.param('id'), await c.req.json()) });
  });

  app.post('/api/v1/items/:id/annotate', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.annotateItem(principal!, { ...body, itemId: c.req.param('id') });
    return c.json({ ok: true, ...res });
  });

  app.post('/api/v1/items/:id/steps', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = await c.req.json();
    const item = await engine.addStep(principal!, c.req.param('id'), body);
    return c.json({ ok: true, item }, 201);
  });

  app.patch('/api/v1/items/:id/steps/:stepId', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const ifMatch = c.req.header('if-match') ?? (body.ifMatchEtag as string | undefined);
    const item = await engine.toggleStep(principal!, c.req.param('id'), c.req.param('stepId'), {
      ...body,
      ifMatchEtag: ifMatch,
    });
    return c.json({ ok: true, item });
  });

  // ==================== LISTS, PROPOSALS & AGENT RUNS ====================

  app.get('/api/v1/list-groups', async c => {
    const principal = await resolvePrincipal(c);
    assertScope(principal!, 'lists:manage');
    return c.json({ ok: true, groups: await engine.listGroups(principal!) });
  });

  app.post('/api/v1/list-groups', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, group: await engine.createListGroup(principal!, await c.req.json()) }, 201);
  });

  app.patch('/api/v1/list-groups/:id', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, group: await engine.updateListGroup(principal!, c.req.param('id'), await c.req.json()) });
  });

  app.delete('/api/v1/list-groups/:id', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, ...await engine.deleteListGroup(principal!, c.req.param('id'), c.req.query('dissolve') === 'true') });
  });

  app.post('/api/v1/lists/reorder', async c => {
    const principal = await resolvePrincipal(c);
    return c.json({ ok: true, ...await engine.reorderLists(principal!, await c.req.json()) });
  });

  app.get('/api/v1/lists', async (c) => {
    const principal = await resolvePrincipal(c);
    const includeArchived = c.req.query('includeArchived') === '1' || c.req.query('includeArchived') === 'true';
    const lists = await engine.listLists(principal!, { includeArchived });
    return c.json({ ok: true, lists });
  });

  app.post('/api/v1/lists', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = await c.req.json();
    const res = await engine.createList(principal!, body);
    return c.json({ ok: true, list: res.list, runId: res.runId }, 201);
  });

  app.patch('/api/v1/lists/:slug', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = await c.req.json();
    const res = await engine.updateList(principal!, c.req.param('slug'), body);
    return c.json({ ok: true, list: res.list, runId: res.runId });
  });

  app.post('/api/v1/lists/:slug/merge', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.mergeList(principal!, { ...body, sourceSlug: c.req.param('slug') });
    return c.json({ ok: true, ...res });
  });

  app.get('/api/v1/proposals', async (c) => {
    const principal = await resolvePrincipal(c);
    const status = c.req.query('status') as 'pending' | 'approved' | 'rejected' | 'conflicted' | undefined;
    const proposals = await engine.listProposals(principal!, status);
    return c.json({ ok: true, proposals });
  });

  app.post('/api/v1/proposals', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = await c.req.json();
    const proposal = await engine.createProposal(principal!, body);
    return c.json({ ok: true, proposal }, 201);
  });

  app.post('/api/v1/proposals/:id/approve', async (c) => {
    const principal = await resolvePrincipal(c);
    const res = await engine.approveProposal(principal!, c.req.param('id'));
    return c.json({ ok: true, ...res });
  });

  app.post('/api/v1/proposals/:id/reject', async (c) => {
    const principal = await resolvePrincipal(c);
    const proposal = await engine.rejectProposal(principal!, c.req.param('id'));
    return c.json({ ok: true, proposal });
  });

  app.get('/api/v1/runs', async (c) => {
    const principal = await resolvePrincipal(c);
    const runs = await engine.listAgentRuns(principal!, Number(c.req.query('limit') || '30'));
    return c.json({ ok: true, runs });
  });

  app.post('/api/v1/runs/:runId/rollback', async (c) => {
    const principal = await resolvePrincipal(c);
    const res = await engine.rollbackRun(principal!, c.req.param('runId'));
    return c.json({ ok: true, ...res });
  });

  // ==================== TOKENS, SETTINGS & ENCRYPTED BACKUPS (HUMAN-ONLY) ====================

  app.get('/api/v1/tokens', async (c) => {
    const principal = await resolvePrincipal(c);
    assertHumanOnly(principal!, 'tokens:admin');
    const tokens = await listCapabilityTokens(engine.db);
    return c.json({ ok: true, tokens });
  });

  app.post('/api/v1/tokens', async (c) => {
    const principal = await resolvePrincipal(c);
    assertHumanOnly(principal!, 'tokens:admin');
    const body = (await c.req.json()) as { scopes?: string[]; kind?: string; writeMode?: string; [k: string]: unknown };
    // Prevent privilege escalation: a narrow PAT with `tokens:admin` can NEVER mint scopes or writeModes broader than itself
    if (!isOwnerPrincipal(principal!)) {
      const requested = Array.isArray(body.scopes) ? body.scopes : [];
      const escalated = requested.filter((s) => !principal!.scopes.has(s as never));
      const escalatedMode = body.writeMode === 'direct_full' ||
        (principal!.writeMode === 'propose_only' && body.writeMode !== 'propose_only' && body.writeMode !== 'read_only');
      if (body.kind === 'pat' || escalated.length > 0 || escalatedMode) {
        throw new FolioError({
          message: 'Cannot mint a token with broader privileges than the issuing principal.',
          type: 'privilege_escalation_blocked',
          httpStatus: 403,
          exitCode: 4,
        });
      }
    }
    const created = await createCapabilityToken(engine.db, tokenPepper, body);
    return c.json({ ok: true, ...created }, 201);
  });

  app.patch('/api/v1/tokens/:id', async (c) => {
    const principal = await resolvePrincipal(c);
    assertHumanOnly(principal!, 'tokens:admin');
    const tokenId = c.req.param('id');
    const body = await c.req.json();
    const record = await engine.updateToken(principal!, tokenId, body);
    return c.json({ ok: true, record });
  });

  app.delete('/api/v1/tokens/:id', async (c) => {
    const principal = await resolvePrincipal(c);
    assertHumanOnly(principal!, 'tokens:admin');
    const revoked = await revokeCapabilityToken(engine.db, c.req.param('id'));
    return c.json({ ok: true, revoked });
  });

  app.get('/api/v1/settings', async (c) => {
    const principal = await resolvePrincipal(c);
    assertAnyReadScope(principal!, ['tasks:read', 'inbox:read', 'vault:read', 'capture:read']);
    const settings = await engine.getSettings();
    return c.json({ ok: true, settings });
  });

  app.patch('/api/v1/settings', async (c) => {
    const principal = await resolvePrincipal(c);
    const body = await c.req.json();
    const settings = await engine.updateSettings(principal!, body);
    if (['timezone', ...Object.keys(RHYTHM_KEYS)].some(key => Object.hasOwn(body, key))) await deps.reschedule?.();
    return c.json({ ok: true, settings });
  });

  app.post('/api/v1/backups/export', async (c) => {
    const principal = await resolvePrincipal(c);
    const res = await engine.exportEncryptedBackup(principal!);
    return c.json({
      ok: true,
      archiveKey: res.archiveKey,
      sha256: res.sha256,
      counts: res.counts,
      createdAt: res.envelope.createdAt,
      archiveBackend: engine.archive.backendName,
    });
  });

  app.get('/api/v1/backups', async (c) => {
    const principal = await resolvePrincipal(c);
    assertHumanOnly(principal!, 'export:all');
    const objects = await engine.archive.listPrefix('backups/', 50);
    return c.json({ ok: true, backend: engine.archive.backendName, objects });
  });

  // ==================== PRIVATE R2 SELF-UPDATE CHANNEL (OWNER-ONLY) ====================

  const UPDATE_PLATFORMS = new Set(['ios', 'windows']);
  const UPDATE_PKG_PATTERN = /^folio-(ios|windows)-v[0-9]+(?:\.[0-9]+)*-b[1-9][0-9]*\.(ipa|exe|msi|zip)$/;

  app.get('/api/v1/updates/:platform/latest.json', async (c) => {
    const principal = await resolvePrincipal(c);
    if (!isOwnerPrincipal(principal!)) {
      throw new FolioError({
        message: 'Self-update channel requires an owner session or full owner device PAT.',
        type: 'human_only_action',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    const platform = c.req.param('platform');
    if (!UPDATE_PLATFORMS.has(platform)) {
      throw new FolioError({ message: 'Unsupported update platform.', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    if (!deps.releasesStore) {
      throw new FolioError({ message: 'No release update source configured.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    return releaseResponse(c, deps.releasesStore, `${platform}/latest.json`);
  });

  app.get('/api/v1/updates/:platform/packages/:filename', async (c) => {
    const principal = await resolvePrincipal(c);
    if (!isOwnerPrincipal(principal!)) {
      throw new FolioError({
        message: 'Self-update package download requires an owner session or full owner device PAT.',
        type: 'human_only_action',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    const platform = c.req.param('platform');
    const filename = c.req.param('filename');
    const match = UPDATE_PKG_PATTERN.exec(filename);
    if (!UPDATE_PLATFORMS.has(platform) || !match || match[1] !== platform) {
      throw new FolioError({ message: 'Invalid update package path.', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    if (platform === 'ios' && match[2] !== 'ipa') {
      throw new FolioError({ message: 'iOS updates must be .ipa packages.', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    if (platform === 'windows' && match[2] === 'ipa') {
      throw new FolioError({ message: 'Windows updates cannot be .ipa packages.', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    if (!deps.releasesStore) {
      throw new FolioError({ message: 'No release update source configured.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    return releaseResponse(c, deps.releasesStore, `${platform}/packages/${filename}`, filename);
  });

  // ==================== BINARY R2 ATTACHMENTS (IMAGES, AUDIO NOTES, FILES) ====================

  const SAFE_INLINE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif',
    'image/avif',
    'audio/mpeg',
    'audio/mp3',
    'audio/mp4',
    'audio/webm',
    'audio/ogg',
    'audio/wav',
    'audio/x-wav',
    'audio/aac',
    'audio/flac',
    'audio/opus',
  ]);

  app.get('/api/v1/attachments', async (c) => {
    const principal = await resolvePrincipal(c);
    const attachments = await engine.listAttachments(principal!, {
      itemId: c.req.query('itemId') || undefined,
      captureId: c.req.query('captureId') || undefined,
      limit: Number(c.req.query('limit') || '100'),
    });
    return c.json({ ok: true, attachments });
  });

  app.post('/api/v1/attachments', async (c) => {
    const principal = await resolvePrincipal(c);
    // Pre-authz & pre-buffer Content-Length guard (prevents OOM DoS by read-only or unauthorized callers)
    if (!isOwnerPrincipal(principal!)) {
      if (principal!.writeMode === 'read_only') {
        throw new FolioError({ message: 'Read-only tokens cannot upload attachments.', type: 'read_only_token', httpStatus: 403, exitCode: 4 });
      }
      if (!principal!.scopes.has('capture:append') && !principal!.scopes.has('tasks:annotate')) {
        assertScope(principal!, 'capture:append');
      }
    }
    const contentLenHeader = c.req.header('content-length');
    if (contentLenHeader) {
      const declared = Number(contentLenHeader);
      if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES + 1_048_576) {
        throw new FolioError({
          message: `单个附件不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB。`,
          type: 'validation_error',
          httpStatus: 413,
          exitCode: 2,
        });
      }
    }
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      throw new FolioError({ message: '请使用 multipart/form-data 上传附件。', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    const fileField = form.get('file');
    if (!fileField || typeof fileField === 'string') {
      throw new FolioError({ message: 'Missing multipart `file` field.', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    const blobLike = fileField as unknown as {
      arrayBuffer(): Promise<ArrayBuffer>;
      size?: number;
      name?: string;
      type?: string;
    };
    if (typeof blobLike.size === 'number' && blobLike.size > MAX_ATTACHMENT_BYTES) {
      throw new FolioError({
        message: `单个附件不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB。`,
        type: 'validation_error',
        httpStatus: 413,
        exitCode: 2,
      });
    }
    const bytes = new Uint8Array(await blobLike.arrayBuffer());
    const itemId = typeof form.get('itemId') === 'string' ? String(form.get('itemId')).trim() || null : null;
    const captureId = typeof form.get('captureId') === 'string' ? String(form.get('captureId')).trim() || null : null;
    const visibilityRaw = typeof form.get('visibility') === 'string' ? String(form.get('visibility')).trim() : 'standard';
    const visibility: Visibility = visibilityRaw === 'private' ? 'private' : 'standard';
    const durationRaw = typeof form.get('durationMs') === 'string' ? Number(form.get('durationMs')) : null;
    const transcript = typeof form.get('transcript') === 'string' ? String(form.get('transcript')) : null;
    const customName = typeof form.get('filename') === 'string' ? String(form.get('filename')).trim() : '';

    const record = await engine.createAttachment(principal!, {
      bytes,
      filename: customName || blobLike.name || 'attachment',
      mimeType: blobLike.type || 'application/octet-stream',
      itemId,
      captureId,
      visibility,
      durationMs: durationRaw !== null && Number.isFinite(durationRaw) ? durationRaw : null,
      transcript,
    });
    return c.json({ ok: true, attachment: record }, 201);
  });

  app.get('/api/v1/attachments/:id/blob', async (c) => {
    const principal = await resolvePrincipal(c);
    const { record, read } = await engine.openAttachmentBlob(principal!, c.req.param('id'));
    const headers = new Headers();
    const baseMime = record.mimeType.split(';')[0]!.trim().toLowerCase();
    const isSafeInline = SAFE_INLINE_MIMES.has(baseMime);
    headers.set('Content-Type', isSafeInline ? baseMime : 'application/octet-stream');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
    const asciiFallback = record.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'attachment';
    const encodedName = encodeURIComponent(record.filename).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    headers.set(
      'Content-Disposition',
      `${isSafeInline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
    );
    if (record.encrypted) {
      headers.set('Cache-Control', 'private, no-store');
      headers.set('Pragma', 'no-cache');
      headers.set('Content-Length', String(record.sizeBytes));
      return new Response(await read() as ConstructorParameters<typeof Response>[0], { status: 200, headers });
    }
    headers.set('Cache-Control', 'private, max-age=86400, immutable');
    return download(c, headers, record.sizeBytes, `"${record.sha256}"`, read);
  });

  app.delete('/api/v1/attachments/:id', async (c) => {
    const principal = await resolvePrincipal(c);
    const res = await engine.deleteAttachment(principal!, c.req.param('id'));
    return c.json({ ok: true, ...res });
  });

  // ==================== STATELESS STREAMABLE HTTP MCP (`/mcp`) ====================

  app.all('/mcp', async (c) => {
    // Reject browser Origin headers (including `Origin: null`) to eliminate DNS rebinding & CSRF
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      return c.json(
        { ok: false, error: { code: 4, type: 'origin_denied', message: 'Browser Origin header is rejected on /mcp.' } },
        403
      );
    }
    if (c.req.method === 'GET') {
      c.header('Allow', 'POST, DELETE');
      return c.json(
        { ok: false, error: { code: 2, type: 'method_not_allowed', message: 'Stateless MCP endpoint accepts POST JSON-RPC.' } },
        405
      );
    }
    const principal = await resolvePrincipal(c, { surface: 'mcp' });
    return handleStatelessMcpHttpRequest(engine, principal!, c.req.raw);
  });

  return app;
}
