/**
 * Cloudflare Workers Entrypoint (D1 + R2 + Hibernation WebSocket Durable Object + Static Assets + Cron Backup).
 * Shares 100% of business logic with `entry-node.ts` via Hono + `@folio/core`.
 */

import {
  CloudflareD1Adapter,
  CloudflareR2BindingAdapter,
  FolioEngine,
  hmacSha256Hex,
  OWNER_PRINCIPAL,
  runMigrations,
  type CloudflareD1Database,
  type CloudflareR2Bucket,
} from '@folio/core';
import { createFolioApp } from './app.js';
import { TelegramBot, type TelegramEnv } from './telegram.js';
import { deliverDue, nextWakeup } from './reminder-scheduler.js';
import type { RealtimeHub, RealtimeSyncPayload } from './realtime.js';

interface DurableObjectStubLike {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CloudflareWorkerEnv extends TelegramEnv {
  DB: CloudflareD1Database;
  ARCHIVE?: CloudflareR2Bucket;
  RELEASES?: CloudflareR2Bucket;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  SYNC_HUB?: DurableObjectNamespaceLike;
  FOLIO_TOKEN_PEPPER: string;
  FOLIO_ENCRYPTION_KEY?: string;
  FOLIO_SESSION_SECRET?: string;
  FOLIO_OWNER_PASSPHRASE?: string;
  FOLIO_CF_ACCESS_EMAILS?: string;
  FOLIO_CF_ACCESS_TEAM_DOMAIN?: string;
  FOLIO_CF_ACCESS_AUD?: string;
}

let migrated = false;
let migrationPromise: Promise<void> | null = null;

async function ensureMigrated(db: CloudflareD1Adapter): Promise<void> {
  if (migrated) return;
  if (!migrationPromise) {
    migrationPromise = runMigrations(db)
      .then(() => {
        migrated = true;
      })
      .catch((err) => {
        migrationPromise = null;
        throw err;
      });
  }
  await migrationPromise;
}

const RESERVED_WS_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

/**
 * Hibernatable WebSocket Durable Object for <300ms Cloud-Agent -> Phone live sync wakeup
 * with $0 idle GB-s duration billing.
 */
export class WorkspaceSyncDO {
  private scheduling = Promise.resolve();

  constructor(private readonly ctx: {
    acceptWebSocket(ws: WebSocket): void;
    getWebSockets(): WebSocket[];
    setWebSocketAutoResponse?(pair: unknown): void;
    storage: {
      setAlarm(ms: number): Promise<void>;
      deleteAlarm(): Promise<void>;
    };
  }, private readonly env: CloudflareWorkerEnv) {
    const PairClass = (
      globalThis as unknown as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }
    ).WebSocketRequestResponsePair;
    if (PairClass && typeof this.ctx.setWebSocketAutoResponse === 'function') {
      this.ctx.setWebSocketAutoResponse(new PairClass('ping', 'pong'));
    }
  }

  private reschedule() {
    // Serialize the D1 read and alarm write so an older query cannot overwrite a newer deadline.
    const task = this.scheduling.then(async () => {
      const db = new CloudflareD1Adapter(this.env.DB);
      await ensureMigrated(db);
      const next = new TelegramBot(this.env).configured ? await nextWakeup(db) : null;
      if (next === null) return this.ctx.storage.deleteAlarm();
      const now = Date.now();
      await this.ctx.storage.setAlarm(next <= now + 10_000 ? now + 1000 : next);
    });
    this.scheduling = task.catch(() => { /* The caller still receives the original failure. */ });
    return task;
  }

  async alarm() {
    const db = new CloudflareD1Adapter(this.env.DB);
    await ensureMigrated(db);
    try {
      await deliverDue(new FolioEngine({ db }), new TelegramBot(this.env));
    } finally {
      await this.reschedule();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/reschedule' && request.method === 'POST') {
      await this.reschedule();
      return new Response('ok');
    }
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const PairCtor = (globalThis as unknown as { WebSocketPair: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair;
      const pair = new PairCtor();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    if (url.pathname === '/publish' && request.method === 'POST') {
      const payload = await request.text();
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(payload);
        } catch {
          // ignore closed socket
        }
      }
      return new Response('ok');
    }
    return new Response('not_found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore closed socket
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      const safeCode = code >= 1000 && code <= 4999 && !RESERVED_WS_CLOSE_CODES.has(code) ? code : 1000;
      ws.close(safeCode, reason || 'normal');
    } catch {
      // socket already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'socket_error');
    } catch {
      // ignore
    }
  }
}

async function requestReschedule(env: CloudflareWorkerEnv) {
  if (!env.SYNC_HUB) return;
  const stub = env.SYNC_HUB.get(env.SYNC_HUB.idFromName('default'));
  const response = await stub.fetch('https://sync.internal/reschedule', { method: 'POST' });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Unable to reschedule reminders');
}

