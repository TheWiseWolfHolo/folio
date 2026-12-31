import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import {
  FolioEngine,
  randomHex,
  runMigrations,
  S3SigV4ArchiveAdapter,
  type BlobArchiveAdapter,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { createFolioApp } from './app.js';
import { InMemoryRealtimeHub } from './realtime.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

function ensureLocalKeys(dataDir: string): { pepper: string; encryptionKey: string; sessionSecret: string } {
  const keysPath = join(dataDir, '.local-keys.json');
  let stored: Partial<{ pepper: string; encryptionKey: string; sessionSecret: string }> = {};
  if (existsSync(keysPath)) {
    try {
      stored = JSON.parse(readFileSync(keysPath, 'utf8'));
    } catch {
      stored = {};
    }
  }
  const pepper = process.env.FOLIO_TOKEN_PEPPER || stored.pepper || randomHex(32);
  const encryptionKey = process.env.FOLIO_ENCRYPTION_KEY || stored.encryptionKey || randomHex(32);
  const sessionSecret = process.env.FOLIO_SESSION_SECRET || stored.sessionSecret || randomHex(32);

  // Always persist any newly generated key so private AES-256-GCM records & tokens survive restarts
  const needsWrite =
    (!process.env.FOLIO_TOKEN_PEPPER && !stored.pepper) ||
    (!process.env.FOLIO_ENCRYPTION_KEY && !stored.encryptionKey) ||
    (!process.env.FOLIO_SESSION_SECRET && !stored.sessionSecret);

  if (needsWrite) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      keysPath,
      JSON.stringify(
        {
          pepper: stored.pepper || (process.env.FOLIO_TOKEN_PEPPER ? undefined : pepper),
          encryptionKey: stored.encryptionKey || (process.env.FOLIO_ENCRYPTION_KEY ? undefined : encryptionKey),
          sessionSecret: stored.sessionSecret || (process.env.FOLIO_SESSION_SECRET ? undefined : sessionSecret),
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  }
  return { pepper, encryptionKey, sessionSecret };
}

export async function startNodeServer(opts?: { host?: string; port?: number; dataDir?: string; webDistDir?: string }) {
  const host = opts?.host ?? process.env.FOLIO_HOST ?? '127.0.0.1';
  const port = opts?.port ?? Number(process.env.FOLIO_PORT ?? 8787);
  const dataDir = opts?.dataDir ?? process.env.FOLIO_DATA_DIR ?? join(process.cwd(), '.folio-data');
  mkdirSync(dataDir, { recursive: true });

  const keys = ensureLocalKeys(dataDir);
  const db = new NodeSqliteAdapter(join(dataDir, 'folio.db'));
  await runMigrations(db);

  let archive: BlobArchiveAdapter = new LocalFsArchiveAdapter(join(dataDir, 'archive'));
  if (
    process.env.FOLIO_R2_ENDPOINT &&
    process.env.FOLIO_R2_BUCKET &&
    process.env.FOLIO_R2_ACCESS_KEY_ID &&
    process.env.FOLIO_R2_SECRET_ACCESS_KEY
  ) {
    archive = new S3SigV4ArchiveAdapter({
      endpoint: process.env.FOLIO_R2_ENDPOINT,
      bucket: process.env.FOLIO_R2_BUCKET,
      accessKeyId: process.env.FOLIO_R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.FOLIO_R2_SECRET_ACCESS_KEY,
      prefix: process.env.FOLIO_R2_PREFIX || 'folio/',
    });
  }

  const realtime = new InMemoryRealtimeHub();
  const engine = new FolioEngine({
    db,
    archive,
    encryptionKey: keys.encryptionKey,
    onSyncEvent: (ev) => {
      realtime.publish({
        type: 'sync',
        ...ev,
        ts: new Date().toISOString(),
      });
    },
  });

  const cfEmails = (process.env.FOLIO_CF_ACCESS_EMAILS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';

  const app = createFolioApp({
    engine,
    telegram: {
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
      TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET,
      FOLIO_PUBLIC_URL: process.env.FOLIO_PUBLIC_URL,
    },
    tokenPepper: keys.pepper,
    sessionSecret: keys.sessionSecret,
    ownerPassphrase: process.env.FOLIO_OWNER_PASSPHRASE || null,
    cfAccessAllowedEmails: cfEmails,
    cfAccessTeamDomain: process.env.FOLIO_CF_ACCESS_TEAM_DOMAIN || null,
    cfAccessAud: process.env.FOLIO_CF_ACCESS_AUD || null,
    allowLocalOwnerBypass: !process.env.FOLIO_OWNER_PASSPHRASE && cfEmails.length === 0 && isLoopbackBind,
    realtime,
    realtimeMode: 'sse',
  });

  // Serve built Web/PWA static bundle with strict Windows + POSIX path-traversal protection + SPA fallback
  const __dirname = fileURLToPath(new URL('.', import.meta.url));
  const webDist = resolve(opts?.webDistDir ?? process.env.FOLIO_WEB_DIST ?? join(__dirname, '../../web/dist'));

  if (existsSync(webDist)) {
    app.get('*', (c) => {
      const urlPath = new URL(c.req.url).pathname;
      if (urlPath.startsWith('/api/') || urlPath === '/mcp') {
        return c.json({ ok: false, error: { code: 3, type: 'not_found', message: 'Route not found' } }, 404);
      }
      let target = join(webDist, 'index.html');
      if (!urlPath.includes('\0') && !urlPath.includes(':')) {
        const reqRel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
        const candidate = resolve(webDist, normalize(reqRel));
        const rel = relative(webDist, candidate);
        if (
          rel &&
          !isAbsolute(rel) &&
          rel !== '..' &&
          !rel.startsWith(`..${sep}`) &&
          !rel.startsWith('../') &&
          existsSync(candidate) &&
          statSync(candidate).isFile()
        ) {
          target = candidate;
        }
      }
      const body = readFileSync(target);
      const mime = MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
      const cache = target.includes(`${sep}assets${sep}`) || target.includes('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
      return new Response(body, {
        headers: {
          'Content-Type': mime,
          'Cache-Control': cache,
        },
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: host, port });
  console.log(`[folio] Listening on http://${host}:${port} (archive=${archive.backendName}, data=${dataDir})`);
  if (!isLoopbackBind && !process.env.FOLIO_OWNER_PASSPHRASE && cfEmails.length === 0) {
    console.warn('[folio] WARNING: Non-loopback bind without FOLIO_OWNER_PASSPHRASE or Cloudflare Access; requests will fail closed (401).');
  }

  return { server, engine, db, realtime, keys };
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  startNodeServer().catch((err) => {
    console.error('[folio] Fatal startup error:', err);
    process.exit(1);
  });
}
