#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  authenticateBearerToken,
  FolioEngine,
  runMigrations,
  S3SigV4ArchiveAdapter,
  type AuthPrincipal,
  type BlobArchiveAdapter,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { createFolioMcpServer } from './server.js';

/**
 * Starts a stdio MCP server bound to the given authenticated principal (`td mcp`).
 * Isolated under `@folio/mcp/stdio` so Node-only transports never enter Cloudflare Worker bundles.
 */
export async function startFolioStdioMcp(engine: FolioEngine, principal: AuthPrincipal): Promise<void> {
  const server = createFolioMcpServer(engine, principal);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function main() {
  const dataDir = process.env.FOLIO_DATA_DIR || join(process.cwd(), '.folio-data');
  const dbPath = join(dataDir, 'folio.db');

  let pepper = process.env.FOLIO_TOKEN_PEPPER || '';
  let encryptionKey = process.env.FOLIO_ENCRYPTION_KEY || '';
  if (!pepper || !encryptionKey) {
    try {
      const localKeys = JSON.parse(readFileSync(join(dataDir, '.local-keys.json'), 'utf8')) as {
        pepper?: string;
        encryptionKey?: string;
      };
      pepper ||= localKeys.pepper || '';
      encryptionKey ||= localKeys.encryptionKey || '';
    } catch {
      // handled fail-closed below
    }
  }

  let rawToken = process.env.FOLIO_AGENT_TOKEN || '';
  if (!rawToken && process.env.FOLIO_AGENT_TOKEN_FILE) {
    rawToken = readFileSync(process.env.FOLIO_AGENT_TOKEN_FILE, 'utf8').trim();
  }

  if (!rawToken) {
    process.stderr.write(
      'Folio MCP stdio requires FOLIO_AGENT_TOKEN or FOLIO_AGENT_TOKEN_FILE (scoped `td_agt_live_...` or `td_ro_live_...` token).\n'
    );
    process.exit(4);
  }
  if (!pepper) {
    process.stderr.write('Folio MCP stdio requires FOLIO_TOKEN_PEPPER (or initialized .folio-data/.local-keys.json).\n');
    process.exit(4);
  }

  const db = new NodeSqliteAdapter(dbPath);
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

  const principal = await authenticateBearerToken(db, pepper, rawToken, { surface: 'mcp' });
  const engine = new FolioEngine({ db, archive, encryptionKey });
  await startFolioStdioMcp(engine, principal);
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`Folio MCP stdio error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