async function buildWorkerRuntime(env: CloudflareWorkerEnv, ctx?: ExecutionContextLike) {
  const db = new CloudflareD1Adapter(env.DB);
  const archive = env.ARCHIVE ? new CloudflareR2BindingAdapter(env.ARCHIVE, 'folio/') : undefined;

  const realtime: RealtimeHub | undefined = env.SYNC_HUB
    ? {
        async publish(payload: RealtimeSyncPayload) {
          const id = env.SYNC_HUB!.idFromName('default');
          const stub = env.SYNC_HUB!.get(id);
          try {
            const res = await stub.fetch('https://sync.internal/publish', {
              method: 'POST',
              body: JSON.stringify(payload),
            });
            await res.body?.cancel().catch(() => {});
          } catch {
            // non-fatal wakeup hint
          }
        },
      }
    : undefined;

  const engine = new FolioEngine({
    db,
    archive,
    encryptionKey: env.FOLIO_ENCRYPTION_KEY ?? null,
    nodeId: 'cfw0',
    onSyncEvent: (ev) => {
      const p = realtime?.publish({ type: 'sync', ...ev, ts: new Date().toISOString() });
      if (p && ctx?.waitUntil) {
        ctx.waitUntil(Promise.resolve(p));
      }
    },
  });

  // Always maintain domain separation between token pepper and session cookie HMAC key
  const sessionSecret =
    env.FOLIO_SESSION_SECRET && env.FOLIO_SESSION_SECRET.trim().length >= 16
      ? env.FOLIO_SESSION_SECRET.trim()
      : await hmacSha256Hex(env.FOLIO_TOKEN_PEPPER, 'folio-derived-session-secret-v1');

  const app = createFolioApp({
    engine,
    telegram: env,
    reschedule: () => requestReschedule(env),
    waitUntil: ctx ? promise => ctx.waitUntil(promise) : undefined,
    tokenPepper: env.FOLIO_TOKEN_PEPPER,
    sessionSecret,
    ownerPassphrase: env.FOLIO_OWNER_PASSPHRASE ?? null,
    cfAccessAllowedEmails: (env.FOLIO_CF_ACCESS_EMAILS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    cfAccessTeamDomain: env.FOLIO_CF_ACCESS_TEAM_DOMAIN ?? null,
    cfAccessAud: env.FOLIO_CF_ACCESS_AUD ?? null,
    allowLocalOwnerBypass: false,
    realtime,
    realtimeMode: env.SYNC_HUB ? 'ws' : 'poll',
    onWebSocketUpgrade: env.SYNC_HUB
      ? async (req: Request) => {
          const id = env.SYNC_HUB!.idFromName('default');
          return env.SYNC_HUB!.get(id).fetch(req);
        }
      : undefined,
    releasesStore: env.RELEASES
      ? {
          async get(key: string) {
            const obj = await env.RELEASES!.get(key);
            if (!obj) return null;
            const raw = obj as unknown as {
              body?: ReadableStream<Uint8Array>;
              arrayBuffer(): Promise<ArrayBuffer>;
              size?: number;
              httpMetadata?: { contentType?: string };
              httpEtag?: string;
            };
            const body = raw.body ?? (await raw.arrayBuffer());
            return {
              body,
              size: typeof raw.size === 'number' ? raw.size : undefined,
              contentType: raw.httpMetadata?.contentType,
              etag: raw.httpEtag,
            };
          },
        }
      : undefined,
  });

  return { db, engine, app };
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  if (!headers.has('Content-Security-Policy')) {
    headers.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'"
    );
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), geolocation=()');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request: Request, env: CloudflareWorkerEnv, ctx?: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const { db, app } = await buildWorkerRuntime(env, ctx);
    await ensureMigrated(db);

    // ALL /api/* (including /api/v1/ws) and /mcp pass through Hono auth + CSRF/Origin guards first!
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') {
      return app.fetch(request);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      return withSecurityHeaders(assetRes);
    }
    return app.fetch(request);
  },

  /** Daily scheduled AES-256-GCM encrypted backup snapshot to Cloudflare R2 + DO alarm watchdog. */
  async scheduled(_controller: unknown, env: CloudflareWorkerEnv, ctx?: ExecutionContextLike): Promise<void> {
    const { db, engine } = await buildWorkerRuntime(env, ctx);
    await ensureMigrated(db);
    const settled = await Promise.allSettled([
      requestReschedule(env),
      env.FOLIO_ENCRYPTION_KEY && env.ARCHIVE ? engine.exportEncryptedBackup(OWNER_PRINCIPAL) : Promise.resolve(),
    ]);
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  },
};
