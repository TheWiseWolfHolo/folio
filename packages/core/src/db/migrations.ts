import { refreshItemIndex } from './item-index.js';
import type { SqlAdapter } from './adapter.js';
import { LIST_DEFAULT_SLUGS, RHYTHM_DEFAULTS, RHYTHM_KEYS } from '../types.js';
import { initialRank, prefixedId } from '../ids.js';

const tierColumn = "remind_tier TEXT NOT NULL DEFAULT 'standard' CHECK (remind_tier IN ('passive','standard','alarm'))";
const currentChannels = "instr(sql,'telegram_nudge')>0 AND instr(sql,'''ios''')>0 AND instr(sql,'ios_local')>0";
const cancelTelegram = `(NEW.visibility='private' AND OLD.visibility!='private') OR
  (NEW.list_slug!=OLD.list_slug AND EXISTS (SELECT 1 FROM lists WHERE slug=NEW.list_slug AND ai_hidden=1)) OR
  (NEW.remind_tier='passive' AND OLD.remind_tier!='passive')`;
const reminderTable = `CREATE TABLE IF NOT EXISTS reminder_deliveries (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    remind_at TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('telegram','telegram_nudge','ios','ios_local')),
    state TEXT NOT NULL CHECK (state IN ('pending','claimed','sent','failed','unknown','cancelled','acked')),
    lease_until TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    external_message_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(item_id, remind_at, channel)
  )`;

