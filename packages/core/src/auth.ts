import type { SqlAdapter } from './db/adapter.js';
import {
  generateOpaqueToken,
  hashCapabilityToken,
  parseAndVerifyTokenSyntax,
  timingSafeEqualStr,
} from './crypto.js';
import { prefixedId } from './ids.js';
import {
  ALL_SCOPES,
  CreateTokenInputSchema,
  FolioError,
  HUMAN_ONLY_SCOPES,
  UpdateTokenInputSchema,
  type AuthPrincipal,
  type CapabilityTokenRecord,
  type Scope,
  type TokenKind,
  type WriteMode,
} from './types.js';

const HUMAN_ONLY_SET = new Set<string>(HUMAN_ONLY_SCOPES);

export const OWNER_PRINCIPAL: AuthPrincipal = {
  kind: 'human',
  actorId: 'act_owner',
  displayName: 'Owner',
  tokenId: null,
  tokenKind: null,
  tokenPrefix: null,
  scopes: new Set<Scope>(ALL_SCOPES),
  writeMode: 'direct_safe',
  allowedLists: new Set<string>(),
  dailyWriteLimit: Number.MAX_SAFE_INTEGER,
  minuteWriteLimit: Number.MAX_SAFE_INTEGER,
};

interface TokenRow {
  id: string;
  actor_id: string;
  name: string;
  kind: TokenKind;
  key_id: string;
  prefix: string;
  token_hash: string;
  scopes_json: string;
  write_mode: 'direct_safe' | 'propose_only' | 'read_only';
  direct_full: number;
  allowed_lists_json: string;
  daily_write_limit: number;
  minute_write_limit: number;
  writes_today: number;
  writes_today_date: string;
  writes_minute: number;
  writes_minute_bucket: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

function effectiveTokenWriteMode(r: Pick<TokenRow, 'kind' | 'write_mode' | 'direct_full'>): WriteMode {
  return r.kind === 'agt' && r.write_mode === 'direct_safe' && r.direct_full === 1 ? 'direct_full' : r.write_mode;
}

function encodeTokenWriteMode(kind: TokenKind, mode: WriteMode): { dbMode: 'direct_safe' | 'propose_only' | 'read_only'; directFull: 0 | 1 } {
  if (kind === 'agt' && mode === 'direct_full') return { dbMode: 'direct_safe', directFull: 1 };
  return { dbMode: mode === 'direct_full' ? 'direct_safe' : mode, directFull: 0 };
}

function rowToTokenRecord(r: TokenRow): CapabilityTokenRecord {
  const todayStr = new Date().toISOString().slice(0, 10);
  return {
    id: r.id,
    actorId: r.actor_id,
    name: r.name,
    kind: r.kind,
    keyId: r.key_id,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes_json) as Scope[],
    writeMode: effectiveTokenWriteMode(r),
    allowedLists: JSON.parse(r.allowed_lists_json) as string[],
    dailyWriteLimit: r.daily_write_limit,
    minuteWriteLimit: r.minute_write_limit,
    writesToday: r.writes_today_date === todayStr ? r.writes_today : 0,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    lastUsedAt: r.last_used_at,
    createdAt: r.created_at,
  };
}

