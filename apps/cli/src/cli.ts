#!/usr/bin/env node
/**
 * Folio CLI (`td` / `folio`) — Agent-friendly & Voice-ASR-friendly command-line interface.
 *
 * Conventions:
 * - stdout emits pure data (JSON by default when piped / non-TTY or `--json`, readable Markdown with `--md`).
 * - stderr emits structured error envelopes (`{"ok":false,"error":{code,type,message,recoverable,suggestions}}`).
 * - Semantic exit codes: 0 ok | 1 general | 2 validation | 3 not found | 4 auth/scope | 5 ETag conflict | 6 quota/kill-switch.
 * - Never accepts tokens via CLI flags (process-list leak); reads `FOLIO_TOKEN` / `FOLIO_TOKEN_FILE` or local owner mode.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  authenticateBearerToken,
  createCapabilityToken,
  FolioEngine,
  FolioError,
  isInteractiveOwner,
  listCapabilityTokens,
  OWNER_PRINCIPAL,
  randomHex,
  revokeCapabilityToken,
  runMigrations,
  S3SigV4ArchiveAdapter,
  type AuthPrincipal,
  type BlobArchiveAdapter,
  type Scope,
  type TokenKind,
  type WriteMode,
} from '@folio/core';
import { NodeSqliteAdapter } from '@folio/core/node-sqlite';
import { LocalFsArchiveAdapter } from '@folio/core/local-fs';
import { startFolioStdioMcp } from '@folio/mcp/stdio';

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set(['voice', 'stdin', 'private', 'json', 'md', 'help', 'encrypt']);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next && !next.startsWith('-')) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (a === '-') {
      flags['stdin'] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function parsePositiveIntFlag(raw: string | boolean | undefined, flagName: string, defaultVal: number): number {
  if (raw === undefined || raw === false) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new FolioError({
      message: `Flag --${flagName} must be a positive integer.`,
      type: 'validation_error',
      httpStatus: 400,
      exitCode: 2,
    });
  }
  return n;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c) => chunks.push(Buffer.from(c)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function ensureLocalKeys(dataDir: string): { pepper: string; encryptionKey: string } {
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
  return { pepper, encryptionKey };
}

function emitOutput(data: unknown, opts: { json: boolean; md?: string }): void {
  if (opts.json || !opts.md) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${opts.md}\n`);
  }
}

function printHelp(): string {
  return [
    'Folio CLI (`td`) — Zero-loss ADHD capture & Agent workspace',
    '',
    'Commands:',
    '  td capture <text> [--voice] [--stdin] [--private] [--source <ch>] [--context <ctx>] [--idempotency-key <k>]',
    '  td snapshot [--json | --md]',
    '  td query [--q <search>] [--horizon now|today|evening|soon|someday|vault] [--list <slug>] [--status <st>]',
    '  td get <itemId>',
    '  td done <itemId> [--if-match <etag>]',
    '  td wontdo <itemId> [--reason <why>] [--if-match <etag>]',
    '  td runs [--limit 20]',
    '  td rollback <runId>',
    '  td tokens list',
    '  td tokens create <name> --kind cap|ro|agt|pat --scopes <csv> [--mode direct_safe|propose_only] [--ttl <days>]',
    '  td tokens revoke <idOrKeyId>',
    '  td backup [--encrypt]',
    '  td mcp                              Start stdio MCP server (reads FOLIO_AGENT_TOKEN / FOLIO_AGENT_TOKEN_FILE)',
    '  td schema                           Output machine-readable CLI command catalog',
  ].join('\n');
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const wantJson = Boolean(flags.json) || (!flags.md && !process.stdout.isTTY);

  if (!cmd || cmd === 'help' || flags.help) {
    if (wantJson) {
      emitOutput(
        { ok: true, commands: ['capture', 'snapshot', 'query', 'get', 'done', 'wontdo', 'runs', 'rollback', 'tokens', 'backup', 'mcp', 'schema'] },
        { json: true }
      );
    } else {
      process.stdout.write(`${printHelp()}\n`);
    }
    return;
  }

  if (cmd === 'schema') {
    emitOutput(
      {
        ok: true,
        name: 'td',
        version: '0.1.0',
        exitCodes: { 0: 'ok', 1: 'general_error', 2: 'validation_error', 3: 'not_found', 4: 'auth_or_scope_denied', 5: 'etag_conflict', 6: 'quota_or_kill_switch' },
        commands: [
          { name: 'capture', flags: ['--voice', '--stdin', '--private', '--source', '--context', '--idempotency-key', '--json'] },
          { name: 'snapshot', flags: ['--json', '--md'] },
          { name: 'query', flags: ['--q', '--horizon', '--list', '--status', '--json', '--md'] },
          { name: 'get', args: ['itemId'], flags: ['--json'] },
          { name: 'done', args: ['itemId'], flags: ['--if-match', '--json'] },
          { name: 'wontdo', args: ['itemId'], flags: ['--reason', '--if-match', '--json'] },
          { name: 'runs', flags: ['--limit', '--json'] },
          { name: 'rollback', args: ['runId'], flags: ['--json'] },
          { name: 'tokens', subcommands: ['list', 'create', 'revoke'] },
          { name: 'backup', flags: ['--encrypt', '--json'] },
          { name: 'mcp', env: ['FOLIO_AGENT_TOKEN', 'FOLIO_AGENT_TOKEN_FILE'] },
        ],
      },
      { json: true }
    );
    return;
  }

  const dataDir = process.env.FOLIO_DATA_DIR || join(process.cwd(), '.folio-data');
  const db = new NodeSqliteAdapter(join(dataDir, 'folio.db'));
  let keepDbOpenForMcp = false;

  try {
    await runMigrations(db);
    const { pepper, encryptionKey } = ensureLocalKeys(dataDir);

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

    const engine = new FolioEngine({ db, archive, encryptionKey });

    // Resolve caller principal (env token or local owner)
    let rawToken = process.env.FOLIO_TOKEN || process.env.FOLIO_AGENT_TOKEN || '';
    if (!rawToken && (process.env.FOLIO_TOKEN_FILE || process.env.FOLIO_AGENT_TOKEN_FILE)) {
      rawToken = readFileSync((process.env.FOLIO_TOKEN_FILE || process.env.FOLIO_AGENT_TOKEN_FILE)!, 'utf8').trim();
    }

    let principal: AuthPrincipal = OWNER_PRINCIPAL;
    if (rawToken) {
      principal = await authenticateBearerToken(db, pepper, rawToken, { surface: cmd === 'mcp' ? 'mcp' : 'cli' });
    } else if (cmd === 'mcp') {
      throw new FolioError({
        message: 'td mcp requires FOLIO_AGENT_TOKEN or FOLIO_AGENT_TOKEN_FILE (scoped agt/ro/cap token).',
        type: 'missing_agent_token',
        httpStatus: 401,
        exitCode: 4,
        suggestions: ['Create a token with `td tokens create "Local Agent" --kind agt --scopes capture:read,tasks:read,tasks:create,tasks:annotate`'],
      });
    }

    if (cmd === 'mcp') {
      keepDbOpenForMcp = true;
      await startFolioStdioMcp(engine, principal);
      return;
    }

    if (cmd === 'capture') {
      const fromStdin = Boolean(flags.stdin) || (!positional[1] && !process.stdin.isTTY);
      const rawText = fromStdin ? (await readStdin()).trim() : positional.slice(1).join(' ').trim();
      if (!rawText) {
        throw new FolioError({ message: 'Capture text is required (pass positional text or pipe via stdin).', type: 'validation_error', httpStatus: 400, exitCode: 2 });
      }
      const res = await engine.appendCapture(principal, {
        rawText,
        kind: flags.voice ? 'voice' : 'text',
        sourceChannel: typeof flags.source === 'string' ? flags.source : fromStdin ? 'cli_pipe' : 'cli',
        sourceContext: typeof flags.context === 'string' ? flags.context : undefined,
        visibility: flags.private ? 'private' : 'standard',
        idempotencyKey: typeof flags['idempotency-key'] === 'string' ? flags['idempotency-key'] : undefined,
      });
      emitOutput(
        { ok: true, deduplicated: res.deduplicated, capture: res.capture },
        {
          json: wantJson,
          md: `Captured #${String(res.capture.receiptNo).padStart(3, '0')} · Vault locked (${res.capture.id})`,
        }
      );
      return;
    }

    if (cmd === 'snapshot') {
      const snap = await engine.getContextSnapshot(principal);
      const mdLines = [
        `# Folio Snapshot (rev ${snap.rev})`,
        `Today (${snap.todayItems.length}/${snap.settings.todayCapacityLimit}) · Raw captures: ${snap.rawCaptures.length} · Proposals: ${snap.pendingProposals.length}`,
        '',
        '## Today',
        ...snap.todayItems.map((i) => `- [${i.status === 'done' ? 'x' : ' '}] ${i.title} (${i.listSlug} · ${i.dwellDays}d · ${i.id})`),
        '',
        '## Unprocessed Raw Captures',
        ...snap.rawCaptures.map((c) => `- #${String(c.receiptNo).padStart(3, '0')} [${c.sourceChannel}] ${c.rawText.slice(0, 120)}`),
      ];
      emitOutput({ ok: true, ...snap }, { json: wantJson, md: mdLines.join('\n') });
      return;
    }

    if (cmd === 'query') {
      const q = typeof flags.q === 'string' ? flags.q : undefined;
      if (q) {
        const res = await engine.recallSearch(principal, q, { entityType: 'all', limit: 30 });
        const md = [
          `# Recall "${q}"${res.softTimeHint ? ` (soft time boost: ${res.softTimeHint})` : ''}`,
          ...res.items.map((i) => `- [item:${i.horizon}] ${i.title} (${i.id})`),
          ...res.captures.map((c) => `- [cap:#${String(c.receiptNo).padStart(3, '0')}] ${c.rawText.slice(0, 100)}`),
        ].join('\n');
        emitOutput({ ok: true, ...res }, { json: wantJson, md });
      } else {
        const items = await engine.queryItems(principal, {
          horizon: typeof flags.horizon === 'string' ? (flags.horizon as never) : undefined,
          listSlug: typeof flags.list === 'string' ? flags.list : undefined,
          status: typeof flags.status === 'string' ? (flags.status as never) : 'active_all',
        });
        const md = items.map((i) => `- [${i.horizon}] ${i.title} (${i.listSlug} · ${i.dwellDays}d · ${i.id})`).join('\n');
        emitOutput({ ok: true, count: items.length, items }, { json: wantJson, md });
      }
      return;
    }

    if (cmd === 'get') {
      const id = positional[1];
      if (!id) throw new FolioError({ message: 'Usage: td get <itemId>', type: 'validation_error', httpStatus: 400, exitCode: 2 });
      const item = await engine.getItemDetail(principal, id);
      emitOutput({ ok: true, item }, { json: true });
      return;
    }

    if (cmd === 'done' || cmd === 'wontdo') {
      const id = positional[1];
      if (!id) throw new FolioError({ message: `Usage: td ${cmd} <itemId>`, type: 'validation_error', httpStatus: 400, exitCode: 2 });
      const res = await engine.updateItem(principal, id, {
        status: cmd === 'done' ? 'done' : 'wont_do',
        wontDoReason: typeof flags.reason === 'string' ? flags.reason : undefined,
        ifMatchEtag: typeof flags['if-match'] === 'string' ? flags['if-match'] : undefined,
      });
      emitOutput({ ok: true, ...res }, { json: wantJson, md: `Updated ${id} -> ${cmd}` });
      return;
    }

    if (cmd === 'runs') {
      const limit = parsePositiveIntFlag(flags.limit, 'limit', 20);
      const runs = await engine.listAgentRuns(principal, limit);
      emitOutput({ ok: true, count: runs.length, runs }, { json: true });
      return;
    }

    if (cmd === 'rollback') {
      const runId = positional[1];
      if (!runId) throw new FolioError({ message: 'Usage: td rollback <runId>', type: 'validation_error', httpStatus: 400, exitCode: 2 });
      const res = await engine.rollbackRun(principal, runId);
      emitOutput({ ok: true, ...res }, { json: true });
      return;
    }

    if (cmd === 'tokens') {
      const sub = positional[1] ?? 'list';
      if (!isInteractiveOwner(principal) && !(principal.tokenKind === 'pat' && principal.scopes.has('tokens:admin'))) {
        throw new FolioError({ message: 'Token administration is human-only.', type: 'human_only_action', httpStatus: 403, exitCode: 4 });
      }
      if (sub === 'list') {
        const tokens = await listCapabilityTokens(db);
        emitOutput({ ok: true, tokens }, { json: true });
        return;
      }
      if (sub === 'create') {
        const name = positional[2] || 'Agent Token';
        const kind = (typeof flags.kind === 'string' ? flags.kind : 'agt') as TokenKind;
        const scopesRaw =
          typeof flags.scopes === 'string'
            ? flags.scopes.split(',').map((s) => s.trim()).filter(Boolean)
            : kind === 'cap'
              ? ['capture:append']
              : kind === 'ro'
                ? ['capture:read', 'tasks:read', 'vault:read']
                : ['capture:append', 'capture:read', 'tasks:read', 'tasks:create', 'tasks:annotate', 'proposals:create', 'proposals:read', 'runs:rollback'];
        const ttlDays = flags.ttl !== undefined ? parsePositiveIntFlag(flags.ttl, 'ttl', 90) : null;
        const created = await createCapabilityToken(db, pepper, {
          name,
          kind,
          scopes: scopesRaw as Scope[],
          writeMode: (typeof flags.mode === 'string' ? flags.mode : 'direct_safe') as WriteMode,
          ttlDays,
        });
        emitOutput({ ok: true, ...created, warning: 'Store plaintextToken securely; it is shown only once.' }, { json: true });
        return;
      }
      if (sub === 'revoke') {
        const id = positional[2];
        if (!id) throw new FolioError({ message: 'Usage: td tokens revoke <idOrKeyId>', type: 'validation_error', httpStatus: 400, exitCode: 2 });
        const revoked = await revokeCapabilityToken(db, id);
        emitOutput({ ok: true, revoked, target: id }, { json: true });
        return;
      }
    }

    if (cmd === 'backup') {
      const res = await engine.exportEncryptedBackup(principal);
      emitOutput(
        { ok: true, archiveKey: res.archiveKey, sha256: res.sha256, counts: res.counts, createdAt: res.envelope.createdAt },
        { json: true }
      );
      return;
    }

    throw new FolioError({ message: `Unknown command '${cmd}'. Run 'td help'.`, type: 'unknown_command', httpStatus: 400, exitCode: 2 });
  } finally {
    if (!keepDbOpenForMcp) {
      await db.close();
    }
  }
}

main().catch((err) => {
  const isZod = Boolean(err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'ZodError');
  const fErr =
    err instanceof FolioError
      ? err
      : isZod
        ? new FolioError({
            message: err instanceof Error ? err.message : 'Validation failed',
            type: 'validation_error',
            httpStatus: 400,
            exitCode: 2,
          })
        : new FolioError({
            message: err instanceof Error ? err.message : String(err),
            type: 'cli_error',
            httpStatus: 500,
            exitCode: 1,
          });
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      error: {
        code: fErr.code,
        type: fErr.type,
        message: fErr.message,
        recoverable: fErr.recoverable,
        suggestions: fErr.suggestions,
      },
    })}\n`
  );
  process.exit(fErr.code);
});