export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS actors (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('human','device','agent','shortcut','system')),
    display_name TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cap','ro','agt','pat')),
    key_id TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes_json TEXT NOT NULL,
    write_mode TEXT NOT NULL DEFAULT 'direct_safe' CHECK (write_mode IN ('direct_safe','propose_only','read_only')),
    direct_full INTEGER NOT NULL DEFAULT 0 CHECK (direct_full IN (0,1)),
    allowed_lists_json TEXT NOT NULL DEFAULT '[]',
    daily_write_limit INTEGER NOT NULL DEFAULT 300,
    minute_write_limit INTEGER NOT NULL DEFAULT 30,
    writes_today INTEGER NOT NULL DEFAULT 0,
    writes_today_date TEXT NOT NULL DEFAULT '',
    writes_minute INTEGER NOT NULL DEFAULT 0,
    writes_minute_bucket TEXT NOT NULL DEFAULT '',
    expires_at TEXT,
    revoked_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS list_groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_rank TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS lists (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'folder',
    tone TEXT NOT NULL DEFAULT 'ink',
    kind TEXT NOT NULL DEFAULT 'area' CHECK (kind IN ('system','area','project','collection')),
    description TEXT NOT NULL DEFAULT '',
    is_starter INTEGER NOT NULL DEFAULT 0 CHECK (is_starter IN (0,1)),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
    ai_hidden INTEGER NOT NULL DEFAULT 0 CHECK (ai_hidden IN (0,1)),
    archived_at TEXT,
    authored_by TEXT NOT NULL DEFAULT 'system' CHECK (authored_by IN ('system','human','agent')),
    sort_rank TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS raw_captures (
    id TEXT PRIMARY KEY,
    receipt_no INTEGER NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('text','voice','link','image','file','clip')),
    raw_text TEXT NOT NULL,
    polished_text TEXT,
    source_channel TEXT NOT NULL,
    source_context TEXT,
    source_uri TEXT,
    visibility TEXT NOT NULL DEFAULT 'standard' CHECK (visibility IN ('standard','private')),
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    content_hash TEXT NOT NULL,
    archive_key TEXT,
    triage_state TEXT NOT NULL DEFAULT 'raw' CHECK (triage_state IN ('raw','proposed','triaged','parked')),
    actor_id TEXT NOT NULL REFERENCES actors(id),
    idempotency_key TEXT NOT NULL UNIQUE,
    captured_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_captures_triage ON raw_captures(triage_state, captured_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_captures_visibility ON raw_captures(visibility, created_at DESC)`,

  // Physical database-level immutability guards on raw_captures:
  // Locks EVERY field except triage_state and first-time archive_key assignment.
  `CREATE TRIGGER IF NOT EXISTS trg_raw_captures_immutable_content
   BEFORE UPDATE ON raw_captures
   WHEN NEW.id IS NOT OLD.id
     OR NEW.receipt_no IS NOT OLD.receipt_no
     OR NEW.raw_text IS NOT OLD.raw_text
     OR NEW.polished_text IS NOT OLD.polished_text
     OR NEW.kind IS NOT OLD.kind
     OR NEW.source_channel IS NOT OLD.source_channel
     OR NEW.source_context IS NOT OLD.source_context
     OR NEW.source_uri IS NOT OLD.source_uri
     OR NEW.content_hash IS NOT OLD.content_hash
     OR NEW.actor_id IS NOT OLD.actor_id
     OR NEW.idempotency_key IS NOT OLD.idempotency_key
     OR NEW.captured_at IS NOT OLD.captured_at
     OR NEW.created_at IS NOT OLD.created_at
     OR NEW.visibility IS NOT OLD.visibility
     OR NEW.encrypted IS NOT OLD.encrypted
     OR (OLD.archive_key IS NOT NULL AND NEW.archive_key IS NOT OLD.archive_key)
   BEGIN
     SELECT RAISE(ABORT, 'raw_captures content is immutable and cannot be modified');
   END`,

  `CREATE TRIGGER IF NOT EXISTS trg_raw_captures_no_delete
   BEFORE DELETE ON raw_captures
   BEGIN
     SELECT RAISE(ABORT, 'raw_captures cannot be deleted (zero-loss vault guarantee)');
   END`,

  `CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('task','idea','reference','waiting_for','project')),
    title TEXT NOT NULL,
    body_md TEXT NOT NULL DEFAULT '',
    ai_summary TEXT,
    first_step TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('inbox','open','active','blocked','done','wont_do','archived')),
    horizon TEXT NOT NULL DEFAULT 'today' CHECK (horizon IN ('now','today','evening','soon','someday','vault')),
    list_slug TEXT NOT NULL DEFAULT 'inbox',
    hard_deadline_at TEXT,
    remind_at TEXT,
    ${tierColumn},
    snoozed_until TEXT,
    waiting_on TEXT,
    energy_level TEXT CHECK (energy_level IN ('low','medium','high') OR energy_level IS NULL),
    effort_min INTEGER,
    stance TEXT NOT NULL DEFAULT 'asserted' CHECK (stance IN ('asserted','tentative','negated')),
    confidence REAL,
    visibility TEXT NOT NULL DEFAULT 'standard' CHECK (visibility IN ('standard','private')),
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    tags_json TEXT NOT NULL DEFAULT '[]',
    ai_tags_json TEXT NOT NULL DEFAULT '[]',
    contexts_json TEXT NOT NULL DEFAULT '[]',
    source_capture_id TEXT REFERENCES raw_captures(id),
    source_quote TEXT,
    source_span_start INTEGER,
    source_span_end INTEGER,
    authored_by TEXT NOT NULL DEFAULT 'human' CHECK (authored_by IN ('human','agent')),
    sort_rank TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    etag TEXT NOT NULL,
    rollover_count INTEGER NOT NULL DEFAULT 0,
    wont_do_reason TEXT,
    created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
    created_at TEXT NOT NULL,
    moved_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS item_billing (
    item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    payload TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_items_horizon ON items(status, horizon, sort_rank)`,
  `CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_slug, status)`,
  `CREATE INDEX IF NOT EXISTS idx_items_capture ON items(source_capture_id) WHERE source_capture_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_items_visibility ON items(visibility, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_items_reminders ON items(remind_at) WHERE remind_at IS NOT NULL`,

  reminderTable,
  `CREATE TABLE IF NOT EXISTS briefing_deliveries (
    id TEXT PRIMARY KEY,
    workspace_date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('morning','evening')),
    carry_items_json TEXT,
    channel TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed','sent','skipped','failed','unknown')),
    external_message_id TEXT,
    lease_until TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(workspace_date, kind, channel)
  )`,
  `CREATE TABLE IF NOT EXISTS device_reminder_acks (
    device_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    remind_at TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    PRIMARY KEY (device_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_device_acks_reminder ON device_reminder_acks(item_id, remind_at)`,
  `CREATE TABLE IF NOT EXISTS telegram_updates (
    update_id INTEGER PRIMARY KEY,
    processed_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS steps (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    is_done INTEGER NOT NULL DEFAULT 0 CHECK (is_done IN (0,1)),
    is_starter INTEGER NOT NULL DEFAULT 0 CHECK (is_starter IN (0,1)),
    effort_min INTEGER,
    sort_rank TEXT NOT NULL,
    acceptance_state TEXT NOT NULL DEFAULT 'accepted' CHECK (acceptance_state IN ('accepted','proposed','dismissed')),
    authored_by TEXT NOT NULL DEFAULT 'human' CHECK (authored_by IN ('human','agent')),
    created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_steps_item ON steps(item_id, sort_rank)`,

  `CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY,
    target_type TEXT NOT NULL CHECK (target_type IN ('capture','item')),
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('summary','triage_note','first_step_suggestion','conflict_copy','uncertainty_flag','agent_note')),
    content TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    confidence REAL,
    author_actor_id TEXT NOT NULL REFERENCES actors(id),
    run_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','accepted','dismissed')),
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_annotations_target ON annotations(target_type, target_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    token_id TEXT REFERENCES tokens(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','conflicted')),
    server_diff_summary TEXT NOT NULL,
    agent_reason TEXT,
    operations_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS audit_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    run_id TEXT,
    hlc TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    token_id TEXT REFERENCES tokens(id),
    entity_type TEXT NOT NULL CHECK (entity_type IN ('capture','item','step','annotation','proposal','token','setting','list')),
    entity_id TEXT NOT NULL,
    op TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT NOT NULL,
    reason TEXT,
    reverts_run_id TEXT,
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_events(run_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_reverts ON audit_events(reverts_run_id) WHERE reverts_run_id IS NOT NULL`,
  `CREATE TRIGGER IF NOT EXISTS trg_audit_workspace_rev AFTER INSERT ON audit_events
   BEGIN
     INSERT INTO settings(key, value_json, updated_at) VALUES('workspace_rev', NEW.seq, NEW.created_at)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
       WHERE CAST(settings.value_json AS INTEGER) < NEW.seq;
   END`,

  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    idem_key TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    capture_id TEXT REFERENCES raw_captures(id) ON DELETE SET NULL,
    item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('image','audio','file')),
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    visibility TEXT NOT NULL DEFAULT 'standard' CHECK (visibility IN ('standard','private')),
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    duration_ms INTEGER,
    transcript TEXT,
    actor_id TEXT NOT NULL REFERENCES actors(id),
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(item_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_capture ON attachments(capture_id, created_at DESC)`,

  // Derived CJK+Latin FTS5 search index (always rebuildable; NEVER indexes private encrypted text!)
  `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    doc_id UNINDEXED,
    entity_type UNINDEXED,
    entity_id UNINDEXED,
    visibility UNINDEXED,
    list_slug UNINDEXED,
    created_at UNINDEXED,
    tokens,
    tokenize='unicode61'
  )`,
];

// v2.1 keeps the v2 marker. The structural guard below checks additive migrations even on warm databases.
export const SCHEMA_VERSION = 2;

export async function runMigrations(db: SqlAdapter): Promise<void> {
  const schemaGuard = `(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('items','lists','settings','list_groups','item_billing','briefing_deliveries')) = 6
       AND EXISTS (SELECT 1 FROM pragma_table_info('briefing_deliveries') WHERE name='carry_items_json')
       AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='reminder_deliveries' AND ${currentChannels})
       AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('trg_cancel_reminder_update','trg_cancel_reminder_delete','trg_cancel_telegram_update')) = 3
       AND (SELECT count(*) FROM pragma_table_info('items')
              WHERE name IN ('remind_origin','recurrence_rule','recurrence_series_id','recurrence_seq','schedule_json','remind_tier')) = 6
       AND EXISTS (SELECT 1 FROM pragma_table_info('tokens') WHERE name='direct_full')
       AND (SELECT count(*) FROM pragma_table_info('lists')
              WHERE name IN ('icon','tone','kind','description','is_starter','pinned','archived_at','authored_by','group_id','version')) = 10
       AND (SELECT count(*) FROM pragma_table_info('list_groups')
              WHERE name IN ('id','name','sort_rank','version','created_at','updated_at')) = 6
       AND (SELECT count(*) FROM pragma_table_info('item_billing')
              WHERE name IN ('item_id','payload','encrypted','updated_at')) = 4
       AND (SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN
         ('idx_lists_group_rank','idx_items_deadline','idx_items_recurrence_series_seq','idx_items_reminders','idx_groups_rank')) = 5
       AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_audit_reverts')
       AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='trg_audit_workspace_rev')`;
  const usePragma = db.dialect !== 'cloudflare-d1';
  if (usePragma) {
    const schema = await db.get<{ user_version: number }>(
      `SELECT user_version FROM pragma_user_version WHERE ${schemaGuard}`
    );
    if (schema?.user_version === SCHEMA_VERSION) return;
  } else {
    try {
      const marker = await db.get<{ value_json: string }>(
        `SELECT value_json FROM settings WHERE key='schema_version' AND ${schemaGuard}`);
      if (marker?.value_json === String(SCHEMA_VERSION)) return;
    } catch (missing) {
      if (!/no such table: (main\.)?settings\b/i.test(String(missing))) throw missing;
    }
  }
  const now = new Date().toISOString();
  const defaultSettings: Array<[string, unknown]> = [
    ['agent_writes_enabled', true],
    ['today_capacity_limit', 5],
    ['focus_mode', 'standard'],
    ['timezone', 'Asia/Shanghai'],
    ['stale_days_threshold', 4],
    ['workspace_rev', 0],
    ...Object.entries(RHYTHM_KEYS).map(([key, column]): [string, unknown] =>
      [column, RHYTHM_DEFAULTS[key as keyof typeof RHYTHM_KEYS]]),
  ];

  const seedStatements: Array<{ sql: string; params: Array<string | number | null> }> = [
    {
      sql: `INSERT OR IGNORE INTO actors (id, kind, display_name, meta_json, created_at)
            VALUES (?1, 'human', 'Owner', '{"role":"owner"}', ?2)`,
      params: ['act_owner', now],
    },
    {
      sql: `INSERT OR IGNORE INTO actors (id, kind, display_name, meta_json, created_at)
            VALUES (?1, 'system', 'Folio System', '{}', ?2)`,
      params: ['act_system', now],
    },
    ...defaultSettings.map(([k, v]) => ({
      sql: `INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)`,
      params: [k, JSON.stringify(v), now] as Array<string | number | null>,
    })),
    ...LIST_DEFAULT_SLUGS.map((item, i) => ({
      sql: `INSERT OR IGNORE INTO lists (id, slug, name, icon, tone, kind, description, is_starter, pinned, ai_hidden, archived_at, authored_by, sort_rank, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, NULL, 'system', ?10, ?11, ?12)`,
      params: [
        prefixedId('lst'),
        item.slug,
        item.zhName,
        item.icon,
        item.tone,
        item.kind,
        item.description,
        item.isStarter ? 1 : 0,
        item.aiHidden ? 1 : 0,
        initialRank(i),
        now,
        now,
      ] as Array<string | number | null>,
    })),
  ];

  await db.batch(SCHEMA_STATEMENTS.map(sql => ({ sql })));

  // Additive schema evolution for existing SQLite / Cloudflare D1 databases
  const [listCols, itemColumns, briefingColumns, tokenColumns, legacyChannels] = await Promise.all([
    db.all<{ name: string }>('PRAGMA table_info(lists)'),
    db.all<{ name: string }>('PRAGMA table_info(items)'),
    db.all<{ name: string }>('PRAGMA table_info(briefing_deliveries)'),
    db.all<{ name: string }>('PRAGMA table_info(tokens)'),
    db.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='reminder_deliveries' AND NOT (${currentChannels})`),
  ]);
  const existingColNames = new Set(listCols.map((c) => c.name));
  const listAlters: Array<{ sql: string }> = [];
  if (!existingColNames.has('icon')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN icon TEXT NOT NULL DEFAULT 'folder'` });
  }
  if (!existingColNames.has('tone')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN tone TEXT NOT NULL DEFAULT 'ink'` });
  }
  if (!existingColNames.has('kind')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN kind TEXT NOT NULL DEFAULT 'area'` });
  }
  if (!existingColNames.has('description')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN description TEXT NOT NULL DEFAULT ''` });
  }
  if (!existingColNames.has('is_starter')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN is_starter INTEGER NOT NULL DEFAULT 0` });
  }
  if (!existingColNames.has('pinned')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0` });
  }
  if (!existingColNames.has('archived_at')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN archived_at TEXT` });
  }
  if (!existingColNames.has('authored_by')) {
    listAlters.push({ sql: `ALTER TABLE lists ADD COLUMN authored_by TEXT NOT NULL DEFAULT 'system'` });
  }
  if (!existingColNames.has('group_id')) {
    listAlters.push({ sql: 'ALTER TABLE lists ADD COLUMN group_id TEXT REFERENCES list_groups(id) ON DELETE SET NULL' });
  }
  if (!existingColNames.has('version')) {
    listAlters.push({ sql: 'ALTER TABLE lists ADD COLUMN version INTEGER NOT NULL DEFAULT 1' });
  }
  const itemCols = new Set(itemColumns.map(c => c.name));
  const itemAlters = [
    tierColumn,
    "remind_origin TEXT NOT NULL DEFAULT 'human' CHECK (remind_origin IN ('human','agent'))",
    'recurrence_rule TEXT',
    'recurrence_series_id TEXT',
    'recurrence_seq INTEGER',
    'schedule_json TEXT',
  ].filter(def => !itemCols.has(def.split(' ')[0]!)).map(def => ({ sql: `ALTER TABLE items ADD COLUMN ${def}` }));
  const briefingAlters = briefingColumns.some(col => col.name === 'carry_items_json') ? [] :
    [{ sql: 'ALTER TABLE briefing_deliveries ADD COLUMN carry_items_json TEXT' }];
  const tokenAlters = tokenColumns.some(col => col.name === 'direct_full') ? [] :
    [{ sql: 'ALTER TABLE tokens ADD COLUMN direct_full INTEGER NOT NULL DEFAULT 0 CHECK (direct_full IN (0,1))' }];
  for (const alter of [...listAlters, ...itemAlters, ...briefingAlters, ...tokenAlters]) {
    try {
      await db.run(alter.sql);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }

  const zone = await db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key='timezone'");
  await refreshItemIndex(db, zone ? JSON.parse(zone.value_json) : 'Asia/Shanghai');

  // Idempotent starter seed & metadata backfill (only updates untouched system-authored starter rows)
  const backfillStatements: Array<{ sql: string; params: Array<string | number | null> }> =
    LIST_DEFAULT_SLUGS.map((item) => ({
      sql: `UPDATE lists
            SET icon = CASE WHEN icon = 'folder' THEN ?1 ELSE icon END,
                tone = CASE WHEN tone = 'ink' THEN ?2 ELSE tone END,
                kind = CASE WHEN kind = 'area' THEN ?3 ELSE kind END,
                description = CASE WHEN description = '' THEN ?4 ELSE description END,
                is_starter = ?5,
                name = CASE WHEN name = ?6 THEN ?7 ELSE name END
            WHERE slug = ?8 AND authored_by = 'system'`,
      params: [
        item.icon,
        item.tone,
        item.kind,
        item.description,
        item.isStarter ? 1 : 0,
        item.name,
        item.zhName,
        item.slug,
      ] as Array<string | number | null>,
    }));

  await db.batch([
    { sql: 'CREATE INDEX IF NOT EXISTS idx_lists_group_rank ON lists(group_id, sort_rank)' },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_groups_rank ON list_groups(sort_rank)' },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_items_deadline ON items(hard_deadline_at) WHERE hard_deadline_at IS NOT NULL' },
    { sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_items_recurrence_series_seq
            ON items(recurrence_series_id, recurrence_seq) WHERE recurrence_series_id IS NOT NULL` },
    // SQLite cannot alter CHECK constraints. Copy every delivery and replace its triggers in one atomic batch.
    ...(legacyChannels ? [
      { sql: 'DROP TRIGGER IF EXISTS trg_cancel_telegram_update' },
      { sql: 'DROP TRIGGER IF EXISTS trg_cancel_reminder_update' },
      { sql: 'DROP TRIGGER IF EXISTS trg_cancel_reminder_delete' },
      { sql: 'ALTER TABLE reminder_deliveries RENAME TO legacy_reminder_deliveries' },
      { sql: reminderTable },
      { sql: `INSERT INTO reminder_deliveries
          SELECT id,item_id,remind_at,channel,state,lease_until,attempts,external_message_id,last_error,created_at,updated_at
          FROM legacy_reminder_deliveries` },
      { sql: 'DROP TABLE legacy_reminder_deliveries' },
    ] : []),
    // Cancel outstanding sends in the item transaction, including leases held by another worker.
    { sql: `CREATE TRIGGER IF NOT EXISTS trg_cancel_telegram_update
            AFTER UPDATE OF visibility, list_slug, remind_tier ON items
            WHEN OLD.remind_at IS NOT NULL AND
              (${cancelTelegram} OR (OLD.remind_tier='alarm' AND NEW.remind_tier='standard'))
            BEGIN
              UPDATE reminder_deliveries SET state='cancelled', lease_until=NULL,
                updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE item_id=OLD.id AND remind_at=OLD.remind_at AND state IN ('pending','claimed','failed','acked')
                AND (channel='telegram_nudge' OR (channel='telegram' AND (${cancelTelegram})));
            END` },
    ...['UPDATE OF remind_at, status', 'DELETE'].map(event => ({
      sql: `CREATE TRIGGER IF NOT EXISTS trg_cancel_reminder_${event === 'DELETE' ? 'delete' : 'update'}
            AFTER ${event} ON items
            WHEN OLD.remind_at IS NOT NULL ${event === 'DELETE' ? '' : `AND
              (NEW.remind_at IS NOT OLD.remind_at OR NEW.status IN ('done','wont_do','archived'))`}
            BEGIN
              UPDATE reminder_deliveries SET state = 'cancelled', lease_until = NULL,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                WHERE item_id = OLD.id AND remind_at = OLD.remind_at
                  AND state IN ('pending','claimed','failed','acked');
              DELETE FROM device_reminder_acks WHERE item_id = OLD.id AND remind_at = OLD.remind_at;
            END`,
    })),
    ...seedStatements, ...backfillStatements,
    usePragma ? { sql: `PRAGMA user_version = ${SCHEMA_VERSION}` } : {
      sql: `INSERT INTO settings(key,value_json,updated_at) VALUES('schema_version',?1,?2)
            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
      params: [String(SCHEMA_VERSION), now],
    },
  ]);
}