export async function createCapabilityToken(
  db: SqlAdapter,
  pepper: string,
  rawInput: unknown
): Promise<{ record: CapabilityTokenRecord; plaintextToken: string }> {
  const input = CreateTokenInputSchema.parse(rawInput);

  // Enforce strict privilege separation: non-PAT tokens can NEVER hold human-only scopes
  if (input.kind !== 'pat') {
    const forbidden = input.scopes.filter((s) => HUMAN_ONLY_SET.has(s));
    if (forbidden.length > 0) {
      throw new FolioError({
        message: `Scopes [${forbidden.join(', ')}] are human-only and cannot be granted to ${input.kind} tokens.`,
        type: 'forbidden_scope',
        httpStatus: 400,
        exitCode: 2,
      });
    }
  }

  // Enforce kind invariants
  let effectiveWriteMode: WriteMode = input.writeMode;
  let effectiveScopes = [...input.scopes];
  if (input.kind === 'ro') {
    effectiveWriteMode = 'read_only';
    effectiveScopes = effectiveScopes.filter((s) => s.endsWith(':read'));
    if (effectiveScopes.length === 0) {
      throw new FolioError({
        message: 'Read-only (ro) tokens must have at least one :read scope.',
        type: 'invalid_scope',
        httpStatus: 400,
        exitCode: 2,
      });
    }
  } else if (input.kind === 'cap') {
    // Blind capture-only token: strictly capture:append, zero read access
    effectiveScopes = ['capture:append'];
    effectiveWriteMode = 'direct_safe';
  } else if (input.kind === 'pat' && effectiveWriteMode === 'direct_full') {
    effectiveWriteMode = 'direct_safe';
  }
  const encodedMode = encodeTokenWriteMode(input.kind, effectiveWriteMode);

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt =
    typeof input.ttlDays === 'number'
      ? new Date(now.getTime() + input.ttlDays * 86_400_000).toISOString()
      : null;

  const generated = generateOpaqueToken(input.kind, 'live');
  const tokenHash = await hashCapabilityToken(pepper, generated.plaintext);
  const actorId = prefixedId('act');
  const tokenId = prefixedId('tok');
  const actorKind = input.kind === 'cap' ? 'shortcut' : input.kind === 'pat' ? 'human' : 'agent';

  await db.batch([
    {
      sql: `INSERT INTO actors (id, kind, display_name, meta_json, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5)`,
      params: [
        actorId,
        actorKind,
        input.name,
        JSON.stringify({ tokenPrefix: generated.prefix, tokenKind: input.kind }),
        nowIso,
      ],
    },
    {
      sql: `INSERT INTO tokens (
              id, actor_id, name, kind, key_id, prefix, token_hash, scopes_json,
              write_mode, direct_full, allowed_lists_json, daily_write_limit, minute_write_limit,
              expires_at, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
      params: [
        tokenId,
        actorId,
        input.name,
        input.kind,
        generated.keyId,
        generated.prefix,
        tokenHash,
        JSON.stringify(effectiveScopes),
        encodedMode.dbMode,
        encodedMode.directFull,
        JSON.stringify(input.allowedLists),
        input.dailyWriteLimit,
        input.minuteWriteLimit,
        expiresAt,
        nowIso,
      ],
    },
  ]);

  const row = await db.get<TokenRow>(`SELECT * FROM tokens WHERE id = ?1`, [tokenId]);
  if (!row) throw new Error('Token creation failed');
  return {
    record: rowToTokenRecord(row),
    plaintextToken: generated.plaintext,
  };
}

export async function listCapabilityTokens(db: SqlAdapter): Promise<CapabilityTokenRecord[]> {
  const rows = await db.all<TokenRow>(`SELECT * FROM tokens ORDER BY created_at DESC`);
  return rows.map(rowToTokenRecord);
}

export async function revokeCapabilityToken(db: SqlAdapter, tokenId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db.run(
    `UPDATE tokens SET revoked_at = ?1 WHERE (id = ?2 OR key_id = ?2) AND revoked_at IS NULL`,
    [now, tokenId]
  );
  return res.changes > 0;
}

export async function updateCapabilityToken(
  db: SqlAdapter,
  tokenId: string,
  rawInput: unknown,
  principal?: AuthPrincipal
): Promise<CapabilityTokenRecord> {
  if (principal) assertHumanOnly(principal, 'tokens:admin');
  const input = UpdateTokenInputSchema.parse(rawInput);
  const existing = await db.get<TokenRow>(`SELECT * FROM tokens WHERE id = ?1 OR key_id = ?1`, [tokenId]);
  if (!existing) {
    throw new FolioError({
      message: `Capability token '${tokenId}' not found.`,
      type: 'not_found',
      httpStatus: 404,
      exitCode: 3,
    });
  }
  if (principal && !isOwnerPrincipal(principal) && (
    existing.kind === 'pat' ||
    input.writeMode === 'direct_full' ||
    (principal.writeMode === 'propose_only' && input.writeMode && input.writeMode !== 'propose_only' && input.writeMode !== 'read_only') ||
    input.scopes?.some(s => !principal.scopes.has(s))
  )) {
    throw new FolioError({
      message: 'Cannot grant privileges broader than the issuing principal.',
      type: 'privilege_escalation_blocked',
      httpStatus: 403,
      exitCode: 4,
    });
  }
  if (existing.revoked_at) {
    throw new FolioError({
      message: `Capability token '${existing.prefix}' is revoked and cannot be edited.`,
      type: 'token_revoked',
      httpStatus: 409,
      exitCode: 5,
    });
  }

  const currentScopes = JSON.parse(existing.scopes_json) as Scope[];
  let effectiveScopes: Scope[] = input.scopes ? [...new Set(input.scopes)] : currentScopes;
  let effectiveWriteMode: WriteMode = input.writeMode ?? effectiveTokenWriteMode(existing);

  if (existing.kind !== 'pat') {
    const forbidden = effectiveScopes.filter((s) => HUMAN_ONLY_SET.has(s));
    if (forbidden.length > 0) {
      throw new FolioError({
        message: `Scopes [${forbidden.join(', ')}] are human-only and cannot be granted to ${existing.kind} tokens.`,
        type: 'forbidden_scope',
        httpStatus: 400,
        exitCode: 2,
      });
    }
  }

  if (existing.kind === 'ro') {
    effectiveWriteMode = 'read_only';
    effectiveScopes = effectiveScopes.filter((s) => s.endsWith(':read'));
    if (effectiveScopes.length === 0) {
      throw new FolioError({
        message: 'Read-only (ro) tokens must have at least one :read scope.',
        type: 'invalid_scope',
        httpStatus: 400,
        exitCode: 2,
      });
    }
  } else if (existing.kind === 'cap') {
    effectiveScopes = ['capture:append'];
    effectiveWriteMode = 'direct_safe';
  } else if (existing.kind === 'pat' && effectiveWriteMode === 'direct_full') {
    effectiveWriteMode = 'direct_safe';
  }
  const encodedMode = encodeTokenWriteMode(existing.kind, effectiveWriteMode);

  const nextName = input.name ?? existing.name;
  const nextAllowedLists = input.allowedLists ?? (JSON.parse(existing.allowed_lists_json) as string[]);
  const nextDaily = input.dailyWriteLimit ?? existing.daily_write_limit;
  const nextMinute = input.minuteWriteLimit ?? existing.minute_write_limit;
  const nextExpiresAt =
    input.ttlDays === undefined
      ? existing.expires_at
      : input.ttlDays === null
        ? null
        : new Date(Date.now() + input.ttlDays * 86_400_000).toISOString();

  await db.batch([
    {
      sql: `UPDATE tokens
            SET name = ?1, scopes_json = ?2, write_mode = ?3, direct_full = ?4, allowed_lists_json = ?5,
                daily_write_limit = ?6, minute_write_limit = ?7, expires_at = ?8
            WHERE id = ?9`,
      params: [
        nextName,
        JSON.stringify(effectiveScopes),
        encodedMode.dbMode,
        encodedMode.directFull,
        JSON.stringify(nextAllowedLists),
        nextDaily,
        nextMinute,
        nextExpiresAt,
        existing.id,
      ],
    },
    {
      sql: `UPDATE actors SET display_name = ?1 WHERE id = ?2`,
      params: [nextName, existing.actor_id],
    },
  ]);

  const updated = await db.get<TokenRow>(`SELECT * FROM tokens WHERE id = ?1`, [existing.id]);
  if (!updated) throw new Error('Token update failed');
  return rowToTokenRecord(updated);
}

export async function authenticateBearerToken(
  db: SqlAdapter,
  pepper: string,
  rawToken: string,
  opts: { surface?: 'http' | 'mcp' | 'cli'; waitUntil?: (promise: Promise<unknown>) => void } = {}
): Promise<AuthPrincipal> {
  const parsed = parseAndVerifyTokenSyntax(rawToken);
  if (!parsed) {
    throw new FolioError({
      message: 'Invalid token format or failed offline CRC32 checksum.',
      type: 'invalid_token',
      httpStatus: 401,
      exitCode: 4,
      suggestions: ['Verify the token prefix (td_cap_live_ / td_agt_live_ / td_ro_live_) and copy without truncation.'],
    });
  }

  const row = await db.get<TokenRow>(`SELECT * FROM tokens WHERE key_id = ?1`, [parsed.keyId]);
  if (!row) {
    throw new FolioError({
      message: 'Capability token authentication failed.',
      type: 'invalid_token',
      httpStatus: 401,
      exitCode: 4,
    });
  }

  const computedHash = await hashCapabilityToken(pepper, rawToken);
  if (!timingSafeEqualStr(computedHash, row.token_hash)) {
    throw new FolioError({
      message: 'Capability token authentication failed.',
      type: 'invalid_token',
      httpStatus: 401,
      exitCode: 4,
    });
  }

  if (row.revoked_at) {
    throw new FolioError({
      message: `Capability token ${row.prefix} has been revoked.`,
      type: 'token_revoked',
      httpStatus: 401,
      exitCode: 4,
    });
  }

  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
    throw new FolioError({
      message: `Capability token ${row.prefix} has expired.`,
      type: 'token_expired',
      httpStatus: 401,
      exitCode: 4,
    });
  }

  // OpenTodo-grade safety rail: human PATs are blocked from MCP surfaces to prevent accidental admin paste
  if (opts.surface === 'mcp' && row.kind === 'pat') {
    throw new FolioError({
      message: 'Human PAT tokens are blocked on MCP surfaces. Issue a dedicated scoped `agt` or `ro` token instead.',
      type: 'pat_blocked_on_mcp',
      httpStatus: 403,
      exitCode: 4,
      suggestions: ['Create a scoped Agent token (`td_agt_live_...`) from the Security & Tokens panel or via `td tokens create`.'],
    });
  }

  const now = Date.now();
  if (!row.last_used_at || now - Date.parse(row.last_used_at) > 60_000) {
    // Parallel requests can observe the same old timestamp. Only the first may replace it.
    const touch = db.run(
      'UPDATE tokens SET last_used_at = ?1 WHERE id = ?2 AND last_used_at IS ?3',
      [new Date(now).toISOString(), row.id, row.last_used_at]
    ).catch(() => {
      console.warn('Failed to record token usage');
    });
    opts.waitUntil?.(touch);
  }

  const scopes = new Set<Scope>(JSON.parse(row.scopes_json) as Scope[]);
  const allowedLists = new Set<string>(JSON.parse(row.allowed_lists_json) as string[]);

  // Keep `kind: 'token'` for ALL tokens (including PATs) so scoped PATs cannot bypass
  // scopes, allowedLists, writeMode, or private-vault checks! Only interactive sessions have `kind: 'human'`.
  return {
    kind: 'token',
    actorId: row.actor_id,
    displayName: row.name,
    tokenId: row.id,
    tokenKind: row.kind,
    tokenPrefix: row.prefix,
    scopes,
    writeMode: effectiveTokenWriteMode(row),
    allowedLists,
    dailyWriteLimit: row.daily_write_limit,
    minuteWriteLimit: row.minute_write_limit,
  };
}

const OWNER_DEVICE_REQUIRED_SCOPES: readonly Scope[] = [
  'capture:append',
  'capture:read',
  'inbox:read',
  'tasks:read',
  'vault:read',
  'tasks:create',
  'tasks:annotate',
  'tasks:organize',
  'tasks:complete',
  'tasks:archive',
  'proposals:create',
  'proposals:read',
  'proposals:approve',
  'runs:rollback',
  'tokens:admin',
  'settings:admin',
  'export:all',
  'private:access',
  'realtime:sync',
];

export function isInteractiveOwner(principal: AuthPrincipal): boolean {
  return principal.kind === 'human' && !principal.tokenId;
}

/**
 * Full unrestricted Owner Device PAT (used by native iOS / Windows companions).
 * Requires kind === 'pat', unrestricted lists, direct_safe mode, and the pinned
 * OWNER_DEVICE_REQUIRED_SCOPES set so adding optional future scopes never breaks paired devices.
 * Always remains hard-blocked on /mcp surfaces.
 */
export function isFullOwnerDevicePat(principal: AuthPrincipal): boolean {
  return (
    principal.tokenKind === 'pat' &&
    principal.allowedLists.size === 0 &&
    principal.writeMode === 'direct_safe' &&
    OWNER_DEVICE_REQUIRED_SCOPES.every((s) => principal.scopes.has(s))
  );
}

export function isOwnerPrincipal(principal: AuthPrincipal): boolean {
  return isInteractiveOwner(principal) || isFullOwnerDevicePat(principal);
}

export function assertScope(principal: AuthPrincipal, scope: Scope): void {
  if (isOwnerPrincipal(principal)) return;
  if (!principal.scopes.has(scope)) {
    throw new FolioError({
      message: `Missing required scope: ${scope}`,
      type: 'insufficient_scope',
      httpStatus: 403,
      exitCode: 4,
      suggestions: [`Inspect your active grants via whoami_and_limits or request a token with '${scope}'.`],
    });
  }
}

export function assertAnyReadScope(principal: AuthPrincipal, scopes: Scope[]): void {
  if (isInteractiveOwner(principal)) return;
  if (!scopes.some((s) => principal.scopes.has(s))) {
    throw new FolioError({
      message: `Missing required read scope (one of: ${scopes.join(', ')})`,
      type: 'insufficient_scope',
      httpStatus: 403,
      exitCode: 4,
    });
  }
}

export function assertInteractiveOwner(principal: AuthPrincipal, action: string): void {
  if (isInteractiveOwner(principal)) return;
  throw new FolioError({
    message: `Action '${action}' requires an interactive owner session.`,
    type: 'human_only_action',
    httpStatus: 403,
    exitCode: 4,
  });
}

export function assertRealtimeOwner(principal: AuthPrincipal, action: string): void {
  if (
    isInteractiveOwner(principal) ||
    (principal.tokenKind === 'pat' &&
      principal.allowedLists.size === 0 &&
      principal.scopes.has('realtime:sync'))
  ) {
    return;
  }
  throw new FolioError({
    message: `Action '${action}' requires an interactive owner session or an unrestricted PAT granted 'realtime:sync'.`,
    type: 'human_only_action',
    httpStatus: 403,
    exitCode: 4,
  });
}

export function assertHumanOnly(principal: AuthPrincipal, requiredScope: Scope | string): void {
  if (isInteractiveOwner(principal)) return;
  const isMutatingHumanAdmin = requiredScope !== 'export:all';
  if (
    principal.tokenKind === 'pat' &&
    HUMAN_ONLY_SET.has(requiredScope) &&
    principal.allowedLists.size === 0 &&
    principal.scopes.has(requiredScope as Scope) &&
    (!isMutatingHumanAdmin || principal.writeMode !== 'read_only')
  ) {
    return;
  }
  throw new FolioError({
    message: `Action '${requiredScope}' is human-only and requires an interactive owner session or an unrestricted PAT granted '${requiredScope}'.`,
    type: 'human_only_action',
    httpStatus: 403,
    exitCode: 4,
  });
}

/**
 * Enforces the global Agent Write Kill Switch + atomic SQL per-minute & daily blast-radius budgets
 * (eliminating read-then-write TOCTOU races under concurrent requests).
 */
export async function enforceAgentWriteGuard(
  db: SqlAdapter,
  principal: AuthPrincipal,
  units = 1,
  opts: { allowCaptureDuringKillSwitch?: boolean } = {}
): Promise<void> {
  if (isInteractiveOwner(principal)) return;

  if (principal.writeMode === 'read_only') {
    throw new FolioError({
      message: 'This capability token is strictly read-only.',
      type: 'read_only_token',
      httpStatus: 403,
      exitCode: 4,
    });
  }

  // Check global kill switch (does not block owner PATs)
  if (principal.tokenKind !== 'pat') {
    const settingRow = await db.get<{ value_json: string }>(
      `SELECT value_json FROM settings WHERE key = 'agent_writes_enabled'`
    );
    const agentWritesEnabled = settingRow ? Boolean(JSON.parse(settingRow.value_json)) : true;
    if (!agentWritesEnabled && !(opts.allowCaptureDuringKillSwitch && principal.tokenKind === 'cap')) {
      throw new FolioError({
        message: 'Global Agent Write Kill Switch is engaged. All Agent mutations are paused by the owner.',
        type: 'agent_writes_paused',
        httpStatus: 423,
        exitCode: 6,
        recoverable: true,
        suggestions: ['Re-enable Agent writes in Folio Security settings when ready.'],
      });
    }
  }

  if (!principal.tokenId) return;

  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const minuteBucket = nowIso.slice(0, 16);
  const safeUnits = Math.max(1, Math.floor(units));

  // Single atomic conditional UPDATE prevents concurrent TOCTOU quota bypasses
  const res = await db.run(
    `UPDATE tokens
     SET writes_today = (CASE WHEN writes_today_date = ?1 THEN writes_today ELSE 0 END) + ?2,
         writes_today_date = ?1,
         writes_minute = (CASE WHEN writes_minute_bucket = ?3 THEN writes_minute ELSE 0 END) + ?2,
         writes_minute_bucket = ?3
     WHERE id = ?4
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?5)
       AND (CASE WHEN writes_today_date = ?1 THEN writes_today ELSE 0 END) + ?2 <= daily_write_limit
       AND (CASE WHEN writes_minute_bucket = ?3 THEN writes_minute ELSE 0 END) + ?2 <= minute_write_limit`,
    [today, safeUnits, minuteBucket, principal.tokenId, nowIso]
  );

  if (res.changes !== 1) {
    throw new FolioError({
      message: 'Blast-radius write quota exceeded (or token revoked/expired).',
      type: 'rate_limit_exceeded',
      httpStatus: 429,
      exitCode: 6,
      recoverable: true,
      suggestions: ['Wait until the next minute/day window or check token status in Security.'],
    });
  }
}
