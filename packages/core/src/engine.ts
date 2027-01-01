import { itemIndexText, refreshItemIndex } from './db/item-index.js';
import type { SqlAdapter, SqlParam, SqlStatement } from './db/adapter.js';
import { agenda, billingSummary, dateWindow, todaySections } from './forecast.js';
import {
  nextOccurrence, todayStartMs, localDate, localTime, daysBetween, shiftDate, scheduledReminder, atLocalTime,
  deadlineDate, instantDate, seriesSchedule, validInstant, renewalSchedule,
} from './calendar.js';
import type { BlobArchiveAdapter, ByteRange } from './archive/adapter.js';
import { NoopArchiveAdapter } from './archive/adapter.js';
import {
  assertAnyReadScope,
  assertHumanOnly,
  assertRealtimeOwner,
  assertScope,
  enforceAgentWriteGuard,
  isOwnerPrincipal,
  OWNER_PRINCIPAL,
  updateCapabilityToken,
} from './auth.js';
import {
  buildSafeFtsQuery,
  computeRecallScore,
  extractSoftTimeWindow,
  tokenizeForFts,
} from './cjk-search.js';
import {
  decryptBackupEnvelope,
  decryptBinaryBlob,
  decryptField,
  encryptBackupEnvelope,
  encryptBinaryBlob,
  encryptField,
  isEncryptedValue,
  sha256Hex,
  type EncryptedBackupEnvelope,
} from './crypto.js';
import { HlcClock, initialRank, prefixedId, rankAfter } from './ids.js';
import {
  AddStepInputSchema,
  ItemBillingSchema, ItemScheduleSchema, WindowDaysSchema, ItemFiltersSchema, RenewItemInputSchema,
  ListGroupInputSchema, UpdateGroupInputSchema, ReorderListsInputSchema,
  type ListGroup, type ItemBilling, type ItemFilters, type RenewItemInput,
  AnnotateItemInputSchema,
  CaptureAppendInputSchema,
  CreateItemInputSchema,
  CreateListInputSchema,
  CreateProposalInputSchema,
  FolioError,
  MergeListInputSchema,
  ToggleStepInputSchema,
  TriageCaptureInputSchema,
  UpdateItemInputSchema,
  UpdateListInputSchema,
  UpdateSettingsInputSchema, RHYTHM_DEFAULTS, RHYTHM_KEYS,
  type AgentAnnotation,
  type AgentRunSummary,
  type AttachmentKind,
  type AttachmentRecord,
  type AuditEvent,
  type AuthPrincipal,
  type ChangeProposal,
  type EnergyLevel,
  type FocusMode,
  type FolioItem,
  type Horizon,
  type ItemKind,
  type ItemStatus,
  type ListBucket,
  type ListIcon,
  type ListKind,
  type ListTone,
  type MicroStep,
  type ProposalOperation,
  type RawCapture,
  type ResurfaceBrief,
  type TriageState,
  type Visibility,
  type WorkspaceSettings,
} from './types.js';

export type WorkspaceSnapshot = NonNullable<Awaited<ReturnType<FolioEngine['getWorkspaceSnapshot']>>['snapshot']>;
export type Agenda = Awaited<ReturnType<FolioEngine['queryAgenda']>>;
export type BillingSummary = Awaited<ReturnType<FolioEngine['getBillingSummary']>>;

export interface FolioEngineOptions {
  db: SqlAdapter;
  archive?: BlobArchiveAdapter;
  encryptionKey?: string | null;
  nodeId?: string;
  onSyncEvent?: (payload: { rev: number; actor: string; summary: string; entityType: string; entityId: string }) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export type ReminderChange = {
  messageIds: string[];
  reason: 'done' | 'snoozed' | 'cancelled' | 'schedule';
};

interface RawCaptureRow {
  id: string;
  receipt_no: number;
  kind: RawCapture['kind'];
  raw_text: string;
  polished_text: string | null;
  source_channel: string;
  source_context: string | null;
  source_uri: string | null;
  visibility: Visibility;
  encrypted: number;
  content_hash: string;
  archive_key: string | null;
  triage_state: TriageState;
  actor_id: string;
  idempotency_key: string;
  captured_at: string;
  created_at: string;
}

interface SettingRow {
  key: string;
  value_json: string;
}

interface BillingRow {
  item_id: string;
  payload: string;
  encrypted: number;
  updated_at: string;
}

function canReadBilling(principal: AuthPrincipal) {
  return isOwnerPrincipal(principal) || principal.scopes.has('billing:read');
}

function itemColumns(principal: AuthPrincipal) {
  return canReadBilling(principal) ? `items.*,
    (SELECT payload FROM item_billing WHERE item_id = items.id) AS billing_payload,
    (SELECT encrypted FROM item_billing WHERE item_id = items.id) AS billing_encrypted` : 'items.*';
}

const visibleSurface = "CASE WHEN schedule_json IS NOT NULL AND json_valid(schedule_json) THEN json_extract(schedule_json, '$.surfaceMode') IS NOT 'forecast_only' ELSE 1 END";
const activeStatus = "status IN ('inbox','open','active','blocked')";
const closedStatus = "status IN ('done','wont_do','archived')";
function conflict(message: string, httpStatus = 409) {
  return new FolioError({ message, type: httpStatus === 412 ? 'etag_mismatch' : 'conflict', httpStatus, exitCode: 5 });
}

// D1 commits a batch even when a conditional UPDATE matched zero rows. Force
// rollback on a failed compare-and-swap via the settings.value_json NOT NULL constraint.
// The guard never writes a row, including on failure.
const requireOneChange: SqlStatement = {
  sql: "INSERT INTO settings(key,value_json,updated_at) SELECT 'workspace_rev',NULL,'' WHERE changes() <> 1",
};

const PROPOSAL_FIELD_ZH: Record<string, string> = {
  title: '标题',
  bodyMd: '备注',
  firstStep: '第一步',
  horizon: '时段',
  listSlug: '清单',
  status: '状态',
  kind: '类型',
  hardDeadlineAt: '截止日期',
  remindAt: '提醒时间',
  remindTier: '提醒级别',
  snoozedUntil: '推迟到',
  recurrenceRule: '重复',
  schedule: '排期',
  energyLevel: '精力',
  effortMin: '耗时',
  tags: '标签',
  aiTags: '标签',
  visibility: '可见性',
  wontDoReason: '不做原因',
  waitingOn: '等待对象',
};

const PROPOSAL_ENUM_ZH: Record<string, Record<string, string>> = {
  horizon: { now: '现在', today: '今日', evening: '今晚', soon: '近期', someday: '以后', vault: '资料库' },
  status: { inbox: '收件箱', open: '待处理', active: '进行中', blocked: '受阻', done: '已完成', wont_do: '不做', archived: '已归档' },
  kind: { task: '任务', idea: '灵感', reference: '资料', waiting_for: '跟进', project: '项目' },
  energyLevel: { low: '低', medium: '中', high: '高' },
  visibility: { standard: '常规', private: '私密' },
  remindTier: { passive: '静默', standard: '常规', alarm: '闹钟' },
};

const WEEKDAY_ZH = ['', '一', '二', '三', '四', '五', '六', '日'];

function formatSummaryRecurrence(rule: string): string {
  if (rule === 'daily') return '每天';
  if (rule === 'weekdays') return '工作日';
  if (rule.startsWith('weekly:')) {
    const days = rule.slice(7).split(',').map((d) => WEEKDAY_ZH[Number(d)]).filter(Boolean);
    return days.length ? `每周${days.join('、')}` : '每周';
  }
  if (rule.startsWith('monthly:')) {
    const d = Number(rule.slice(8));
    return Number.isFinite(d) ? `每月 ${d} 日` : '每月';
  }
  if (rule.startsWith('every_months:')) {
    const [, n, d] = rule.split(':');
    const span = n === '3' ? '每季' : n === '6' ? '每半年' : `每 ${n} 月`;
    return `${span} ${Number(d)} 日`;
  }
  if (rule.startsWith('yearly:')) {
    const m = Number(rule.slice(7, 9));
    const d = Number(rule.slice(10));
    return `每年 ${m} 月 ${d} 日`;
  }
  if (rule.startsWith('after_done:')) {
    const n = Number(rule.slice(11));
    return Number.isFinite(n) ? `完成后隔 ${n} 天` : '完成后重复';
  }
  return rule;
}

function formatProposalValue(field: string, value: unknown, zone: string, listNames: Map<string, string>): string {
  if (value === null || value === undefined || value === '') return '空';
  if (value === '[private]') return '私密内容';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (field === 'schedule' && typeof value === 'object') {
    const s = value as { basis?: string; anchorDate?: string; leadDays?: number | null; reminderLocalTime?: string | null; surfaceMode?: string };
    if (s.surfaceMode === 'forecast_only') return '仅入账页';
    const basis = s.basis === 'reminder' ? '按提醒日' : '按截止日';
    const anchor = s.anchorDate ? ` ${s.anchorDate}` : '';
    const lead = s.leadDays && s.leadDays > 0 ? `提前 ${s.leadDays} 天` : '当天';
    const time = s.reminderLocalTime ? ` ${s.reminderLocalTime} 提醒` : '不设提醒';
    return `${basis}${anchor}，${lead}${time}`;
  }
  if (Array.isArray(value)) {
    return value.length ? value.map((v) => String(v)).join('、') : '空';
  }
  const str = String(value);
  if (PROPOSAL_ENUM_ZH[field]?.[str]) return PROPOSAL_ENUM_ZH[field]![str]!;
  if (field === 'listSlug') return listNames.get(str) ?? str;
  if (field === 'effortMin') return `${str} 分钟`;
  if (field === 'hardDeadlineAt') return str.slice(0, 10);
  if ((field === 'remindAt' || field === 'snoozedUntil') && validInstant(str)) {
    return `${localDate(zone, Date.parse(str))} ${localTime(zone, str)}`;
  }
  if (field === 'recurrenceRule') return formatSummaryRecurrence(str);
  if (field === 'bodyMd') {
    const oneLine = str.replace(/\s+/g, ' ').trim();
    return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine;
  }
  return str;
}

function formatProposalFieldDiff(
  field: string,
  oldVal: unknown,
  newVal: unknown,
  zone: string,
  listNames: Map<string, string>
): string {
  const label = PROPOSAL_FIELD_ZH[field] ?? field;
  const oldEmpty = oldVal === null || oldVal === undefined || oldVal === '';
  const newEmpty = newVal === null || newVal === undefined || newVal === '';
  if (newEmpty) return `清空${label}`;
  const newText = formatProposalValue(field, newVal, zone, listNames);
  if (oldEmpty) return `${label}设为 ${newText}`;
  const oldText = formatProposalValue(field, oldVal, zone, listNames);
  return field === 'title' ? `${label}「${oldText}」→「${newText}」` : `${label} ${oldText} → ${newText}`;
}

type UpdateResult = { mode: 'applied'; item: FolioItem; runId: string; cancelledTelegramMessageIds: string[]; nextOccurrenceItemId?: string }
  | { mode: 'proposed'; proposal: ChangeProposal };
type MutationStatement = SqlStatement & { committed?: (seq: number) => void };
type Prepared<T> = { statements: SqlStatement[]; finish: () => Promise<T> };

interface ItemRow {
  schedule_json: string | null;
  billing_payload?: string | null;
  billing_encrypted?: number;
  id: string;
  kind: ItemKind;
  title: string;
  body_md: string;
  ai_summary: string | null;
  first_step: string | null;
  status: ItemStatus;
  horizon: Horizon;
  list_slug: string;
  hard_deadline_at: string | null;
  remind_at: string | null;
  remind_origin: FolioItem['remindOrigin'];
  remind_tier: FolioItem['remindTier'];
  recurrence_rule: string | null;
  recurrence_series_id: string | null;
  recurrence_seq: number | null;
  snoozed_until: string | null;
  waiting_on: string | null;
  energy_level: EnergyLevel | null;
  effort_min: number | null;
  stance: FolioItem['stance'];
  confidence: number | null;
  visibility: Visibility;
  encrypted: number;
  tags_json: string;
  ai_tags_json: string;
  contexts_json: string;
  source_capture_id: string | null;
  source_quote: string | null;
  source_span_start: number | null;
  source_span_end: number | null;
  authored_by: 'human' | 'agent';
  sort_rank: string;
  version: number;
  etag: string;
  rollover_count: number;
  wont_do_reason: string | null;
  created_by_actor_id: string;
  created_at: string;
  moved_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface StepRow {
  id: string;
  item_id: string;
  title: string;
  is_done: number;
  is_starter: number;
  effort_min: number | null;
  sort_rank: string;
  acceptance_state: MicroStep['acceptanceState'];
  authored_by: 'human' | 'agent';
  created_by_actor_id: string;
  created_at: string;
  updated_at: string;
}

interface AnnotationRow {
  id: string;
  target_type: 'capture' | 'item';
  target_id: string;
  kind: AgentAnnotation['kind'];
  content: string;
  meta_json: string;
  confidence: number | null;
  author_actor_id: string;
  run_id: string | null;
  status: AgentAnnotation['status'];
  created_at: string;
}

interface ProposalRow {
  id: string;
  run_id: string;
  actor_id: string;
  token_id: string | null;
  status: ChangeProposal['status'];
  server_diff_summary: string;
  agent_reason: string | null;
  operations_json: string;
  created_at: string;
  resolved_at: string | null;
}

interface AuditRow {
  seq: number;
  event_id: string;
  run_id: string | null;
  hlc: string;
  actor_id: string;
  actor_name?: string;
  actor_kind?: AuditEvent['actorKind'];
  token_id: string | null;
  entity_type: AuditEvent['entityType'];
  entity_id: string;
  op: string;
  before_json: string | null;
  after_json: string;
  reason: string | null;
  reverts_run_id: string | null;
  created_at: string;
}

interface ListRow {
  group_id: string | null;
  version: number;
  id: string;
  slug: string;
  name: string;
  icon: string;
  tone: string;
  kind: string;
  description: string;
  is_starter: number;
  pinned: number;
  ai_hidden: number;
  archived_at: string | null;
  authored_by: string;
  sort_rank: string;
  created_at: string;
  updated_at: string;
}

interface AttachmentRow {
  id: string;
  capture_id: string | null;
  item_id: string | null;
  filename: string;
  mime_type: string;
  kind: string;
  size_bytes: number;
  sha256: string;
  storage_key: string;
  visibility: string;
  encrypted: number;
  duration_ms: number | null;
  transcript: string | null;
  actor_id: string;
  created_at: string;
}

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MiB cap (Worker-safe for AES-GCM binary encryption)

const DAY_MS = 86_400_000;

function computeDwellDays(createdAtIso: string, nowMs = Date.now()): number {
  const ts = Date.parse(createdAtIso);
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, Math.floor((nowMs - ts) / DAY_MS));
}

function makeEtag(id: string, version: number): string {
  return `"${id}:v${version}"`;
}

function normalizeEtag(etag: string): string {
  return etag.trim().replace(/^W\//i, '');
}

function sanitizeLimit(raw: number | undefined, defaultVal: number, maxVal: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return defaultVal;
  return Math.max(1, Math.min(maxVal, Math.floor(raw)));
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

export class FolioEngine {
  onReminderChange?: (change: ReminderChange) => Promise<void>;
  readonly db: SqlAdapter;
  readonly archive: BlobArchiveAdapter;
  private readonly encryptionKey: string | null;
  private readonly clock: HlcClock;
  private readonly onSyncEvent?: FolioEngineOptions['onSyncEvent'];
  private readonly waitUntil?: FolioEngineOptions['waitUntil'];

  constructor(opts: FolioEngineOptions) {
    this.db = opts.db;
    this.archive = opts.archive ?? new NoopArchiveAdapter();
    this.encryptionKey = opts.encryptionKey?.trim() || null;
    this.clock = new HlcClock(opts.nodeId ?? 'hub0');
    this.onSyncEvent = opts.onSyncEvent;
    this.waitUntil = opts.waitUntil;
  }

  /**
   * Offloads non-blocking side effects (like R2 archive/mirror replication) to Cloudflare Worker's
   * `ctx.waitUntil` in production, while running synchronously when `waitUntil` is absent (tests/CLI).
   */
  private runSideEffect(work: () => Promise<void>): Promise<void> {
    if (this.waitUntil) {
      this.waitUntil(work().catch(() => {}));
      return Promise.resolve();
    }
    return work();
  }

  private async getHiddenListSlugs(): Promise<Set<string>> {
    const rows = await this.db.all<{ slug: string }>(`SELECT slug FROM lists WHERE ai_hidden = 1`);
    return new Set(rows.map((r) => r.slug));
  }

  private assertNotProposeOnly(principal: AuthPrincipal, action: string): void {
    if (!isOwnerPrincipal(principal) && principal.writeMode === 'propose_only') {
      throw new FolioError({
        message: `Token writeMode is 'propose_only'; direct '${action}' is blocked. Submit a ChangeProposal instead.`,
        type: 'propose_only_token',
        httpStatus: 403,
        exitCode: 4,
        suggestions: ['Use propose_changes (POST /api/v1/proposals) so the owner can review and approve.'],
      });
    }
  }

  private async assertRunIdOwnership(principal: AuthPrincipal, runId: string | undefined): Promise<void> {
    if (!runId || isOwnerPrincipal(principal)) return;
    const existing = await this.db.get<{ token_id: string | null; actor_id: string }>(
      `SELECT token_id, actor_id FROM audit_events WHERE run_id = ?1 LIMIT 1`,
      [runId]
    );
    if (existing && (existing.token_id !== principal.tokenId || existing.actor_id !== principal.actorId)) {
      throw new FolioError({
        message: `Run ID '${runId}' belongs to another actor and cannot be appended to.`,
        type: 'forbidden_run_id',
        httpStatus: 403,
        exitCode: 4,
      });
    }
  }

  private async assertListAccessible(principal: AuthPrincipal, listSlug: string): Promise<{ aiHidden: boolean }> {
    const row = await this.db.get<ListRow>(`SELECT * FROM lists WHERE slug = ?1`, [listSlug]);
    if (!row) throw new FolioError({ message: 'List not found.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    const aiHidden = row.ai_hidden === 1;
    if (!isOwnerPrincipal(principal)) {
      if (aiHidden) {
        // Deliberately return not_found so private lists are completely invisible to non-owner tokens
        throw new FolioError({
          message: `List '${listSlug}' not found.`,
          type: 'not_found',
          httpStatus: 404,
          exitCode: 3,
        });
      }
      if (principal.allowedLists.size > 0 && !principal.allowedLists.has(listSlug)) {
        throw new FolioError({
          message: `Token is not authorized for list '${listSlug}'.`,
          type: 'list_not_allowed',
          httpStatus: 403,
          exitCode: 4,
        });
      }
    }
    return { aiHidden };
  }

  private requireEncryptionKey(): string {
    if (!this.encryptionKey) {
      throw new FolioError({
        message: 'FOLIO_ENCRYPTION_KEY is required for private records and billing data.',
        type: 'encryption_key_missing',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    return this.encryptionKey;
  }

  private assertPrivateEncryptionAvailable(visibility: Visibility): void {
    if (visibility === 'private') this.requireEncryptionKey();
  }

  private async maybeEncrypt(text: string, aad: string, shouldEncrypt: boolean): Promise<{ value: string; encrypted: boolean }> {
    if (!shouldEncrypt) {
      return { value: text, encrypted: false };
    }
    return { value: await encryptField(this.requireEncryptionKey(), text, aad), encrypted: true };
  }

  private async maybeDecrypt(text: string, aad: string, isRowEncrypted: boolean): Promise<string> {
    if (!isRowEncrypted || !isEncryptedValue(text)) return text;
    if (!this.encryptionKey) {
      return '[Encrypted — FOLIO_ENCRYPTION_KEY required to decrypt]';
    }
    return decryptField(this.encryptionKey, text, aad);
  }

  private async hydrateCapture(row: RawCaptureRow): Promise<RawCapture> {
    const isEnc = row.encrypted === 1;
    const rawText = await this.maybeDecrypt(row.raw_text, `capture:${row.id}:raw_text`, isEnc);
    const polishedText = row.polished_text
      ? await this.maybeDecrypt(row.polished_text, `capture:${row.id}:polished_text`, isEnc)
      : null;
    return {
      id: row.id,
      receiptNo: row.receipt_no,
      kind: row.kind,
      rawText,
      polishedText,
      sourceChannel: row.source_channel,
      sourceContext: row.source_context,
      sourceUri: row.source_uri,
      visibility: row.visibility,
      encrypted: isEnc,
      contentHash: row.content_hash,
      archiveKey: row.archive_key,
      triageState: row.triage_state,
      actorId: row.actor_id,
      idempotencyKey: row.idempotency_key,
      capturedAt: row.captured_at,
      createdAt: row.created_at,
    };
  }

  private async readBilling(id: string, payload: string, encrypted: number) {
    const json = encrypted ? await decryptField(this.requireEncryptionKey(), payload, `item:${id}:billing:v1`) : payload;
    return ItemBillingSchema.parse(JSON.parse(json));
  }

  private async billingWrite(id: string, billing: ItemBilling | null, now: string): Promise<SqlStatement> {
    const key = this.requireEncryptionKey();
    if (!billing) return { sql: 'DELETE FROM item_billing WHERE item_id = ?1', params: [id] };
    const payload = await encryptField(key, JSON.stringify(billing), `item:${id}:billing:v1`);
    return {
      sql: `INSERT INTO item_billing(item_id,payload,encrypted,updated_at) VALUES(?1,?2,?3,?4)
            ON CONFLICT(item_id) DO UPDATE SET payload=excluded.payload, encrypted=excluded.encrypted, updated_at=excluded.updated_at`,
      params: [id, payload, 1, now],
    };
  }

  private parseStoredSchedule(raw: string | null): FolioItem['schedule'] {
    if (!raw) return null;
    try {
      const parsed = ItemScheduleSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private safeScheduleJson(schedule: FolioItem['schedule']): string | null {
    if (!schedule) return null;
    const parsed = ItemScheduleSchema.safeParse(schedule);
    return parsed.success ? JSON.stringify(parsed.data) : null;
  }

  private async hydrateItem(row: ItemRow, includeChildren: boolean | {
    steps: StepRow[]; annotations: AnnotationRow[];
  } = false, now = Date.now()): Promise<FolioItem> {
    const isEnc = row.encrypted === 1;
    const title = await this.maybeDecrypt(row.title, `item:${row.id}:title`, isEnc);
    const bodyMd = await this.maybeDecrypt(row.body_md, `item:${row.id}:body_md`, isEnc);
    const aiSummary = row.ai_summary ? await this.maybeDecrypt(row.ai_summary, `item:${row.id}:ai_summary`, isEnc) : null;
    const firstStep = row.first_step ? await this.maybeDecrypt(row.first_step, `item:${row.id}:first_step`, isEnc) : null;
    const sourceQuote = row.source_quote
      ? await this.maybeDecrypt(row.source_quote, `item:${row.id}:source_quote`, isEnc)
      : null;

    const item: FolioItem = {
      id: row.id,
      kind: row.kind,
      title,
      bodyMd,
      aiSummary,
      firstStep,
      status: row.status,
      horizon: row.horizon,
      listSlug: row.list_slug,
      hardDeadlineAt: row.hard_deadline_at,
      schedule: this.parseStoredSchedule(row.schedule_json),
      ...(row.billing_payload ? { billing: await this.readBilling(row.id, row.billing_payload, row.billing_encrypted!) } : {}),
      remindAt: row.remind_at,
      remindTier: row.remind_tier, remindOrigin: row.remind_origin,
      recurrenceRule: row.recurrence_rule,
      recurrenceSeriesId: row.recurrence_series_id,
      recurrenceSeq: row.recurrence_seq,
      snoozedUntil: row.snoozed_until,
      waitingOn: row.waiting_on,
      energyLevel: row.energy_level,
      effortMin: row.effort_min,
      stance: row.stance,
      confidence: row.confidence,
      visibility: row.visibility,
      encrypted: isEnc,
      tags: JSON.parse(row.tags_json) as string[],
      aiTags: JSON.parse(row.ai_tags_json) as string[],
      contexts: JSON.parse(row.contexts_json) as string[],
      sourceCaptureId: row.source_capture_id,
      sourceQuote,
      sourceSpanStart: row.source_span_start,
      sourceSpanEnd: row.source_span_end,
      authoredBy: row.authored_by,
      sortRank: row.sort_rank,
      version: row.version,
      etag: row.etag,
      rolloverCount: row.rollover_count,
      dwellDays: computeDwellDays(row.created_at, now),
      wontDoReason: row.wont_do_reason,
      createdByActorId: row.created_by_actor_id,
      createdAt: row.created_at,
      movedAt: row.moved_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };

    if (includeChildren) {
      const stepRows = includeChildren === true ? await this.db.all<StepRow>(
        `SELECT * FROM steps WHERE item_id = ?1 ORDER BY sort_rank ASC, created_at ASC`,
        [row.id]
      ) : includeChildren.steps;
      item.steps = await Promise.all(
        stepRows.map(async (s) => ({
          id: s.id,
          itemId: s.item_id,
          title: await this.maybeDecrypt(s.title, `step:${s.id}:title`, isEnc),
          isDone: s.is_done === 1,
          isStarter: s.is_starter === 1,
          effortMin: s.effort_min,
          sortRank: s.sort_rank,
          acceptanceState: s.acceptance_state,
          authoredBy: s.authored_by,
          createdByActorId: s.created_by_actor_id,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
        }))
      );

      const annRows = includeChildren === true ? await this.db.all<AnnotationRow>(
        `SELECT * FROM annotations WHERE target_type = 'item' AND target_id = ?1 ORDER BY created_at DESC`,
        [row.id]
      ) : includeChildren.annotations;
      item.annotations = await Promise.all(
        annRows.map(async (a) => ({
          id: a.id,
          targetType: a.target_type,
          targetId: a.target_id,
          kind: a.kind,
          content: await this.maybeDecrypt(a.content, `annotation:${a.id}:content`, isEnc),
          meta: JSON.parse(a.meta_json) as Record<string, unknown>,
          confidence: a.confidence,
          authorActorId: a.author_actor_id,
          runId: a.run_id,
          status: a.status,
          createdAt: a.created_at,
        }))
      );
    }

    return item;
  }

  private async indexFtsDocument(opts: Parameters<FolioEngine['ftsStatements']>[0]) {
    await this.db.batch(this.ftsStatements(opts));
  }

  private ftsStatements(opts: {
    docId: string;
    entityType: 'capture' | 'item';
    entityId: string;
    visibility: Visibility;
    listSlug: string;
    createdAt: string;
    plainTexts: string[];
  }): SqlStatement[] {
    const statements: SqlStatement[] = [{ sql: 'DELETE FROM search_fts WHERE doc_id = ?1', params: [opts.docId] }];
    // Security invariant: NEVER store private plaintext tokens inside unencrypted FTS index!
    if (opts.visibility === 'private') return statements;
    const tokens = tokenizeForFts(opts.plainTexts.filter(Boolean).join(' '));
    if (tokens) statements.push({
      sql: `INSERT INTO search_fts (doc_id, entity_type, entity_id, visibility, list_slug, created_at, tokens)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      params: [opts.docId, opts.entityType, opts.entityId, opts.visibility, opts.listSlug, opts.createdAt, tokens],
    });
    return statements;
  }

  private async recordAuditAndBumpRev(opts: Parameters<FolioEngine['prepareAudit']>[0]) {
    const statement = this.prepareAudit(opts);
    const { lastInsertRowid: seq } = await this.db.run(statement.sql, statement.params);
    statement.committed?.(seq);
    return { seq, rev: seq };
  }

  private prepareAudit(opts: {
    principal: AuthPrincipal;
    runId?: string | null;
    entityType: AuditEvent['entityType'];
    entityId: string;
    op: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
    reason?: string | null;
    revertsRunId?: string | null;
    summary?: string;
  }): MutationStatement {
    const now = new Date().toISOString();
    const hlc = this.clock.next();
    const eventId = prefixedId('evt');

    return {
      sql: `INSERT INTO audit_events (
        event_id, run_id, hlc, actor_id, token_id, entity_type, entity_id,
        op, before_json, after_json, reason, reverts_run_id, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
      params: [eventId, opts.runId ?? null, hlc, opts.principal.actorId, opts.principal.tokenId,
        opts.entityType, opts.entityId, opts.op, opts.before ? JSON.stringify(opts.before) : null,
        JSON.stringify(opts.after), opts.reason ?? null, opts.revertsRunId ?? null, now],
      committed: seq => this.onSyncEvent?.({
        rev: seq, actor: opts.principal.displayName, summary: opts.summary ?? `${opts.op} (${opts.entityId})`,
        entityType: opts.entityType, entityId: opts.entityId,
      }),
    };
  }

  private async mirrorItemToArchive(item: FolioItem): Promise<void> {
    if (this.archive.backendName === 'none') return;
    // Never write plaintext private items to Markdown mirror
    if (item.visibility === 'private') return;
    const frontmatter = [
      '---',
      `id: ${item.id}`,
      `kind: ${item.kind}`,
      `status: ${item.status}`,
      `horizon: ${item.horizon}`,
      `list: ${item.listSlug}`,
      `created_at: ${item.createdAt}`,
      `updated_at: ${item.updatedAt}`,
      item.sourceCaptureId ? `source_capture_id: ${item.sourceCaptureId}` : null,
      item.tags.length > 0 ? `tags: [${item.tags.join(', ')}]` : null,
      item.aiTags.length > 0 ? `ai_tags: [${item.aiTags.join(', ')}]` : null,
      '---',
      '',
      `# ${item.title}`,
      '',
      item.firstStep ? `> First 2-min step: ${item.firstStep}\n` : '',
      item.bodyMd || '',
      item.aiSummary ? `\n## Agent Notes\n${item.aiSummary}\n` : '',
      item.sourceQuote ? `\n## Source Excerpt\n> ${item.sourceQuote}\n` : '',
    ]
      .filter((x) => x !== null)
      .join('\n');

    await this.runSideEffect(async () => {
      await this.archive
        .put(`mirror/items/${item.horizon}/${item.id}.md`, frontmatter, { contentType: 'text/markdown; charset=utf-8' })
        .catch(() => {
          // Non-fatal mirror write; DB remains authoritative
        });
    });
  }

  // ==================== SETTINGS & LISTS ====================

  async updateToken(principal: AuthPrincipal, tokenId: string, patch: unknown) {
    const record = await updateCapabilityToken(this.db, tokenId, patch, principal);
    // Runs display the current actor name, even for historical events.
    await this.recordAuditAndBumpRev({
      principal, entityType: 'token', entityId: record.id, op: 'token.update',
      before: null, after: { name: record.name },
    });
    return record;
  }

  async getSettings(): Promise<WorkspaceSettings> {
    const rows = await this.db.all<{ key: string; value_json: string }>(`SELECT key, value_json FROM settings`);
    return this.parseSettings(rows).settings;
  }

  private parseSettings(rows: SettingRow[]) {
    const map = new Map(rows.map((r) => [r.key, JSON.parse(r.value_json) as unknown]));
    const settings: WorkspaceSettings = {
      ...RHYTHM_DEFAULTS,
      ...UpdateSettingsInputSchema.parse(Object.fromEntries(
        Object.entries(RHYTHM_KEYS).filter(([, column]) => map.has(column)).map(([key, column]) => [key, map.get(column)]),
      )),
      agentWritesEnabled: Boolean(map.get('agent_writes_enabled') ?? true),
      timezone: String(map.get('timezone') ?? 'Asia/Shanghai'),
      todayCapacityLimit: Number(map.get('today_capacity_limit') ?? 5),
      focusMode: (map.get('focus_mode') as FocusMode) ?? 'standard',
      staleDaysThreshold: Number(map.get('stale_days_threshold') ?? 4),
      encryptionEnabled: Boolean(this.encryptionKey),
      r2ArchiveConfigured: this.archive.backendName !== 'none',
    };
    return { settings, rev: Number(map.get('workspace_rev') ?? 0) };
  }

  private snapshotVersionRows() {
    return this.db.all<SettingRow>("SELECT key, value_json FROM settings WHERE key IN ('workspace_rev','timezone','day_start_time')");
  }

  async getSnapshotEtag(principal: AuthPrincipal, state?: { rev: number; settings: WorkspaceSettings; workspaceDate?: string }, now = Date.now()): Promise<string> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read']);
    const { rev, settings } = state ?? this.parseSettings(await this.snapshotVersionRows());
    const date = state?.workspaceDate ?? localDate(settings.timezone, now);
    const opened = now >= Date.parse(atLocalTime(date, settings.timezone, settings.dayStartTime));
    // Runs and proposals can differ even between tokens with identical grants.
    const scope = await sha256Hex(JSON.stringify([
      '2.1', isOwnerPrincipal(principal), principal.tokenId, [...principal.scopes].sort(), [...principal.allowedLists].sort(),
      settings.timezone, opened, settings.encryptionEnabled, settings.r2ArchiveConfigured,
    ]));
    return `"snap:${rev}:${date}:${scope.slice(0, 32)}"`;
  }

  async getCurrentRev(): Promise<number> {
    const row = await this.db.get<{ value_json: string }>(`SELECT value_json FROM settings WHERE key = 'workspace_rev'`);
    return row ? Number(JSON.parse(row.value_json)) : 0;
  }

  async updateSettings(
    principal: AuthPrincipal,
    rawPatch: unknown
  ): Promise<WorkspaceSettings> {
    assertHumanOnly(principal, 'settings:admin');
    const patch = UpdateSettingsInputSchema.parse(rawPatch);
    const before = await this.getSettings();
    const now = new Date().toISOString();
    const updates: Array<[string, unknown]> = [];
    if (typeof patch.agentWritesEnabled === 'boolean') updates.push(['agent_writes_enabled', patch.agentWritesEnabled]);
    if (typeof patch.todayCapacityLimit === 'number') {
      updates.push(['today_capacity_limit', Math.max(1, Math.min(20, Math.round(patch.todayCapacityLimit)))]);
    }
    if (patch.focusMode) updates.push(['focus_mode', patch.focusMode]);
    if (patch.timezone) updates.push(['timezone', patch.timezone]);
    for (const key of Object.keys(RHYTHM_KEYS) as (keyof typeof RHYTHM_KEYS)[]) {
      if (patch[key] !== undefined) updates.push([RHYTHM_KEYS[key], patch[key]]);
    }
    if (typeof patch.staleDaysThreshold === 'number') {
      updates.push(['stale_days_threshold', Math.max(1, Math.min(60, Math.round(patch.staleDaysThreshold)))]);
    }

    for (const [k, v] of updates) {
      await this.db.run(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        [k, JSON.stringify(v), now]
      );
    }

    const after = await this.getSettings();
    if (after.timezone !== before.timezone) await refreshItemIndex(this.db, after.timezone, true);
    await this.recordAuditAndBumpRev({
      principal,
      entityType: 'setting',
      entityId: 'workspace',
      op: 'settings.update',
      before: before as unknown as Record<string, unknown>,
      after: after as unknown as Record<string, unknown>,
      summary: 'Updated workspace settings',
    });
    return after;
  }

  private hydrateList(r: ListRow, itemCount?: number): ListBucket {
    return {
      id: r.id,
      slug: r.slug,
      groupId: r.group_id,
      version: r.version,
      name: r.name,
      icon: (r.icon || 'folder') as ListIcon,
      tone: (r.tone || 'ink') as ListTone,
      kind: (r.kind || 'area') as ListKind,
      description: r.description ?? '',
      isStarter: r.is_starter === 1,
      pinned: r.pinned === 1,
      aiHidden: r.ai_hidden === 1,
      archivedAt: r.archived_at ?? null,
      authoredBy: (r.authored_by === 'human' || r.authored_by === 'agent' ? r.authored_by : 'system'),
      sortRank: r.sort_rank,
      ...(itemCount !== undefined ? { itemCount } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private async assertCanManageLists(principal: AuthPrincipal): Promise<void> {
    if (isOwnerPrincipal(principal)) return;
    assertScope(principal, 'lists:manage');
    if (principal.writeMode === 'read_only') {
      throw new FolioError({
        message: 'Read-only tokens cannot modify lists.',
        type: 'read_only_token',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    this.assertNotProposeOnly(principal, 'lists:manage');
    if (principal.allowedLists.size > 0) {
      throw new FolioError({
        message: 'Tokens restricted to specific lists cannot manage workspace-wide groups.',
        type: 'list_scope_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    await enforceAgentWriteGuard(this.db, principal, 1);
  }

  private async guardedBatch(statements: MutationStatement[]) {
    try {
      const results = await this.db.batch(statements);
      statements.forEach((stmt, index) => stmt.committed?.(results[index]!.lastInsertRowid));
    } catch (err) {
      if (/NOT NULL constraint failed: settings.value_json/i.test(String(err))) {
        throw conflict('Concurrent change detected. Refresh the affected records.', 412);
      }
      throw err;
    }
  }

  async listGroups(principal: AuthPrincipal): Promise<ListGroup[]> {
    assertAnyReadScope(principal, ['lists:manage', 'tasks:read', 'inbox:read']);
    const params: SqlParam[] = [];
    let where = '';
    if (!isOwnerPrincipal(principal)) {
      const allowed = principal.allowedLists.size > 0;
      if (allowed) params.push(JSON.stringify([...principal.allowedLists]));
      where = `WHERE EXISTS (SELECT 1 FROM lists WHERE group_id=g.id AND ai_hidden=0
          ${allowed ? 'AND slug IN (SELECT value FROM json_each(?1))' : ''})
          ${!allowed && principal.scopes.has('lists:manage') ? 'OR NOT EXISTS (SELECT 1 FROM lists WHERE group_id=g.id)' : ''}`;
    }
    return this.db.all<ListGroup>(`SELECT id,name,sort_rank AS sortRank,version,created_at AS createdAt,updated_at AS updatedAt
      FROM list_groups g ${where} ORDER BY sort_rank,id`, params);
  }

  private async requireGroup(principal: AuthPrincipal, id: string) {
    const group = (await this.listGroups(principal)).find(g => g.id === id);
    if (!group || (!isOwnerPrincipal(principal) && await this.db.get(
      'SELECT 1 FROM lists WHERE group_id=?1 AND ai_hidden=1', [id]))) {
      throw new FolioError({ message: 'Group not found.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    return group;
  }

  async createListGroup(principal: AuthPrincipal, raw: unknown) {
    const { name } = ListGroupInputSchema.parse(raw);
    await this.assertCanManageLists(principal);
    const id = prefixedId('grp');
    const now = new Date().toISOString();
    const last = await this.db.get<{ sort_rank: string }>('SELECT sort_rank FROM list_groups ORDER BY sort_rank DESC LIMIT 1');
    await this.guardedBatch([{
      sql: 'INSERT INTO list_groups(id,name,sort_rank,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)',
      params: [id, name, rankAfter(last?.sort_rank), now],
    }, this.prepareAudit({ principal, entityType: 'list', entityId: id, op: 'group.create', before: null, after: { name } })]);
    return this.requireGroup(principal, id);
  }

  async updateListGroup(principal: AuthPrincipal, id: string, raw: unknown) {
    const input = UpdateGroupInputSchema.parse(raw);
    await this.assertCanManageLists(principal);
    const group = await this.requireGroup(principal, id);
    const name = input.name ?? group.name;
    await this.guardedBatch([{
      sql: 'UPDATE list_groups SET name=?1,version=version+1,updated_at=?2 WHERE id=?3 AND version=?4',
      params: [name, new Date().toISOString(), id, input.ifMatchVersion ?? group.version],
    }, requireOneChange, this.prepareAudit({ principal, entityType: 'list', entityId: id, op: 'group.update',
      before: { name: group.name }, after: { name } })]);
    return this.requireGroup(principal, id);
  }

  async deleteListGroup(principal: AuthPrincipal, id: string, dissolve = false) {
    await this.assertCanManageLists(principal);
    const group = await this.requireGroup(principal, id);
    if (!dissolve && await this.db.get('SELECT 1 FROM lists WHERE group_id=?1', [id])) {
      throw conflict('Group is not empty. Set dissolve=true to return lists to the root.');
    }
    const statements: SqlStatement[] = [];
    if (dissolve) statements.push({
      sql: `UPDATE lists SET group_id=NULL,version=version+1,updated_at=?1 WHERE group_id=?2
        ${isOwnerPrincipal(principal) ? '' : 'AND ai_hidden=0'}`, params: [new Date().toISOString(), id],
    });
    await this.guardedBatch([...statements, {
      sql: 'DELETE FROM list_groups WHERE id=?1 AND version=?2 AND NOT EXISTS (SELECT 1 FROM lists WHERE group_id=?1)',
      params: [id, group.version],
    }, requireOneChange, this.prepareAudit({ principal, entityType: 'list', entityId: id, op: 'group.delete',
      before: { name: group.name }, after: { dissolve } })]);
    return { deleted: true };
  }

  async reorderLists(principal: AuthPrincipal, raw: unknown) {
    const { orderedSlugs = [], orderedGroupIds = [], moves = [] } = ReorderListsInputSchema.parse(raw);
    await this.assertCanManageLists(principal);
    const lists = await this.listLists(principal, { includeArchived: true, includeCounts: false });
    const groups = await this.listGroups(principal);
    const bySlug = new Map(lists.map(l => [l.slug, l]));
    const byGroup = new Map(groups.map(g => [g.id, g]));
    const destinations = new Map(moves.map(m => [m.slug, m.groupId]));
    const slugs = new Set(orderedSlugs);
    const ids = new Set(orderedGroupIds);
    if (slugs.size !== orderedSlugs.length || ids.size !== orderedGroupIds.length || destinations.size !== moves.length ||
        !(slugs.size || ids.size || destinations.size)) throw conflict('Expected a non-empty order with unique identifiers.');
    for (const slug of [...slugs, ...destinations.keys()]) {
      const list = bySlug.get(slug);
      if (!list || list.kind === 'system' || slug === 'inbox' || slug === 'private') {
        throw conflict('Unknown or protected list.');
      }
    }
    const protectedGroups = isOwnerPrincipal(principal) ? new Set<string>() : new Set(
      (await this.db.all<{ group_id: string }>('SELECT DISTINCT group_id FROM lists WHERE ai_hidden=1 AND group_id IS NOT NULL'))
        .map(row => row.group_id));
    for (const id of new Set([...ids, ...destinations.values()])) {
      if (id !== null && (!byGroup.has(id) || protectedGroups.has(id))) throw conflict('Unknown or protected group.');
    }
    const now = new Date().toISOString();
    const statements: SqlStatement[] = [];
    // Partial orders permute only the selected positions, preserving unmentioned siblings.
    const positions = orderedSlugs.map(slug => bySlug.get(slug)!.sortRank).sort();
    const ranks = new Map(orderedSlugs.map((slug, index) => [slug, positions[index]!]));
    const groupRanks = orderedGroupIds.map(id => byGroup.get(id)!.sortRank).sort();
    for (const slug of new Set([...slugs, ...destinations.keys()])) {
      const list = bySlug.get(slug)!;
      statements.push({
        sql: 'UPDATE lists SET sort_rank=?1,group_id=?2,version=version+1,updated_at=?3 WHERE id=?4 AND version=?5',
        params: [ranks.get(slug) ?? list.sortRank, destinations.has(slug) ? destinations.get(slug)! : list.groupId,
          now, list.id, list.version],
      }, requireOneChange);
    }
    for (const [index, id] of orderedGroupIds.entries()) {
      statements.push({
        sql: 'UPDATE list_groups SET sort_rank=?1,version=version+1,updated_at=?2 WHERE id=?3 AND version=?4',
        params: [groupRanks[index]!, now, id, byGroup.get(id)!.version],
      }, requireOneChange);
    }
    const auditSlug = (slug: string) => bySlug.get(slug)!.aiHidden ? '[private]' : slug;
    statements.push(this.prepareAudit({ principal, entityType: 'list',
      entityId: orderedGroupIds[0] ?? bySlug.get(orderedSlugs[0] ?? moves[0]!.slug)!.id,
      op: 'group.reorder', before: null, after: {
        orderedSlugs: orderedSlugs.map(auditSlug), orderedGroupIds,
        moves: moves.map(move => ({ ...move, slug: auditSlug(move.slug) })),
      } }));
    await this.guardedBatch(statements);
    return { lists: await this.listLists(principal), groups: await this.listGroups(principal) };
  }

  async listLists(
    principal: AuthPrincipal,
    opts: { includeArchived?: boolean; includeCounts?: boolean } = {}
  ): Promise<ListBucket[]> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read', 'capture:read', 'lists:manage']);
    const isOwner = isOwnerPrincipal(principal);
    const includeArchived = Boolean(opts.includeArchived);
    const includeCounts = opts.includeCounts !== false;
    const [rows, counts] = await Promise.all([
      this.db.all<ListRow>(
        `SELECT * FROM lists
         ORDER BY CASE WHEN slug = 'inbox' THEN 0 WHEN ai_hidden = 1 THEN 2 ELSE 1 END ASC,
                  pinned DESC, sort_rank ASC, id ASC`),
      includeCounts ? this.db.all<{ list_slug: string; cnt: number }>(
        `SELECT list_slug, COUNT(*) AS cnt FROM items WHERE status NOT IN ('done','wont_do','archived')
         ${isOwner ? '' : "AND visibility = 'standard'"} GROUP BY list_slug`) : [],
    ]);
    const countMap = new Map(counts.map(row => [row.list_slug, Number(row.cnt)]));

    return rows
      .filter((r) => {
        if (!includeArchived && r.archived_at) return false;
        if (isOwner) return true;
        if (r.ai_hidden === 1) return false;
        if (principal.allowedLists.size > 0 && !principal.allowedLists.has(r.slug)) return false;
        return true;
      })
      .map((r) => this.hydrateList(r, includeCounts ? countMap.get(r.slug) ?? 0 : undefined));
  }

  async createList(
    principal: AuthPrincipal,
    rawInput: unknown
  ): Promise<{ list: ListBucket; runId: string }> {
    const isOwner = isOwnerPrincipal(principal);
    await this.assertCanManageLists(principal);
    const input = CreateListInputSchema.parse(rawInput);

    if (!isOwner && input.aiHidden) {
      throw new FolioError({
        message: 'Only the human owner can create private AI-hidden groups.',
        type: 'private_vault_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    if (!isOwner && input.kind === 'system') {
      throw new FolioError({
        message: 'Agent tokens cannot create system-anchored groups.',
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const rawSlugSource = input.slug?.trim() || input.name.trim();
    const asciiSlug = rawSlugSource
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    const cleanSlug =
      asciiSlug ||
      `grp-${prefixedId('g').slice(-8).toLowerCase()}`;

    if (cleanSlug === 'private' || cleanSlug === 'inbox') {
      throw new FolioError({
        message: `Slug '${cleanSlug}' is reserved for a system group.`,
        type: 'conflict',
        httpStatus: 409,
        exitCode: 5,
      });
    }

    const existing = await this.db.get<ListRow>(`SELECT * FROM lists WHERE slug = ?1`, [cleanSlug]);
    if (existing) {
      if (!isOwner && existing.ai_hidden === 1) {
        // Uniform conflict response so private custom list slugs are never revealed as an existence oracle
        throw new FolioError({
          message: `Group '${cleanSlug}' already exists.`,
          type: 'conflict',
          httpStatus: 409,
          exitCode: 5,
        });
      }
      throw new FolioError({
        message: existing.archived_at
          ? `Group '${cleanSlug}' already exists in archive; restore it with update instead.`
          : `Group '${cleanSlug}' already exists.`,
        type: 'conflict',
        httpStatus: 409,
        exitCode: 5,
        suggestions: existing.archived_at
          ? [`Call manage_lists(action: "restore", slug: "${cleanSlug}") to unarchive it.`]
          : [`Reuse existing slug '${cleanSlug}' or pick another slug.`],
      });
    }

    const runId = input.runId ?? prefixedId('run');
    await this.assertRunIdOwnership(principal, runId);

    const last = await this.db.get<{ sort_rank: string }>(`SELECT sort_rank FROM lists ORDER BY sort_rank DESC LIMIT 1`);
    const now = new Date().toISOString();
    const id = prefixedId('lst');
    const rank = rankAfter(last?.sort_rank);
    const icon: ListIcon = input.icon ?? (input.aiHidden ? 'lock' : input.kind === 'project' ? 'rocket' : input.kind === 'collection' ? 'bookmark' : 'folder');
    const tone: ListTone = input.tone ?? (input.aiHidden ? 'sage' : 'ink');
    const kind: ListKind = input.kind ?? 'area';
    const description = (input.description ?? '').trim();
    const pinned = Boolean(input.pinned);
    const authoredBy: 'human' | 'agent' = isOwner ? 'human' : 'agent';

    try {
      await this.db.run(
        `INSERT INTO lists (id, slug, name, icon, tone, kind, description, is_starter, pinned, ai_hidden, archived_at, authored_by, sort_rank, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, NULL, ?10, ?11, ?12, ?13)`,
        [id, cleanSlug, input.name.trim(), icon, tone, kind, description, pinned ? 1 : 0, input.aiHidden ? 1 : 0, authoredBy, rank, now, now]
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new FolioError({
          message: `Group '${cleanSlug}' already exists.`,
          type: 'conflict',
          httpStatus: 409,
          exitCode: 5,
        });
      }
      throw err;
    }
    await this.recordAuditAndBumpRev({
      principal,
      runId,
      entityType: 'list',
      entityId: id,
      op: 'list.create',
      before: null,
      after: {
        slug: input.aiHidden ? '[private]' : cleanSlug,
        name: input.aiHidden ? '[private]' : input.name.trim(),
        icon,
        tone,
        kind,
        description: input.aiHidden ? '[private]' : description,
        pinned,
        aiHidden: Boolean(input.aiHidden),
      },
      reason: input.reason ?? null,
      summary: input.aiHidden ? 'Created private group' : `Created group ${input.name.trim()} (${cleanSlug})`,
    });
    const created: ListBucket = {
      id,
      groupId: null,
      version: 1,
      slug: cleanSlug,
      name: input.name.trim(),
      icon,
      tone,
      kind,
      description,
      isStarter: false,
      pinned,
      aiHidden: Boolean(input.aiHidden),
      archivedAt: null,
      authoredBy,
      sortRank: rank,
      itemCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    return { list: created, runId };
  }

  async updateList(
    principal: AuthPrincipal,
    slugOrId: string,
    rawInput: unknown,
    opts?: { skipQuotaGuard?: boolean }
  ): Promise<{ list: ListBucket; runId: string }> {
    const isOwner = isOwnerPrincipal(principal);
    if (!opts?.skipQuotaGuard) {
      await this.assertCanManageLists(principal);
    } else if (!isOwner) {
      assertScope(principal, 'lists:manage');
      this.assertNotProposeOnly(principal, 'lists:manage');
    }
    const input = UpdateListInputSchema.parse(rawInput);

    const row = await this.db.get<ListRow>(
      `SELECT * FROM lists WHERE slug = ?1 OR id = ?1 LIMIT 1`,
      [slugOrId.trim()]
    );
    if (!row || (!isOwner && row.ai_hidden === 1)) {
      throw new FolioError({
        message: `Group '${slugOrId}' not found.`,
        type: 'not_found',
        httpStatus: 404,
        exitCode: 3,
      });
    }

    const isSystemAnchor = row.slug === 'inbox' || row.slug === 'private' || row.kind === 'system';
    if (isSystemAnchor && !isOwner) {
      throw new FolioError({
        message: `System group '${row.slug}' can only be edited by the owner.`,
        type: 'human_only_action',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    if (isSystemAnchor && ((input.groupId !== undefined && input.groupId !== row.group_id) ||
        (input.name !== undefined && input.name !== row.name))) {
      throw conflict('System lists cannot be renamed or grouped.');
    }
    if (input.groupId) await this.requireGroup(principal, input.groupId);
    const groupId = input.groupId === undefined ? row.group_id : input.groupId;
    if (isSystemAnchor && input.archived === true) {
      throw new FolioError({
        message: `System group '${row.slug}' cannot be archived.`,
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    if (!isOwner && input.kind === 'system') {
      throw new FolioError({
        message: 'Agent tokens cannot assign system group kind.',
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    if (isSystemAnchor && input.kind && input.kind !== 'system') {
      throw new FolioError({
        message: `System group '${row.slug}' must remain kind 'system'.`,
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const runId = input.runId ?? prefixedId('run');
    await this.assertRunIdOwnership(principal, runId);

    const now = new Date().toISOString();
    const nextName = input.name?.trim() ?? row.name;
    const nextIcon = (input.icon ?? row.icon ?? 'folder') as ListIcon;
    const nextTone = (input.tone ?? row.tone ?? 'ink') as ListTone;
    const nextKind = (input.kind ?? row.kind ?? 'area') as ListKind;
    const nextDescription = input.description !== undefined ? input.description.trim() : row.description ?? '';
    const nextPinned = input.pinned !== undefined ? input.pinned : row.pinned === 1;
    const nextArchivedAt =
      input.archived === undefined ? row.archived_at : input.archived ? (row.archived_at ?? now) : null;
    const nextAuthoredBy: 'system' | 'human' | 'agent' = isOwner
      ? 'human'
      : row.authored_by === 'human'
        ? 'human'
        : 'agent';
    const nextIsStarter = row.is_starter === 1 && !input.name && !input.description && !input.icon && !input.kind ? 1 : 0;

    const updated = await this.db.run(
      `UPDATE lists
       SET name = ?1, icon = ?2, tone = ?3, kind = ?4, description = ?5,
           is_starter = ?6, pinned = ?7, archived_at = ?8, authored_by = ?9, updated_at = ?10,
           group_id = ?12, version = version + 1
       WHERE id = ?11 AND version = ?13`,
      [
        nextName,
        nextIcon,
        nextTone,
        nextKind,
        nextDescription,
        nextIsStarter,
        nextPinned ? 1 : 0,
        nextArchivedAt,
        nextAuthoredBy,
        now,
        row.id, groupId, input.ifMatchVersion ?? row.version,
      ]
    );
    if (!updated.changes) throw conflict('List version mismatch.', 412);

    const isHidden = row.ai_hidden === 1;
    await this.recordAuditAndBumpRev({
      principal,
      runId,
      entityType: 'list',
      entityId: row.id,
      op: 'list.update',
      before: {
        groupId: row.group_id,
        slug: isHidden ? '[private]' : row.slug,
        name: isHidden ? '[private]' : row.name,
        icon: row.icon,
        tone: row.tone,
        kind: row.kind,
        description: isHidden ? '[private]' : row.description,
        pinned: row.pinned === 1,
        archivedAt: row.archived_at,
      },
      after: {
        groupId,
        slug: isHidden ? '[private]' : row.slug,
        name: isHidden ? '[private]' : nextName,
        icon: nextIcon,
        tone: nextTone,
        kind: nextKind,
        description: isHidden ? '[private]' : nextDescription,
        pinned: nextPinned,
        archivedAt: nextArchivedAt,
      },
      reason: input.reason ?? null,
      summary: isHidden ? 'Updated private group' : `Updated group ${nextName} (${row.slug})`,
    });

    const refreshed = await this.db.get<ListRow>(`SELECT * FROM lists WHERE id = ?1`, [row.id]);
    const countRow = await this.db.get<{ cnt: number }>(
      isOwner
        ? `SELECT COUNT(*) AS cnt FROM items WHERE list_slug = ?1 AND status NOT IN ('done','wont_do','archived')`
        : `SELECT COUNT(*) AS cnt FROM items WHERE list_slug = ?1 AND visibility = 'standard' AND status NOT IN ('done','wont_do','archived')`,
      [row.slug]
    );
    return {
      list: this.hydrateList(refreshed!, Number(countRow?.cnt ?? 0)),
      runId,
    };
  }

  async mergeList(
    principal: AuthPrincipal,
    rawInput: unknown
  ): Promise<{ sourceSlug: string; targetSlug: string; movedCount: number; archivedSource: boolean; runId: string }> {
    const isOwner = isOwnerPrincipal(principal);
    if (!isOwner) {
      assertScope(principal, 'lists:manage');
      assertScope(principal, 'tasks:organize');
      assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read']);
      if (principal.writeMode === 'read_only') {
        throw new FolioError({ message: 'Read-only tokens cannot merge lists.', type: 'read_only_token', httpStatus: 403, exitCode: 4 });
      }
      this.assertNotProposeOnly(principal, 'lists:manage');
      if (principal.allowedLists.size > 0) {
        throw new FolioError({ message: 'List-restricted tokens cannot merge workspace groups.', type: 'list_scope_restricted', httpStatus: 403, exitCode: 4 });
      }
    }
    const input = MergeListInputSchema.parse(rawInput);

    if (input.sourceSlug === input.targetSlug) {
      throw new FolioError({
        message: 'Source and target groups must be different.',
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const [sourceRow, targetRow] = await Promise.all([
      this.db.get<ListRow>(`SELECT * FROM lists WHERE slug = ?1`, [input.sourceSlug]),
      this.db.get<ListRow>(`SELECT * FROM lists WHERE slug = ?1`, [input.targetSlug]),
    ]);

    if (!sourceRow || (!isOwner && sourceRow.ai_hidden === 1)) {
      throw new FolioError({ message: `Source group '${input.sourceSlug}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (!targetRow || (!isOwner && targetRow.ai_hidden === 1)) {
      throw new FolioError({ message: `Target group '${input.targetSlug}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (targetRow.archived_at) {
      throw new FolioError({
        message: `Target group '${input.targetSlug}' is archived. Restore it before merging items into it.`,
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const shouldArchiveSource = input.archiveSource !== false;
    const isSourceSystem = sourceRow.slug === 'inbox' || sourceRow.slug === 'private' || sourceRow.kind === 'system';
    if (shouldArchiveSource && isSourceSystem) {
      throw new FolioError({
        message: `System group '${sourceRow.slug}' cannot be archived during merge; pass archiveSource: false to only move items.`,
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    // Never silently strand owner's private items inside a newly archived source group
    if (!isOwner && shouldArchiveSource) {
      const privInSource = await this.db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM items WHERE list_slug = ?1 AND visibility = 'private' AND status NOT IN ('done','wont_do','archived')`,
        [sourceRow.slug]
      );
      if (Number(privInSource?.cnt ?? 0) > 0) {
        throw new FolioError({
          message: `Group '${sourceRow.slug}' contains protected items and cannot be archived by an Agent; pass archiveSource: false to move standard items only.`,
          type: 'private_vault_restricted',
          httpStatus: 403,
          exitCode: 4,
        });
      }
    }

    const runId = input.runId ?? prefixedId('run');
    await this.assertRunIdOwnership(principal, runId);

    const candidateRows = await this.db.all<ItemRow>(
      isOwner
        ? `SELECT * FROM items WHERE list_slug = ?1`
        : `SELECT * FROM items WHERE list_slug = ?1 AND visibility = 'standard'`,
      [sourceRow.slug]
    );

    if (!isOwner) {
      await enforceAgentWriteGuard(this.db, principal, Math.max(1, candidateRows.length + (shouldArchiveSource ? 1 : 0)));
    }

    let movedCount = 0;
    for (const row of candidateRows) {
      const res = await this.updateItem(
        principal,
        row.id,
        {
          listSlug: targetRow.slug,
          ifMatchEtag: row.etag,
          runId,
          reason: input.reason ?? `Merged group ${sourceRow.slug} into ${targetRow.slug}`,
        },
        { skipQuotaGuard: true }
      );
      if (res.mode === 'applied') movedCount += 1;
    }

    let archivedSource = false;
    if (shouldArchiveSource && !sourceRow.archived_at) {
      await this.updateList(
        principal,
        sourceRow.slug,
        {
          archived: true,
          runId,
          reason: input.reason ?? `Archived after merging into ${targetRow.slug}`,
        },
        { skipQuotaGuard: true }
      );
      archivedSource = true;
    }

    return {
      sourceSlug: sourceRow.slug,
      targetSlug: targetRow.slug,
      movedCount,
      archivedSource,
      runId,
    };
  }

  // ==================== IMMUTABLE RAW CAPTURES ====================

  async appendCapture(principal: AuthPrincipal, rawInput: unknown): Promise<{ capture: RawCapture; deduplicated: boolean }> {
    assertScope(principal, 'capture:append');
    await enforceAgentWriteGuard(this.db, principal, 1, { allowCaptureDuringKillSwitch: true });

    const input = CaptureAppendInputSchema.parse(rawInput);

    // Non-owner tokens cannot create hidden private captures (human owns private partition)
    if (!isOwnerPrincipal(principal) && input.visibility === 'private') {
      throw new FolioError({
        message: 'Agent tokens cannot write to the private encrypted vault.',
        type: 'private_vault_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    this.assertPrivateEncryptionAvailable(input.visibility);

    // Scope idempotency keys by stable owner identity for full owner devices (survives PAT rotation)
    // and strictly by actorId for all non-owner tokens so cross-actor replay never leaks!
    const rawIdemKey = input.idempotencyKey ?? prefixedId('idem');
    const idemActorScope = isOwnerPrincipal(principal) ? OWNER_PRINCIPAL.actorId : principal.actorId;
    const scopedIdemKey = `${idemActorScope}:${rawIdemKey}`;
    const existing = await this.db.get<RawCaptureRow>(
      `SELECT * FROM raw_captures WHERE idempotency_key = ?1`,
      [scopedIdemKey]
    );
    if (existing) {
      return { capture: await this.hydrateCapture(existing), deduplicated: true };
    }

    const id = prefixedId('cap');
    const now = new Date().toISOString();
    const rawCapturedAt = input.capturedAt?.trim();
    const parsedCapturedMs =
      rawCapturedAt && /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(rawCapturedAt)
        ? Date.parse(rawCapturedAt)
        : Number.NaN;
    const capturedAt = !Number.isNaN(parsedCapturedMs) ? new Date(parsedCapturedMs).toISOString() : now;
    const contentHash = await sha256Hex(`${input.kind}:${input.rawText}`);

    const shouldEncrypt = input.visibility === 'private';
    const rawEnc = await this.maybeEncrypt(input.rawText, `capture:${id}:raw_text`, shouldEncrypt);
    const polishedEnc = input.polishedText
      ? await this.maybeEncrypt(input.polishedText, `capture:${id}:polished_text`, shouldEncrypt)
      : { value: null as string | null, encrypted: false };

    // Insert FIRST with atomic SQL receipt_no calculation + RETURNING (avoids extra SELECT round-trip)
    let receiptNo: number | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const insertedRow = await this.db.get<{ receipt_no: number }>(
          `INSERT INTO raw_captures (
            id, receipt_no, kind, raw_text, polished_text, source_channel, source_context,
            source_uri, visibility, encrypted, content_hash, archive_key, triage_state,
            actor_id, idempotency_key, captured_at, created_at
          ) VALUES (
            ?1, COALESCE((SELECT MAX(receipt_no) FROM raw_captures), 0) + 1,
            ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, 'raw', ?11, ?12, ?13, ?14
          ) RETURNING receipt_no`,
          [
            id,
            input.kind,
            rawEnc.value,
            polishedEnc.value,
            input.sourceChannel,
            input.sourceContext ?? null,
            input.sourceUri ?? null,
            input.visibility,
            rawEnc.encrypted ? 1 : 0,
            contentHash,
            principal.actorId,
            scopedIdemKey,
            capturedAt,
            now,
          ]
        );
        if (insertedRow && typeof insertedRow.receipt_no === 'number') {
          receiptNo = insertedRow.receipt_no;
          break;
        }
        const fallback = await this.db.get<{ receipt_no: number }>(`SELECT receipt_no FROM raw_captures WHERE id = ?1`, [id]);
        if (fallback) {
          receiptNo = fallback.receipt_no;
          break;
        }
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          // Could be concurrent duplicate idempotency_key OR concurrent receipt_no collision
          const raceExisting = await this.db.get<RawCaptureRow>(
            `SELECT * FROM raw_captures WHERE idempotency_key = ?1`,
            [scopedIdemKey]
          );
          if (raceExisting) {
            return { capture: await this.hydrateCapture(raceExisting), deduplicated: true };
          }
          if (attempt < 4) continue;
        }
        throw err;
      }
    }
    if (receiptNo === null) {
      throw new FolioError({ message: 'Failed to allocate unique capture receipt number.', type: 'conflict', httpStatus: 409, exitCode: 5 });
    }

    // Batch FTS indexing + audit event + workspace_rev bump into ONE atomic D1 round-trip.
    await this.guardedBatch([
      ...this.ftsStatements({
        docId: `capture:${id}`,
        entityType: 'capture',
        entityId: id,
        visibility: input.visibility,
        listSlug: 'inbox',
        createdAt: capturedAt,
        plainTexts: [input.rawText, input.polishedText ?? '', input.sourceContext ?? ''],
      }),
      this.prepareAudit({
        principal,
        entityType: 'capture',
        entityId: id,
        op: 'capture.append',
        before: null,
        after: {
          receiptNo,
          kind: input.kind,
          sourceChannel: input.sourceChannel,
          visibility: input.visibility,
          contentHash,
        },
        summary: `Captured #${String(receiptNo).padStart(3, '0')} (${input.sourceChannel})`,
      }),
    ]);

    // Write immutable R2 archive receipt & seal archive_key via ctx.waitUntil in Worker production
    // (runs synchronously in local tests/CLI when waitUntil is not provided).
    let sealedArchiveKey: string | null = null;
    if (this.archive.backendName !== 'none') {
      const ym = capturedAt.slice(0, 7).replace('-', '/');
      const archiveKey = `captures/${ym}/${id}.json`;
      await this.runSideEffect(async () => {
        const receiptBody =
          shouldEncrypt && this.encryptionKey
            ? JSON.stringify(
                await encryptBackupEnvelope(this.encryptionKey, {
                  id,
                  receiptNo,
                  kind: input.kind,
                  rawText: input.rawText,
                  polishedText: input.polishedText ?? null,
                  sourceChannel: input.sourceChannel,
                  sourceContext: input.sourceContext ?? null,
                  sourceUri: input.sourceUri ?? null,
                  capturedAt,
                  contentHash,
                })
              )
            : JSON.stringify(
                {
                  id,
                  receiptNo,
                  kind: input.kind,
                  rawText: input.rawText,
                  polishedText: input.polishedText ?? null,
                  sourceChannel: input.sourceChannel,
                  sourceContext: input.sourceContext ?? null,
                  sourceUri: input.sourceUri ?? null,
                  capturedAt,
                  contentHash,
                },
                null,
                2
              );
        const okArchive = await this.archive
          .putImmutable(archiveKey, receiptBody, 'application/json')
          .then(() => true)
          .catch(() => false);
        if (okArchive) {
          await this.db
            .run(`UPDATE raw_captures SET archive_key = ?1 WHERE id = ?2 AND archive_key IS NULL`, [archiveKey, id])
            .then(() => {
              sealedArchiveKey = archiveKey;
            })
            .catch(() => {});
        }
      });
    }

    return {
      capture: {
        id,
        receiptNo,
        kind: input.kind,
        rawText: input.rawText,
        polishedText: input.polishedText ?? null,
        sourceChannel: input.sourceChannel,
        sourceContext: input.sourceContext ?? null,
        sourceUri: input.sourceUri ?? null,
        visibility: input.visibility,
        encrypted: rawEnc.encrypted,
        contentHash,
        archiveKey: sealedArchiveKey,
        triageState: 'raw',
        actorId: principal.actorId,
        idempotencyKey: scopedIdemKey,
        capturedAt,
        createdAt: now,
      },
      deduplicated: false,
    };
  }

  async listCaptures(
    principal: AuthPrincipal,
    opts: { triageState?: TriageState; limit?: number; includePrivate?: boolean } = {}
  ): Promise<RawCapture[]> {
    assertScope(principal, 'capture:read');
    const limit = sanitizeLimit(opts.limit, 50, 200);
    const where: string[] = [];
    const params: SqlParam[] = [];
    let idx = 1;

    if (!isOwnerPrincipal(principal) || opts.includePrivate === false) {
      where.push(`visibility = 'standard'`);
    }
    if (opts.triageState) {
      where.push(`triage_state = ?${idx++}`);
      params.push(opts.triageState);
    }

    const sql = `SELECT * FROM raw_captures ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY captured_at DESC LIMIT ?${idx}`;
    params.push(limit);
    const rows = await this.db.all<RawCaptureRow>(sql, params);
    return Promise.all(rows.map((r) => this.hydrateCapture(r)));
  }

  async getCaptureById(principal: AuthPrincipal, captureId: string): Promise<RawCapture> {
    assertScope(principal, 'capture:read');
    const row = await this.db.get<RawCaptureRow>(`SELECT * FROM raw_captures WHERE id = ?1`, [captureId]);
    if (!row || (row.visibility === 'private' && !isOwnerPrincipal(principal))) {
      throw new FolioError({ message: `Capture '${captureId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    return this.hydrateCapture(row);
  }

  async updateCaptureTriageState(
    principal: AuthPrincipal,
    captureId: string,
    triageState: TriageState,
    runId?: string,
    internalOpts?: { skipQuotaGuard?: boolean }
  ): Promise<RawCapture> {
    assertScope(principal, 'tasks:create');
    this.assertNotProposeOnly(principal, 'capture:triage_state');
    await this.assertRunIdOwnership(principal, runId);
    if (!internalOpts?.skipQuotaGuard) {
      await enforceAgentWriteGuard(this.db, principal, 1);
    }
    const current = await this.getCaptureById(principal, captureId);
    // Triggers enforce ONLY triage_state / first-time archive_key may ever change
    await this.db.run(`UPDATE raw_captures SET triage_state = ?1 WHERE id = ?2`, [triageState, captureId]);
    await this.recordAuditAndBumpRev({
      principal,
      runId,
      entityType: 'capture',
      entityId: captureId,
      op: 'capture.triage_state',
      before: { triageState: current.triageState },
      after: { triageState },
    });
    return { ...current, triageState };
  }

  // ==================== ITEMS, STEPS & PROVENANCE ====================

  async createItem(
    principal: AuthPrincipal,
    rawInput: unknown,
    internalOpts?: { skipQuotaGuard?: boolean }
  ): Promise<FolioItem> {
    assertScope(principal, 'tasks:create');
    this.assertNotProposeOnly(principal, 'tasks:create');

    const input = CreateItemInputSchema.parse(rawInput);
    if (input.billing !== undefined) assertScope(principal, 'billing:write');
    if (input.remindAt || input.remindTier || input.recurrenceRule || input.schedule) assertScope(principal, 'tasks:organize');
    await this.assertRunIdOwnership(principal, input.runId);
    const { aiHidden } = await this.assertListAccessible(principal, input.listSlug);

    const effectiveVisibility: Visibility =
      input.visibility === 'private' || aiHidden ? 'private' : 'standard';
    if (!isOwnerPrincipal(principal) && effectiveVisibility === 'private') {
      throw new FolioError({
        message: 'Agent tokens cannot create items inside private vaults.',
        type: 'private_vault_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    this.assertPrivateEncryptionAvailable(effectiveVisibility);
    if (input.billing) this.requireEncryptionKey();

    if (!internalOpts?.skipQuotaGuard) {
      await enforceAgentWriteGuard(this.db, principal, 1);
    }

    const idemActorScope = isOwnerPrincipal(principal) ? OWNER_PRINCIPAL.actorId : principal.actorId;
    const scopedItemIdemKey = input.idempotencyKey ? `item:${idemActorScope}:${input.idempotencyKey}` : null;
    if (scopedItemIdemKey) {
      const prev = await this.db.get<{ response_json: string }>(
        `SELECT response_json FROM idempotency_keys WHERE idem_key = ?1 AND actor_id = ?2`,
        [scopedItemIdemKey, idemActorScope]
      );
      if (prev) {
        const parsed = JSON.parse(prev.response_json) as { itemId: string };
        return this.getItemDetail(principal, parsed.itemId);
      }
    }

    // Verify capture provenance exists if linked
    if (input.sourceCaptureId) {
      await this.getCaptureById(principal, input.sourceCaptureId);
    }

    const id = prefixedId('itm');
    const now = new Date().toISOString();
    const isOwner = isOwnerPrincipal(principal);
    if (input.schedule?.basis === 'deadline' && input.hardDeadlineAt === undefined) {
      input.hardDeadlineAt = input.schedule.anchorDate;
    }
    if (input.schedule?.basis === 'reminder' && input.schedule.reminderLocalTime && input.remindAt === undefined) {
      input.remindAt = atLocalTime(input.schedule.anchorDate, input.schedule.timeZone, input.schedule.reminderLocalTime);
    }
    if (input.billing?.mode === 'forecast_only' || input.schedule?.surfaceMode === 'forecast_only') {
      const zone = input.schedule?.timeZone ?? (await this.getSettings()).timezone;
      if (!input.hardDeadlineAt && input.remindAt) input.hardDeadlineAt = localDate(zone, Date.parse(input.remindAt));
      input.schedule = { ...(input.schedule ?? {
        basis: 'deadline', anchorDate: deadlineDate(zone, input.hardDeadlineAt) ?? localDate(zone),
        timeZone: zone, leadDays: null, reminderLocalTime: null,
      }), surfaceMode: 'forecast_only' };
      input.remindAt = null;
    } else if (input.schedule?.basis === 'deadline') {
      if (input.hardDeadlineAt && input.remindAt === undefined) input.remindAt = scheduledReminder(input.hardDeadlineAt, input.schedule);
    }
    const createdAt =
      isOwner && input.createdAt && !Number.isNaN(Date.parse(input.createdAt)) ? input.createdAt : now;
    const completedAt =
      input.status === 'done'
        ? isOwner && input.completedAt && !Number.isNaN(Date.parse(input.completedAt))
          ? input.completedAt
          : now
        : null;

    const lastRankRow = await this.db.get<{ sort_rank: string }>(
      `SELECT sort_rank FROM items WHERE horizon = ?1 ORDER BY sort_rank DESC LIMIT 1`,
      [input.horizon]
    );
    const sortRank = rankAfter(lastRankRow?.sort_rank);
    const version = 1;
    const etag = makeEtag(id, version);
    const authoredBy: 'human' | 'agent' = isOwner ? 'human' : 'agent';

    const shouldEncrypt = effectiveVisibility === 'private';
    const titleEnc = await this.maybeEncrypt(input.title, `item:${id}:title`, shouldEncrypt);
    const bodyEnc = await this.maybeEncrypt(input.bodyMd, `item:${id}:body_md`, shouldEncrypt);
    const aiSumEnc = input.aiSummary
      ? await this.maybeEncrypt(input.aiSummary, `item:${id}:ai_summary`, shouldEncrypt)
      : { value: null as string | null, encrypted: false };
    const firstStepEnc = input.firstStep
      ? await this.maybeEncrypt(input.firstStep, `item:${id}:first_step`, shouldEncrypt)
      : { value: null as string | null, encrypted: false };
    const quoteEnc = input.sourceQuote
      ? await this.maybeEncrypt(input.sourceQuote, `item:${id}:source_quote`, shouldEncrypt)
      : { value: null as string | null, encrypted: false };

    const stmts: SqlStatement[] = [
      {
        sql: `INSERT INTO items (
          id, kind, title, body_md, ai_summary, first_step, status, horizon, list_slug,
          hard_deadline_at, remind_at, waiting_on, energy_level, effort_min, stance, confidence,
          visibility, encrypted, tags_json, ai_tags_json, contexts_json,
          source_capture_id, source_quote, source_span_start, source_span_end,
          authored_by, sort_rank, version, etag, created_by_actor_id, created_at, moved_at, updated_at, completed_at,
          remind_origin, recurrence_rule, recurrence_series_id, recurrence_seq, schedule_json, remind_tier
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
          ?10, ?11, ?12, ?13, ?14, ?15, ?16,
          ?17, ?18, ?19, ?20, ?21,
          ?22, ?23, ?24, ?25,
          ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40
        )`,
        params: [
          id,
          input.kind,
          titleEnc.value,
          bodyEnc.value,
          aiSumEnc.value,
          firstStepEnc.value,
          input.status,
          input.horizon,
          input.listSlug,
          input.hardDeadlineAt ?? null,
          input.remindAt ?? null,
          input.waitingOn ?? null,
          input.energyLevel ?? null,
          input.effortMin ?? null,
          input.stance,
          input.confidence ?? null,
          effectiveVisibility,
          titleEnc.encrypted ? 1 : 0,
          JSON.stringify(input.tags),
          JSON.stringify(input.aiTags),
          JSON.stringify(input.contexts),
          input.sourceCaptureId ?? null,
          quoteEnc.value,
          input.sourceSpanStart ?? null,
          input.sourceSpanEnd ?? null,
          authoredBy,
          sortRank,
          version,
          etag,
          principal.actorId,
          createdAt,
          now,
          now,
          completedAt,
          authoredBy,
          input.recurrenceRule ?? null,
          input.recurrenceRule ? prefixedId('rec') : null,
          input.recurrenceRule ? 1 : null,
          input.schedule ? JSON.stringify(input.schedule) : null, input.remindTier ?? 'standard',
        ],
      },
    ];

    if (input.billing) stmts.push(await this.billingWrite(id, input.billing, now));
    if (input.steps && input.steps.length > 0) {
      for (let idx = 0; idx < input.steps.length; idx++) {
        const step = input.steps[idx]!;
        const stepId = prefixedId('stp');
        const stepTitleEnc = await this.maybeEncrypt(step.title, `step:${stepId}:title`, shouldEncrypt);
        stmts.push({
          sql: `INSERT INTO steps (
            id, item_id, title, is_done, is_starter, effort_min, sort_rank,
            acceptance_state, authored_by, created_by_actor_id, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
          params: [
            stepId,
            id,
            stepTitleEnc.value,
            isOwner && step.isDone ? 1 : 0,
            step.isStarter || idx === 0 ? 1 : 0,
            step.effortMin ?? null,
            initialRank(idx),
            authoredBy === 'human' ? 'accepted' : 'proposed',
            authoredBy,
            principal.actorId,
            now,
            now,
          ],
        });
      }
    }

    if (scopedItemIdemKey) {
      // Strict INSERT (not REPLACE) inside the atomic batch prevents concurrent duplicate item creation!
      stmts.unshift({
        sql: `INSERT INTO idempotency_keys (idem_key, actor_id, response_json, created_at)
              VALUES (?1, ?2, ?3, ?4)`,
        params: [scopedItemIdemKey, idemActorScope, JSON.stringify({ itemId: id }), now],
      });
    }

    try {
      await this.db.batch(stmts);
    } catch (err) {
      if (scopedItemIdemKey && isUniqueConstraintError(err)) {
        const prev = await this.db.get<{ response_json: string }>(
          `SELECT response_json FROM idempotency_keys WHERE idem_key = ?1 AND actor_id = ?2`,
          [scopedItemIdemKey, idemActorScope]
        );
        if (prev) {
          const parsed = JSON.parse(prev.response_json) as { itemId: string };
          return this.getItemDetail(principal, parsed.itemId);
        }
      }
      throw err;
    }

    if (input.remindAt) await this.onReminderChange?.({ messageIds: [], reason: 'schedule' });
    const item = await this.getItemDetail(principal, id);
    await this.guardedBatch([
      ...(await this.itemIndexStatements(item)),
      this.prepareAudit({
        principal,
        runId: input.runId,
        entityType: 'item',
        entityId: id,
        op: 'item.create',
        before: null,
        after: {
          title: effectiveVisibility === 'private' ? '[private]' : input.title,
          kind: input.kind,
          horizon: input.horizon,
          listSlug: input.listSlug,
          status: input.status,
          remindTier: item.remindTier,
          sourceCaptureId: input.sourceCaptureId ?? null,
          ...(input.billing ? { billingChanged: true } : {}),
        },
        reason: input.reason ?? null,
        summary: `Created ${input.kind}: ${effectiveVisibility === 'private' ? '[private]' : input.title}`,
      }),
    ]);

    await this.mirrorItemToArchive(item);
    return item;
  }

  async triageCapture(
    principal: AuthPrincipal,
    rawInput: unknown
  ): Promise<{ runId: string; capture: RawCapture; createdItems: FolioItem[]; dryRun: boolean }> {
    assertScope(principal, 'tasks:create');
    assertScope(principal, 'capture:read');
    this.assertNotProposeOnly(principal, 'triage_capture');
    const input = TriageCaptureInputSchema.parse(rawInput);
    await this.assertRunIdOwnership(principal, input.runId);

    const capture = await this.getCaptureById(principal, input.captureId);
    if (capture.triageState === 'triaged') {
      throw new FolioError({
        message: `Capture #${capture.receiptNo} has already been triaged.`,
        type: 'already_triaged',
        httpStatus: 409,
        exitCode: 5,
        recoverable: false,
      });
    }
    const runId = input.runId ?? prefixedId('run');

    // Pre-validate every derived item's list access & privacy BEFORE charging quota or writing anything!
    // Private captures ALWAYS propagate private visibility to derived items so private content never leaks.
    for (const itemSpec of input.items) {
      if (itemSpec.billing !== undefined) assertScope(principal, 'billing:write');
      if (itemSpec.remindAt || itemSpec.remindTier || itemSpec.recurrenceRule || itemSpec.schedule) assertScope(principal, 'tasks:organize');
      const { aiHidden } = await this.assertListAccessible(principal, itemSpec.listSlug);
      const effectiveVisibility: Visibility =
        capture.visibility === 'private' || itemSpec.visibility === 'private' || aiHidden ? 'private' : 'standard';
      if (!isOwnerPrincipal(principal) && effectiveVisibility === 'private') {
        throw new FolioError({
          message: 'Agent tokens cannot triage items into private vaults.',
          type: 'private_vault_restricted',
          httpStatus: 403,
          exitCode: 4,
        });
      }
      this.assertPrivateEncryptionAvailable(effectiveVisibility);
      if (itemSpec.billing) this.requireEncryptionKey();
    }

    if (input.dryRun) {
      return {
        runId,
        capture,
        createdItems: [],
        dryRun: true,
      };
    }

    // Charge blast-radius quota ONCE for the whole triage batch (prevents 2N+1 double counting & partial triage)
    await enforceAgentWriteGuard(this.db, principal, Math.max(1, input.items.length));

    const createdItems: FolioItem[] = [];
    for (const itemSpec of input.items) {
      const effectiveVisibility: Visibility =
        capture.visibility === 'private' || itemSpec.visibility === 'private' ? 'private' : itemSpec.visibility;
      const created = await this.createItem(
        principal,
        {
          ...itemSpec,
          visibility: effectiveVisibility,
          listSlug: capture.visibility === 'private' && itemSpec.listSlug === 'inbox' ? 'private' : itemSpec.listSlug,
          sourceCaptureId: capture.id,
          runId,
          reason: itemSpec.reason ?? input.reason ?? `Triaged from capture #${capture.receiptNo}`,
        },
        { skipQuotaGuard: true }
      );
      createdItems.push(created);
    }

    const updatedCapture = await this.updateCaptureTriageState(principal, capture.id, input.markState, runId, {
      skipQuotaGuard: true,
    });
    return {
      runId,
      capture: updatedCapture,
      createdItems,
      dryRun: false,
    };
  }

  async getItemDetail(principal: AuthPrincipal, itemId: string): Promise<FolioItem> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read']);
    const row = await this.db.get<ItemRow>(`SELECT ${itemColumns(principal)} FROM items WHERE id = ?1`, [itemId]);
    if (!row) {
      throw new FolioError({ message: `Item '${itemId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (!isOwnerPrincipal(principal)) {
      const hidden = await this.getHiddenListSlugs();
      if (row.visibility === 'private' || hidden.has(row.list_slug)) {
        throw new FolioError({ message: `Item '${itemId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
      }
      if (principal.allowedLists.size > 0 && !principal.allowedLists.has(row.list_slug)) {
        throw new FolioError({ message: `Item '${itemId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
      }
    }
    return this.hydrateItem(row, true);
  }

  private async readItemChildren(rows: ItemRow[]) {
    const ids = JSON.stringify(rows.map(row => row.id));
    return Promise.all([
      this.db.all<StepRow>(
        'SELECT * FROM steps WHERE item_id IN (SELECT value FROM json_each(?1)) ORDER BY sort_rank, created_at', [ids]),
      this.db.all<AnnotationRow>(
        `SELECT * FROM annotations WHERE target_type = 'item' AND target_id IN (SELECT value FROM json_each(?1))
         ORDER BY created_at DESC`, [ids]),
    ]);
  }

  private async hydrateItemsWithChildren(rows: ItemRow[], preloaded?: [StepRow[], AnnotationRow[]], now = Date.now()) {
    if (!rows.length) return [];
    const [steps, annotations] = preloaded ?? await this.readItemChildren(rows);
    const children = new Map<string, { steps: StepRow[]; annotations: AnnotationRow[] }>();
    for (const row of rows) children.set(row.id, { steps: [], annotations: [] });
    for (const step of steps) children.get(step.item_id)?.steps.push(step);
    for (const annotation of annotations) children.get(annotation.target_id)?.annotations.push(annotation);
    return Promise.all(rows.map(row => this.hydrateItem(row, children.get(row.id)!, now)));
  }

  async queryItems(
    principal: AuthPrincipal,
    filter: ItemFilters & {
      kind?: ItemKind;
      status?: ItemStatus | 'active_all';
      horizon?: Horizon;
      listSlug?: string;
      tag?: string;
      energyLevel?: EnergyLevel;
      sourceCaptureId?: string;
      visibility?: Visibility;
      query?: string;
      limit?: number;
      includeChildren?: boolean;
    } = {}
  ): Promise<FolioItem[]> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read']);
    if (filter.query && filter.query.trim().length > 0) {
      const searchRes = await this.recallSearch(principal, filter.query, {
        ...filter,
        entityType: 'item',
        limit: sanitizeLimit(filter.limit, 50, 100),
      });
      return searchRes.items;
    }

    const rows = await this.queryItemRows(principal, filter);
    const items = filter.includeChildren
      ? await this.hydrateItemsWithChildren(rows)
      : await Promise.all(rows.map(row => this.hydrateItem(row)));
    if (!filter.tag) return items;
    const needle = filter.tag.toLowerCase();
    return items.filter(it =>
      it.tags.some(t => t.toLowerCase() === needle) || it.aiTags.some(t => t.toLowerCase() === needle));
  }

  private itemConditions(principal: AuthPrincipal, filters: ItemFilters, params: SqlParam[]) {
    const where: string[] = [];
    const filter = ItemFiltersSchema.parse(filters);
    if (!isOwnerPrincipal(principal)) {
      where.push("visibility = 'standard'", 'list_slug NOT IN (SELECT slug FROM lists WHERE ai_hidden = 1)');
      if (principal.allowedLists.size) {
        where.push(`list_slug IN (SELECT value FROM json_each(?${params.push(JSON.stringify([...principal.allowedLists]))}))`);
      }
    }
    if (filter.activeOnly) where.push(activeStatus);
    if (filter.hasBilling !== undefined) {
      assertScope(principal, 'billing:read');
      where.push(`${filter.hasBilling ? '' : 'NOT '}EXISTS (SELECT 1 FROM item_billing WHERE item_id = items.id)`);
    }
    if (filter.hasRecurrence !== undefined) where.push('recurrence_rule IS ' + (filter.hasRecurrence ? 'NOT NULL' : 'NULL'));
    if (filter.dueFrom) where.push(`substr(hard_deadline_at,1,10) >= ?${params.push(filter.dueFrom)}`);
    if (filter.dueTo) where.push(`substr(hard_deadline_at,1,10) <= ?${params.push(filter.dueTo)}`);
    return where;
  }

  private async queryItemRows(principal: AuthPrincipal, filter: NonNullable<Parameters<FolioEngine['queryItems']>[1]>) {
    const limit = sanitizeLimit(filter.limit, 100, 200);
    const params: SqlParam[] = [];
    const where = this.itemConditions(principal, filter, params);
    let idx = params.length + 1;
    if (isOwnerPrincipal(principal) && filter.visibility) {
      where.push(`visibility = ?${idx++}`);
      params.push(filter.visibility);
    }

    if (filter.kind) {
      where.push(`kind = ?${idx++}`);
      params.push(filter.kind);
    }
    if (filter.status === 'active_all') {
      where.push(`status IN ('inbox','open','active','blocked')`);
    } else if (filter.status) {
      where.push(`status = ?${idx++}`);
      params.push(filter.status);
    }
    if (filter.horizon) {
      where.push(`horizon = ?${idx++}`);
      params.push(filter.horizon);
    }
    if (filter.listSlug) {
      where.push(`list_slug = ?${idx++}`);
      params.push(filter.listSlug);
    }
    if (filter.energyLevel) {
      where.push(`energy_level = ?${idx++}`);
      params.push(filter.energyLevel);
    }
    if (filter.sourceCaptureId) {
      where.push(`source_capture_id = ?${idx++}`);
      params.push(filter.sourceCaptureId);
    }

    const sql = `SELECT ${itemColumns(principal)} FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY sort_rank ASC, created_at DESC LIMIT ?${idx}`;
    params.push(limit);

    return this.db.all<ItemRow>(sql, params);
  }

  /**
   * Non-destructive Agent enrichment: appends notes, updates AI sidecar fields, adds AI tags,
   * and proposes micro-steps — NEVER overwrites human title, body_md, or hard_deadline_at.
   */
  async annotateItem(principal: AuthPrincipal, rawInput: unknown): Promise<{ item: FolioItem; runId: string }> {
    assertScope(principal, 'tasks:annotate');
    this.assertNotProposeOnly(principal, 'tasks:annotate');

    const input = AnnotateItemInputSchema.parse(rawInput);
    await this.assertRunIdOwnership(principal, input.runId);
    await enforceAgentWriteGuard(this.db, principal, 1);

    const current = await this.getItemDetail(principal, input.itemId);
    this.assertPrivateEncryptionAvailable(current.visibility);

    const runId = input.runId ?? prefixedId('run');
    const now = new Date().toISOString();

    const nextAiTags = new Set(current.aiTags);
    for (const t of input.addAiTags ?? []) nextAiTags.add(t);
    for (const t of input.removeAiTags ?? []) nextAiTags.delete(t);

    const nextBodyMd = input.appendNote
      ? current.bodyMd
        ? `${current.bodyMd}\n\n---\n${input.appendNote}`
        : input.appendNote
      : current.bodyMd;
    const nextAiSummary = input.aiSummary !== undefined ? input.aiSummary : current.aiSummary;
    const nextFirstStep = input.firstStep !== undefined ? input.firstStep : current.firstStep;
    const nextHorizon = input.horizon ?? current.horizon;
    const nextEnergy = input.energyLevel !== undefined ? input.energyLevel : current.energyLevel;
    const nextEffort = input.effortMin !== undefined ? input.effortMin : current.effortMin;
    const nextConfidence = input.confidence !== undefined ? input.confidence : current.confidence;

    const nextVersion = current.version + 1;
    const nextEtag = makeEtag(current.id, nextVersion);
    const shouldEncrypt = current.visibility === 'private';

    const bodyEnc = await this.maybeEncrypt(nextBodyMd, `item:${current.id}:body_md`, shouldEncrypt);
    const aiSumEnc = nextAiSummary
      ? await this.maybeEncrypt(nextAiSummary, `item:${current.id}:ai_summary`, shouldEncrypt)
      : { value: null };
    const firstStepEnc = nextFirstStep
      ? await this.maybeEncrypt(nextFirstStep, `item:${current.id}:first_step`, shouldEncrypt)
      : { value: null };

    // Atomic compare-and-swap on version prevents concurrent annotations from silently clobbering human edits
    const casRes = await this.db.run(
      `UPDATE items
       SET body_md = ?1, ai_summary = ?2, first_step = ?3, ai_tags_json = ?4,
           horizon = ?5, energy_level = ?6, effort_min = ?7, confidence = ?8,
           version = ?9, etag = ?10, updated_at = ?11
       WHERE id = ?12 AND version = ?13`,
      [
        bodyEnc.value,
        aiSumEnc.value,
        firstStepEnc.value,
        JSON.stringify(Array.from(nextAiTags)),
        nextHorizon,
        nextEnergy,
        nextEffort,
        nextConfidence,
        nextVersion,
        nextEtag,
        now,
        current.id,
        current.version,
      ]
    );
    if (casRes.changes !== 1) {
      throw new FolioError({
        message: `Concurrent modification conflict on item '${current.id}'; re-read latest state before annotating.`,
        type: 'etag_mismatch',
        httpStatus: 412,
        exitCode: 5,
        recoverable: true,
      });
    }

    const stmts: SqlStatement[] = [];

    if (input.annotationContent) {
      const annId = prefixedId('ann');
      const annEnc = await this.maybeEncrypt(input.annotationContent, `annotation:${annId}:content`, shouldEncrypt);
      stmts.push({
        sql: `INSERT INTO annotations (
          id, target_type, target_id, kind, content, meta_json, confidence, author_actor_id, run_id, status, created_at
        ) VALUES (?1, 'item', ?2, ?3, ?4, '{}', ?5, ?6, ?7, 'active', ?8)`,
        params: [
          annId,
          current.id,
          input.annotationKind ?? 'agent_note',
          annEnc.value,
          input.confidence ?? null,
          principal.actorId,
          runId,
          now,
        ],
      });
    }

    if (input.proposeSteps && input.proposeSteps.length > 0) {
      const existingSteps = current.steps ?? [];
      let prevRank = existingSteps.length > 0 ? existingSteps[existingSteps.length - 1]!.sortRank : null;
      for (const step of input.proposeSteps) {
        prevRank = rankAfter(prevRank);
        const stepId = prefixedId('stp');
        const stepTitleEnc = await this.maybeEncrypt(step.title, `step:${stepId}:title`, shouldEncrypt);
        stmts.push({
          sql: `INSERT INTO steps (
            id, item_id, title, is_done, is_starter, effort_min, sort_rank,
            acceptance_state, authored_by, created_by_actor_id, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, 'proposed', ?7, ?8, ?9, ?10)`,
          params: [
            stepId,
            current.id,
            stepTitleEnc.value,
            step.isStarter ? 1 : 0,
            step.effortMin ?? null,
            prevRank,
            isOwnerPrincipal(principal) ? 'human' : 'agent',
            principal.actorId,
            now,
            now,
          ],
        });
      }
    }

    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }

    if (nextHorizon !== current.horizon && this.archive.backendName !== 'none') {
      await this.archive.delete(`mirror/items/${current.horizon}/${current.id}.md`).catch(() => {});
    }

    const updated = await this.getItemDetail(principal, current.id);
    await this.indexItem(updated);

    await this.recordAuditAndBumpRev({
      principal,
      runId,
      entityType: 'item',
      entityId: current.id,
      op: 'item.annotate',
      before: {
        bodyMd: current.visibility === 'private' ? '[private]' : current.bodyMd,
        aiSummary: current.visibility === 'private' ? '[private]' : current.aiSummary,
        firstStep: current.visibility === 'private' ? '[private]' : current.firstStep,
        aiTags: current.aiTags,
        horizon: current.horizon,
        energyLevel: current.energyLevel,
        effortMin: current.effortMin,
      },
      after: {
        bodyMd: updated.visibility === 'private' ? '[private]' : updated.bodyMd,
        aiSummary: updated.visibility === 'private' ? '[private]' : updated.aiSummary,
        firstStep: updated.visibility === 'private' ? '[private]' : updated.firstStep,
        aiTags: updated.aiTags,
        horizon: updated.horizon,
        energyLevel: updated.energyLevel,
        effortMin: updated.effortMin,
      },
      reason: input.reason ?? null,
      summary: `Annotated ${updated.visibility === 'private' ? '[private]' : updated.title}`,
    });

    await this.mirrorItemToArchive(updated);
    return { item: updated, runId };
  }

  private async indexItem(item: FolioItem) {
    await this.db.batch(await this.itemIndexStatements(item));
  }

  private async itemIndexStatements(item: FolioItem) {
    const timezone = (item.remindAt || item.hardDeadlineAt) && item.visibility === 'standard'
      ? (await this.getSettings()).timezone : 'UTC';
    return this.ftsStatements({
      docId: `item:${item.id}`, entityType: 'item', entityId: item.id, visibility: item.visibility,
      listSlug: item.listSlug, createdAt: item.createdAt,
      plainTexts: item.visibility === 'private' ? [] : itemIndexText(item, timezone),
    });
  }

  private async prepareOccurrence(
    item: FolioItem,
    rule: string | null,
    series: string,
    seq: number,
    now: string,
    creatorActorId: string,
    renewal?: RenewItemInput
  ) {
    const id = prefixedId('itm');
    const { timezone } = await this.getSettings();
    const deadline = deadlineDate(timezone, item.hardDeadlineAt);
    let schedule = seriesSchedule(rule ?? '', timezone, item.schedule, item.remindAt, deadline, item.snoozedUntil);
    const zone = schedule?.timeZone ?? timezone;
    let target = rule ? nextOccurrence(rule, item.remindAt, timezone, Date.parse(now),
      item.snoozedUntil, schedule, deadline) : { hardDeadlineAt: null, remindAt: null, startsAt: now };
    if (renewal) {
      if (renewal.nextDeadline === null) {
        target.hardDeadlineAt = target.remindAt = null;
        schedule = schedule?.surfaceMode === 'forecast_only' ? schedule : null;
      } else if (renewal.nextDeadline || renewal.preset || !rule) {
        const renewed = renewalSchedule(rule, zone, schedule, deadline, item.remindAt, renewal, Date.parse(now));
        schedule = renewed.schedule;
        rule = renewed.rule;
        target = renewed;
      }
      if (renewal.nextRemindAt !== undefined) target.remindAt = renewal.nextRemindAt;
      if (schedule?.surfaceMode === 'forecast_only') target.remindAt = null;
    }
    const horizon = item.horizon === 'today' || item.horizon === 'now' ? 'soon' : item.horizon;
    // Each encrypted field is bound to its own item id. Never reuse the parent's ciphertext.
    const encrypt = async (field: string, text: string | null) => text === null ? null :
      (await this.maybeEncrypt(text, `item:${id}:${field}`, item.visibility === 'private')).value;
    const insert: SqlStatement = {
      sql: `INSERT INTO items (
        id, kind, title, body_md, ai_summary, first_step, status, horizon, list_slug,
        remind_at, remind_origin, recurrence_rule, recurrence_series_id, recurrence_seq,
        snoozed_until, waiting_on, energy_level, effort_min, stance, confidence,
        visibility, encrypted, tags_json, ai_tags_json, contexts_json,
        source_capture_id, source_quote, source_span_start, source_span_end, authored_by,
        sort_rank, etag, created_by_actor_id, created_at, moved_at, updated_at, hard_deadline_at, schedule_json, remind_tier
      ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7, ?8, ?9, ?10, ?11, ?12,
        COALESCE((SELECT MAX(recurrence_seq) FROM items WHERE recurrence_series_id = ?12), ?13) + 1,
        ?14, ?15, ?16, ?17, stance, confidence, ?18, ?19, ?20, ?21, contexts_json,
        source_capture_id, ?22, source_span_start, source_span_end, ?23,
        sort_rank, ?24, ?28, ?25, ?25, ?25, ?29, ?30, ?31
        FROM items WHERE id = ?26 AND version = ?27
        AND NOT EXISTS (SELECT 1 FROM items WHERE recurrence_series_id = ?12 AND id <> ?26
          AND status NOT IN ('done','wont_do','archived'))`,
      params: [
        id, item.kind, await encrypt('title', item.title), await encrypt('body_md', item.bodyMd),
        await encrypt('ai_summary', item.aiSummary), await encrypt('first_step', item.firstStep),
        horizon, item.listSlug, target.remindAt, item.remindOrigin, rule, series, seq,
        target.startsAt, item.waitingOn, item.energyLevel, item.effortMin, item.visibility,
        item.visibility === 'private' ? 1 : 0, JSON.stringify(item.tags), JSON.stringify(item.aiTags),
        await encrypt('source_quote', item.sourceQuote), item.authoredBy, makeEtag(id, 1), now, item.id, item.version,
        creatorActorId, target.hardDeadlineAt, this.safeScheduleJson(schedule), item.remindTier,
      ],
    };
    const statements = [insert, requireOneChange];
    if (item.billing) statements.push(await this.billingWrite(id, item.billing, now));
    statements.push(...await this.itemIndexStatements({ ...item, id, createdAt: now, remindAt: target.remindAt,
      hardDeadlineAt: target.hardDeadlineAt, recurrenceRule: rule }));
    return { id, statements, horizon };
  }

  private async reminderChanged(current: FolioItem, remindAt: string | null, status: ItemStatus,
    remindTier = current.remindTier, becamePrivate = false) {
    const closed = (s: ItemStatus) => ['done', 'archived', 'wont_do'].includes(s);
    const cancel = !!current.remindAt && (becamePrivate || (remindTier === 'passive' && current.remindTier !== 'passive'));
    if (!cancel && remindAt === current.remindAt && closed(status) === closed(current.status)) {
      if (remindTier !== current.remindTier && remindAt && !closed(status)) {
        await this.onReminderChange?.({ messageIds: [], reason: 'schedule' });
      }
      return [];
    }
    const messages = current.remindAt && !closed(current.status)
      ? await this.db.all<{ external_message_id: string }>(
        `SELECT external_message_id FROM reminder_deliveries WHERE item_id = ?1 AND remind_at = ?2
         AND channel IN ('telegram','telegram_nudge') AND external_message_id IS NOT NULL ORDER BY channel`, [current.id, current.remindAt])
      : [];
    const messageIds = messages.map(row => row.external_message_id);
    await this.onReminderChange?.({
      messageIds, reason: cancel ? 'cancelled' : status === 'done' ? 'done' : closed(status) || !remindAt ? 'cancelled'
        : current.remindAt ? 'snoozed' : 'schedule',
    });
    return messageIds;
  }

  /**
   * Mutates an item with optimistic concurrency (`ifMatchEtag`).
   * Enforces per-field scope checks independently and automatically routes high-risk Agent edits
   * (modifying human-written title/body/hardDeadline or any mutation from a `propose_only` token)
   * into a server-verified ChangeProposal!
   */
  async updateItem(
    principal: AuthPrincipal,
    itemId: string,
    rawPatch: unknown,
    opts?: { skipQuotaGuard?: boolean; refreshMovedAt?: boolean }
  ): Promise<UpdateResult> {
    const prepared = await this.prepareUpdate(principal, itemId, rawPatch, opts);
    await this.guardedBatch(prepared.statements);
    return prepared.finish();
  }

  async organizeItems(principal: AuthPrincipal, updates: { itemId: string; ifMatchEtag: string }[], reason?: string) {
    const runId = prefixedId('run');
    if (new Set(updates.map(u => u.itemId)).size !== updates.length || !updates.length || updates.length > 30) {
      throw conflict('Expected 1 to 30 unique items.');
    }
    const plans: Prepared<UpdateResult>[] = [];
    for (const update of updates) {
      plans.push(await this.prepareUpdate(principal, update.itemId, { ...update, runId, reason }, { skipQuotaGuard: true }));
    }
    await enforceAgentWriteGuard(this.db, principal, plans.length);
    await this.guardedBatch(plans.flatMap(plan => plan.statements));
    const results: UpdateResult[] = [];
    for (const plan of plans) results.push(await plan.finish());
    return { runId, results };
  }

  async renewItem(principal: AuthPrincipal, itemId: string, raw: unknown) {
    this.assertDeviceOwner(principal);
    const renewal = RenewItemInputSchema.parse(raw);
    const plan = await this.prepareUpdate(principal, itemId, {
      status: 'done', ifMatchEtag: renewal.ifMatchEtag,
      ...(renewal.stopRenewing ? { recurrenceRule: null, schedule: null } : {}),
    }, { renewal });
    await this.guardedBatch(plan.statements);
    const result = await plan.finish();
    if (result.mode !== 'applied') throw conflict('Renewal requires owner access.');
    return { completedItem: result.item,
      nextItem: result.nextOccurrenceItemId ? await this.getItemDetail(principal, result.nextOccurrenceItemId) : null };
  }

  private async prepareUpdate(
    principal: AuthPrincipal, itemId: string, rawPatch: unknown,
    opts?: { skipQuotaGuard?: boolean; refreshMovedAt?: boolean; planStartAt?: string; renewal?: RenewItemInput }
  ): Promise<Prepared<UpdateResult>> {
    const patch = UpdateItemInputSchema.parse(rawPatch);
    if (patch.billing !== undefined) {
      assertScope(principal, 'billing:write');
      this.requireEncryptionKey();
    }
    const isOwner = isOwnerPrincipal(principal);

    // Check EVERY mutated field's scope independently so setting `status: 'done'` can never piggyback `title`/`listSlug`!
    const hasCompleteStatus = patch.status === 'done' || patch.status === 'open';
    const hasArchiveStatus = patch.status === 'archived' || patch.status === 'wont_do';
    const hasOtherStatus = patch.status !== undefined && !hasCompleteStatus && !hasArchiveStatus;
    const hasOrganizeFields =
      hasOtherStatus ||
      patch.title !== undefined ||
      patch.bodyMd !== undefined ||
      patch.aiSummary !== undefined ||
      patch.firstStep !== undefined ||
      patch.kind !== undefined ||
      patch.horizon !== undefined ||
      patch.listSlug !== undefined ||
      patch.hardDeadlineAt !== undefined ||
      patch.remindAt !== undefined ||
      patch.remindTier !== undefined ||
      patch.recurrenceRule !== undefined ||
      patch.schedule !== undefined ||
      patch.billing !== undefined ||
      patch.snoozedUntil !== undefined ||
      patch.waitingOn !== undefined ||
      patch.energyLevel !== undefined ||
      patch.effortMin !== undefined ||
      patch.visibility !== undefined ||
      patch.tags !== undefined ||
      patch.aiTags !== undefined ||
      patch.rolloverCount !== undefined ||
      (patch.wontDoReason !== undefined && !hasArchiveStatus);

    if (hasCompleteStatus) assertScope(principal, 'tasks:complete');
    if (hasArchiveStatus) assertScope(principal, 'tasks:archive');
    if (hasOrganizeFields || (!hasCompleteStatus && !hasArchiveStatus)) assertScope(principal, 'tasks:organize');

    await this.assertRunIdOwnership(principal, patch.runId);
    if (!opts?.skipQuotaGuard) {
      await enforceAgentWriteGuard(this.db, principal, 1);
    }

    const current = await this.getItemDetail(principal, itemId);

    if (opts?.renewal && ['done', 'archived', 'wont_do'].includes(current.status)) {
      throw conflict('Only active items can be renewed.');
    }

    // Optimistic concurrency guard (mandatory for non-owner tokens!)
    if (!isOwner && !patch.ifMatchEtag) {
      throw new FolioError({
        message: 'Agent updates require `ifMatchEtag` (ETag) for optimistic concurrency safety.',
        type: 'etag_required',
        httpStatus: 428,
        exitCode: 2,
        recoverable: true,
        suggestions: [`Fetch item via get_item_detail('${itemId}') and pass its current etag in ifMatchEtag.`],
      });
    }

    if (patch.ifMatchEtag && normalizeEtag(patch.ifMatchEtag) !== normalizeEtag(current.etag)) {
      throw new FolioError({
        message: `ETag mismatch for item '${itemId}': expected ${current.etag}, got ${patch.ifMatchEtag}.`,
        type: 'etag_mismatch',
        httpStatus: 412,
        exitCode: 5,
        recoverable: true,
        suggestions: [`Re-read item '${itemId}' and retry with its latest ETag (${current.etag}).`],
      });
    }

    if (patch.listSlug) {
      await this.assertListAccessible(principal, patch.listSlug);
    }

    if (!isOwner && patch.visibility === 'private') {
      throw new FolioError({
        message: 'Agent tokens cannot move items into the private encrypted vault.',
        type: 'private_vault_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }

    const runId = patch.runId ?? prefixedId('run');
    const now = new Date().toISOString();
    const nextTitle = patch.title ?? current.title;
    const nextBodyMd = patch.bodyMd ?? current.bodyMd;
    const nextAiSummary = patch.aiSummary !== undefined ? patch.aiSummary : current.aiSummary;
    const nextFirstStep = patch.firstStep !== undefined ? patch.firstStep : current.firstStep;
    const nextKind = patch.kind ?? current.kind;
    const nextStatus = patch.status ?? current.status;
    const nextHorizon = patch.horizon ?? current.horizon;
    const nextListSlug = patch.listSlug ?? current.listSlug;
    let nextHardDeadline = patch.hardDeadlineAt !== undefined ? patch.hardDeadlineAt : current.hardDeadlineAt;
    let nextRemindAt = patch.remindAt !== undefined ? patch.remindAt : current.remindAt;
    let schedule = patch.schedule === undefined ? current.schedule : patch.schedule;
    const rule = patch.recurrenceRule === undefined ? current.recurrenceRule : patch.recurrenceRule;
    if (rule && rule === current.recurrenceRule && JSON.stringify(schedule) === JSON.stringify(current.schedule) &&
        patch.remindAt !== undefined && nextRemindAt !== current.remindAt && nextHardDeadline === current.hardDeadlineAt) {
      const zone = schedule?.timeZone ?? (await this.getSettings()).timezone;
      if (current.remindAt !== null) {
        const frozen = seriesSchedule(rule, zone, current.schedule,
          current.remindAt, current.hardDeadlineAt, current.snoozedUntil);
        if (nextRemindAt !== null) {
          schedule = frozen;
        } else if (frozen) {
          schedule = { ...frozen, reminderLocalTime: null };
        }
      } else if (nextRemindAt !== null && schedule) {
        const tz = schedule.timeZone;
        const newTime = localTime(tz, nextRemindAt);
        const due = deadlineDate(tz, current.hardDeadlineAt);
        const remDay = localDate(tz, Date.parse(nextRemindAt));
        const nextLead = schedule.basis === 'deadline' && due
          ? Math.max(0, Math.min(3650, daysBetween(remDay, due)))
          : schedule.leadDays;
        schedule = { ...schedule, reminderLocalTime: newTime, leadDays: nextLead };
      }
    }
    let billing = patch.billing === undefined ? current.billing : patch.billing;
    if (opts?.renewal && billing) this.requireEncryptionKey();
    // Copying a successor is an internal operation. Never expose this value to a write-only caller.
    if (patch.billing === undefined && !canReadBilling(principal) &&
        (nextStatus === 'done' || patch.schedule !== undefined || patch.remindAt !== undefined)) {
      const stored = await this.db.get<BillingRow>('SELECT * FROM item_billing WHERE item_id=?1', [itemId]);
      if (stored) billing = await this.readBilling(itemId, stored.payload, stored.encrypted);
    }
    if (patch.billing !== undefined && billing?.mode !== 'forecast_only' && schedule?.surfaceMode === 'forecast_only') {
      schedule = { ...schedule, surfaceMode: 'normal' };
    }
    if (patch.schedule?.basis === 'reminder' && patch.schedule.reminderLocalTime && patch.remindAt === undefined) {
      nextRemindAt = atLocalTime(patch.schedule.anchorDate, patch.schedule.timeZone, patch.schedule.reminderLocalTime);
    }
    if (billing?.mode === 'forecast_only' || schedule?.surfaceMode === 'forecast_only') {
      const zone = schedule?.timeZone ?? (await this.getSettings()).timezone;
      if (patch.schedule?.basis === 'deadline' && patch.hardDeadlineAt === undefined) nextHardDeadline ??= patch.schedule.anchorDate;
      if (!nextHardDeadline && nextRemindAt) nextHardDeadline = instantDate(zone, nextRemindAt);
      schedule = { ...(schedule ?? { basis: 'deadline', anchorDate: deadlineDate(zone, nextHardDeadline) ?? localDate(zone),
        timeZone: zone, leadDays: null, reminderLocalTime: null }), surfaceMode: 'forecast_only' };
      nextRemindAt = null;
    } else if (schedule?.basis === 'deadline' && (patch.schedule || patch.hardDeadlineAt || patch.billing?.mode === 'notify')) {
      if (patch.schedule && patch.hardDeadlineAt === undefined) nextHardDeadline ??= schedule.anchorDate;
      if (nextHardDeadline && patch.remindAt === undefined) nextRemindAt = scheduledReminder(nextHardDeadline, schedule);
    }
    const remindTier = patch.remindTier ?? current.remindTier;
    const remindOrigin = isOwner && (patch.remindAt !== undefined || patch.remindTier !== undefined || nextRemindAt !== current.remindAt)
      ? 'human' : current.remindOrigin;
    const generate = !!opts?.renewal && !opts.renewal.stopRenewing;
    const series = rule || generate ? current.recurrenceSeriesId ?? prefixedId('rec')
      : patch.recurrenceRule === undefined ? current.recurrenceSeriesId : null;
    const seq = series ? current.recurrenceSeq ?? 1 : null;
    const deferred = (isOwner || principal.writeMode === 'direct_full') && !opts?.planStartAt && current.movedAt > now;
    let resumeToday = deferred && (patch.horizon === 'today' || patch.horizon === 'now' || patch.horizon === 'evening');
    if (deferred && !resumeToday && nextRemindAt && (patch.remindAt !== undefined || nextRemindAt !== current.remindAt)) {
      const { timezone } = await this.getSettings();
      resumeToday = instantDate(timezone, nextRemindAt) === localDate(timezone, Date.parse(now));
    }
    // Recurring items use snoozedUntil as the occurrence cursor, independent of carryover.
    const nextSnoozedUntil = patch.snoozedUntil !== undefined ? patch.snoozedUntil
      : resumeToday && !rule ? null : current.snoozedUntil;
    // Review effective values, including changes derived from billing and schedule.
    const hasBilling = !!current.billing || (patch.billing === undefined && !!billing) ||
      (!isOwner && !canReadBilling(principal) &&
      (patch.billing !== undefined || patch.snoozedUntil !== undefined || patch.recurrenceRule !== undefined || patch.remindTier !== undefined) &&
      !!await this.db.get('SELECT 1 FROM item_billing WHERE item_id=?1', [itemId]));
    const protectedSchedule = current.authoredBy === 'human' || current.remindOrigin === 'human' || hasBilling;
    const deadlineChanged = nextHardDeadline !== current.hardDeadlineAt;
    const scheduleChanged = schedule !== current.schedule && JSON.stringify(schedule) !== JSON.stringify(current.schedule);
    const touchesSensitiveHumanField = deadlineChanged ||
      (remindTier !== current.remindTier && (protectedSchedule ||
        !!current.schedule || !!current.recurrenceRule || current.hardDeadlineAt !== null)) ||
      (current.authoredBy === 'human' && (nextTitle !== current.title || nextBodyMd !== current.bodyMd)) ||
      (protectedSchedule && (patch.billing !== undefined || nextRemindAt !== current.remindAt ||
        rule !== current.recurrenceRule || nextSnoozedUntil !== current.snoozedUntil)) ||
      (scheduleChanged && (protectedSchedule || !!current.schedule || !!current.remindAt || !!current.recurrenceRule || current.hardDeadlineAt !== null)) ||
      ((current.schedule !== null || current.hardDeadlineAt !== null) && rule !== current.recurrenceRule);

    if (!isOwner && (principal.writeMode === 'propose_only' || (principal.writeMode !== 'direct_full' && touchesSensitiveHumanField))) {
      const { ifMatchEtag: _e, runId: _r, reason: _rsn, ...proposedPatch } = patch;
      const proposal = await this.prepareProposal(
        principal,
        {
          runId: patch.runId,
          agentReason: patch.reason ?? 'High-impact change routed to human review',
          operations: [
            {
              op: deadlineChanged ? 'set_hard_deadline' : 'update_item',
              itemId: current.id,
              ifMatchEtag: current.etag,
              patch: deadlineChanged ? { ...proposedPatch, hardDeadlineAt: nextHardDeadline } : proposedPatch,
            },
          ],
        },
        { skipQuotaGuard: true }
      );
      return { statements: proposal.statements, finish: async () => ({ mode: 'proposed', proposal: await proposal.finish() }) };
    }

    const nextWaitingOn = patch.waitingOn !== undefined ? patch.waitingOn : current.waitingOn;
    const nextEnergy = patch.energyLevel !== undefined ? patch.energyLevel : current.energyLevel;
    const nextEffort = patch.effortMin !== undefined ? patch.effortMin : current.effortMin;
    const nextTags = patch.tags ?? current.tags;
    const nextAiTags = patch.aiTags ?? current.aiTags;
    const nextWontDoReason = patch.wontDoReason !== undefined ? patch.wontDoReason : current.wontDoReason;
    const nextRollover = patch.rolloverCount ?? current.rolloverCount;

    const listMeta = await this.assertListAccessible(principal, nextListSlug);
    const nextVisibility: Visibility =
      patch.visibility === 'private' || listMeta.aiHidden ? 'private' : patch.visibility ?? current.visibility;
    if (current.encrypted && !this.encryptionKey) {
      throw new FolioError({
        message: 'FOLIO_ENCRYPTION_KEY is required before modifying an encrypted private item.',
        type: 'encryption_key_missing',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    this.assertPrivateEncryptionAvailable(nextVisibility);

    // Granola Ink Sovereignty: human owner editing an Agent-created item or its recurrence claims human authorship!
    const nextAuthoredBy: 'human' | 'agent' =
      isOwner &&
      (patch.title !== undefined ||
        patch.bodyMd !== undefined ||
        patch.firstStep !== undefined ||
        patch.recurrenceRule !== undefined || patch.schedule !== undefined || patch.billing !== undefined)
        ? 'human'
        : current.authoredBy;

    // Re-selecting Today explicitly releases a future carryover even when the horizon is unchanged.
    const nextMovedAt = opts?.planStartAt ?? (resumeToday || opts?.refreshMovedAt || nextListSlug !== current.listSlug || nextHorizon !== current.horizon
      ? now : current.movedAt);
    const nextCompletedAt =
      nextStatus === 'done'
        ? current.completedAt ?? now
        : patch.status !== undefined
          ? null
          : current.completedAt;

    const nextVersion = current.version + 1;
    const nextEtag = makeEtag(current.id, nextVersion);
    const shouldEncrypt = nextVisibility === 'private';

    const titleEnc = await this.maybeEncrypt(nextTitle, `item:${current.id}:title`, shouldEncrypt);
    const bodyEnc = await this.maybeEncrypt(nextBodyMd, `item:${current.id}:body_md`, shouldEncrypt);
    const aiSumEnc = nextAiSummary
      ? await this.maybeEncrypt(nextAiSummary, `item:${current.id}:ai_summary`, shouldEncrypt)
      : { value: null };
    const firstStepEnc = nextFirstStep
      ? await this.maybeEncrypt(nextFirstStep, `item:${current.id}:first_step`, shouldEncrypt)
      : { value: null };
    const quoteEnc = current.sourceQuote
      ? await this.maybeEncrypt(current.sourceQuote, `item:${current.id}:source_quote`, shouldEncrypt)
      : { value: null };

    // Atomic compare-and-swap on version eliminates lost-update races when two requests share the same ETag
    const cas: SqlStatement = {
      sql: `UPDATE items
       SET kind = ?1, title = ?2, body_md = ?3, ai_summary = ?4, first_step = ?5,
           status = ?6, horizon = ?7, list_slug = ?8, hard_deadline_at = ?9,
           remind_at = ?10, snoozed_until = ?11, waiting_on = ?12,
           energy_level = ?13, effort_min = ?14, visibility = ?15, encrypted = ?16,
           tags_json = ?17, ai_tags_json = ?18, source_quote = ?19, authored_by = ?20,
           version = ?21, etag = ?22, rollover_count = ?23, wont_do_reason = ?24,
           moved_at = ?25, updated_at = ?26, completed_at = ?27, remind_origin = ?30,
           recurrence_rule = ?31, recurrence_series_id = ?32, recurrence_seq = ?33, schedule_json = ?34, remind_tier = ?35
       WHERE id = ?28 AND version = ?29`,
      params: [
        nextKind,
        titleEnc.value,
        bodyEnc.value,
        aiSumEnc.value,
        firstStepEnc.value,
        nextStatus,
        nextHorizon,
        nextListSlug,
        nextHardDeadline,
        nextRemindAt,
        nextSnoozedUntil,
        nextWaitingOn,
        nextEnergy,
        nextEffort,
        nextVisibility,
        titleEnc.encrypted ? 1 : 0,
        JSON.stringify(nextTags),
        JSON.stringify(nextAiTags),
        quoteEnc.value,
        nextAuthoredBy,
        nextVersion,
        nextEtag,
        nextRollover,
        nextWontDoReason,
        nextMovedAt,
        now,
        nextCompletedAt,
        current.id,
        current.version,
        remindOrigin, rule, series, seq, this.safeScheduleJson(schedule), remindTier,
      ],
    };
    let occurrence: { id: string; statements: SqlStatement[]; horizon: Horizon } | undefined;
    if (nextStatus === 'done' && current.status !== 'done' && (rule || generate) && series && seq) {
      occurrence = await this.prepareOccurrence({
        ...current, billing: billing ?? undefined, schedule, hardDeadlineAt: nextHardDeadline,
        title: nextTitle, bodyMd: nextBodyMd, aiSummary: nextAiSummary, firstStep: nextFirstStep,
        kind: nextKind, horizon: nextHorizon, listSlug: nextListSlug, remindAt: nextRemindAt, remindOrigin, remindTier,
        waitingOn: nextWaitingOn, energyLevel: nextEnergy, effortMin: nextEffort, visibility: nextVisibility,
        tags: nextTags, aiTags: nextAiTags, authoredBy: nextAuthoredBy,
      }, rule, series, seq, now, principal.actorId, opts?.renewal);
    }
    // Reopening a completed recurring item archives any untouched auto-generated future open sibling so max 1 stays open
    const reopeningRecurring =
      ['done', 'wont_do', 'archived'].includes(current.status) &&
      !['done', 'wont_do', 'archived'].includes(nextStatus) &&
      Boolean(current.recurrenceSeriesId);
    const futureOpenSiblings = reopeningRecurring
      ? await this.db.all<ItemRow>(
          `SELECT * FROM items
           WHERE recurrence_series_id = ?1 AND id <> ?2
             AND status NOT IN ('done','wont_do','archived')`,
          [current.recurrenceSeriesId!, current.id]
        )
      : [];
    if (reopeningRecurring) {
      cas.sql += ` AND NOT EXISTS (SELECT 1 FROM items other WHERE other.recurrence_series_id=?36
        AND other.id<>?28 AND other.status NOT IN ('done','wont_do','archived'))`;
      cas.params!.push(current.recurrenceSeriesId);
    }
    if (futureOpenSiblings.some(s => s.version > 1 || (s.recurrence_seq ?? 0) <= (current.recurrenceSeq ?? 0))) {
      throw conflict('下一期已被修改，请先处理同系列中仍在进行的事项。');
    }
    const reopenArchiveStmts: SqlStatement[] = futureOpenSiblings.map((sib) => ({
      sql: `UPDATE items SET status = 'archived', wont_do_reason = 'Reopened prior occurrence', version = version + 1, etag = ?1, updated_at = ?2
            WHERE id = ?3 AND version = ?4`,
      params: [makeEtag(sib.id, sib.version + 1), now, sib.id, sib.version],
    }));

    const statements: SqlStatement[] = [...(occurrence?.statements ?? []),
      ...reopenArchiveStmts.flatMap(stmt => [stmt, requireOneChange]), cas, requireOneChange];
    let auditBeforeBilling: { payload: string; encrypted: number } | null | undefined;
    let auditAfterBilling: { payload: string; encrypted: number } | null | undefined;
    if (patch.billing !== undefined || (shouldEncrypt && !current.encrypted && billing)) {
      const prevRow = patch.billing !== undefined
        ? await this.db.get<{ payload: string; encrypted: number }>('SELECT payload, encrypted FROM item_billing WHERE item_id=?1', [itemId])
        : undefined;
      const bStmt = await this.billingWrite(itemId, billing ?? null, now);
      statements.push(bStmt);
      if (patch.billing !== undefined && (!prevRow || prevRow.encrypted === 1)) {
        auditBeforeBilling = prevRow ? { payload: prevRow.payload, encrypted: 1 } : null;
        auditAfterBilling = billing ? { payload: String(bStmt.params![1]), encrypted: 1 } : null;
      }
    }
    const changed = { ...current, title: nextTitle, bodyMd: nextBodyMd, aiSummary: nextAiSummary, firstStep: nextFirstStep,
      visibility: nextVisibility, listSlug: nextListSlug, hardDeadlineAt: nextHardDeadline, remindAt: nextRemindAt,
      tags: nextTags, aiTags: nextAiTags, recurrenceRule: rule, recurrenceSeriesId: series, recurrenceSeq: seq,
      schedule, status: nextStatus, horizon: nextHorizon, remindOrigin, remindTier, energyLevel: nextEnergy,
      effortMin: nextEffort, wontDoReason: nextWontDoReason };
    statements.push(...await this.itemIndexStatements(changed));
    if (occurrence) statements.push(this.prepareAudit({
      principal, runId, entityType: 'item', entityId: occurrence.id, op: 'item.create', before: null,
      after: { status: 'open', horizon: occurrence.horizon, autoGeneratedRecurrence: true },
      summary: 'Created next occurrence',
    }));
    const redactAudit = current.visibility === 'private' || nextVisibility === 'private' || listMeta.aiHidden;
    const bodyChanged = nextBodyMd !== current.bodyMd;
    const aiSummaryChanged = nextAiSummary !== current.aiSummary;
    const firstStepChanged = nextFirstStep !== current.firstStep;
    const kindChanged = nextKind !== current.kind;
    const waitingOnChanged = nextWaitingOn !== current.waitingOn;
    const rolloverChanged = nextRollover !== current.rolloverCount;
    const aiTagsChanged = JSON.stringify(nextAiTags) !== JSON.stringify(current.aiTags);
    statements.push(this.prepareAudit({
      principal,
      runId,
      entityType: 'item',
      entityId: current.id,
      op: nextStatus === 'done' && current.status !== 'done' ? 'item.complete' : 'item.update',
      before: {
        title: redactAudit ? '[private]' : current.title,
        ...(bodyChanged ? { bodyMd: redactAudit ? '[private]' : current.bodyMd } : {}),
        ...(aiSummaryChanged ? { aiSummary: redactAudit ? '[private]' : current.aiSummary } : {}),
        ...(firstStepChanged ? { firstStep: redactAudit ? '[private]' : current.firstStep } : {}),
        ...(kindChanged ? { kind: current.kind } : {}),
        ...(waitingOnChanged ? { waitingOn: redactAudit ? '[private]' : current.waitingOn } : {}),
        ...(rolloverChanged ? { rolloverCount: current.rolloverCount } : {}),
        ...(auditBeforeBilling !== undefined ? { billingState: auditBeforeBilling } : {}),
        status: current.status,
        horizon: current.horizon,
        movedAt: current.movedAt, snoozedUntil: current.snoozedUntil,
        listSlug: current.listSlug,
        hardDeadlineAt: current.hardDeadlineAt, schedule: current.schedule,
        remindAt: current.remindAt, remindOrigin: current.remindOrigin, remindTier: current.remindTier, recurrenceRule: current.recurrenceRule,
        recurrenceSeriesId: current.recurrenceSeriesId, recurrenceSeq: current.recurrenceSeq,
        energyLevel: current.energyLevel,
        effortMin: current.effortMin,
        tags: current.tags,
        ...(aiTagsChanged ? { aiTags: current.aiTags } : {}),
        wontDoReason: current.wontDoReason,
      },
      after: {
        title: redactAudit ? '[private]' : changed.title,
        ...(bodyChanged ? { bodyMd: redactAudit ? '[private]' : changed.bodyMd } : {}),
        ...(aiSummaryChanged ? { aiSummary: redactAudit ? '[private]' : changed.aiSummary } : {}),
        ...(firstStepChanged ? { firstStep: redactAudit ? '[private]' : changed.firstStep } : {}),
        ...(kindChanged ? { kind: nextKind } : {}),
        ...(waitingOnChanged ? { waitingOn: redactAudit ? '[private]' : nextWaitingOn } : {}),
        ...(rolloverChanged ? { rolloverCount: nextRollover } : {}),
        status: changed.status,
        horizon: changed.horizon,
        movedAt: nextMovedAt, snoozedUntil: nextSnoozedUntil,
        listSlug: changed.listSlug,
        hardDeadlineAt: changed.hardDeadlineAt, schedule: changed.schedule,
        ...(patch.billing !== undefined ? { billingChanged: true, ...(auditAfterBilling !== undefined ? { billingState: auditAfterBilling } : {}) } : {}),
        remindAt: changed.remindAt, remindOrigin: changed.remindOrigin, remindTier, recurrenceRule: changed.recurrenceRule,
        recurrenceSeriesId: changed.recurrenceSeriesId, recurrenceSeq: changed.recurrenceSeq,
        energyLevel: changed.energyLevel,
        effortMin: changed.effortMin,
        tags: changed.tags,
        ...(aiTagsChanged ? { aiTags: changed.aiTags } : {}),
        wontDoReason: changed.wontDoReason,
      },
      reason: patch.reason ?? null,
      summary: `Updated ${redactAudit ? '[private]' : changed.title}`,
    }));

    const finish = async (): Promise<UpdateResult> => {
      for (const sib of futureOpenSiblings) {
        if (sib.remind_at) {
          await this.reminderChanged(await this.hydrateItem(sib, false), sib.remind_at, 'archived');
        }
      }

      const nextOccurrenceItemId = occurrence?.id;
      const becamePrivate = (nextVisibility === 'private' && current.visibility !== 'private') ||
        (listMeta.aiHidden && nextListSlug !== current.listSlug);
      const cancelledTelegramMessageIds = await this.reminderChanged(current, nextRemindAt, nextStatus, remindTier, becamePrivate);
      if (nextOccurrenceItemId) {
        const child = await this.getItemDetail(OWNER_PRINCIPAL, nextOccurrenceItemId);
        await this.mirrorItemToArchive(child);
      }
      const stmts: SqlStatement[] = [];

      // If visibility changed between standard <-> private, re-encrypt/decrypt child steps & annotations
      if (nextVisibility !== current.visibility) {
        for (const s of current.steps ?? []) {
          const sEnc = await this.maybeEncrypt(s.title, `step:${s.id}:title`, shouldEncrypt);
          stmts.push({ sql: `UPDATE steps SET title = ?1 WHERE id = ?2`, params: [sEnc.value, s.id] });
        }
        for (const a of current.annotations ?? []) {
          const aEnc = await this.maybeEncrypt(a.content, `annotation:${a.id}:content`, shouldEncrypt);
          stmts.push({ sql: `UPDATE annotations SET content = ?1 WHERE id = ?2`, params: [aEnc.value, a.id] });
        }
      }

      // When moving an item into private vault, redact plaintext fields from prior audit_events for this item
      if (current.visibility !== 'private' && nextVisibility === 'private') {
        const priorAuditRows = await this.db.all<{ seq: number; before_json: string | null; after_json: string }>(
          `SELECT seq, before_json, after_json FROM audit_events WHERE entity_type = 'item' AND entity_id = ?1`,
          [current.id]
        );
        const redactObj = (raw: string | null): string | null => {
          if (!raw) return null;
          try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            for (const k of ['title', 'bodyMd', 'aiSummary', 'firstStep', 'waitingOn', 'sourceQuote', 'wontDoReason']) {
              if (k in obj && obj[k] !== null && obj[k] !== undefined) obj[k] = '[private]';
            }
            delete obj.billingState;
            return JSON.stringify(obj);
          } catch {
            return raw;
          }
        };
        for (const ar of priorAuditRows) {
          stmts.push({
            sql: `UPDATE audit_events SET before_json = ?1, after_json = ?2 WHERE seq = ?3`,
            params: [redactObj(ar.before_json), redactObj(ar.after_json) ?? '{}', ar.seq],
          });
        }
        // Also redact any proposals referencing this item so historical serverDiffSummary/beforeSnapshot never leak plaintext
        const allProposals = await this.db.all<{ id: string; operations_json: string }>(
          `SELECT id, operations_json FROM proposals`
        );
        for (const pr of allProposals) {
          try {
            const ops = JSON.parse(pr.operations_json) as ProposalOperation[];
            if (!ops.some((op) => op.itemId === current.id)) continue;
            const redactedOps = ops.map((op) => {
              if (op.itemId !== current.id) return op;
              const cleanPatch = { ...op.patch };
              const cleanBefore = op.beforeSnapshot ? { ...op.beforeSnapshot } : undefined;
              for (const k of ['title', 'bodyMd', 'aiSummary', 'firstStep', 'wontDoReason']) {
                if (k in cleanPatch && cleanPatch[k] != null) cleanPatch[k] = '[private]';
                if (cleanBefore && k in cleanBefore && cleanBefore[k] != null) cleanBefore[k] = '[private]';
              }
              return { ...op, patch: cleanPatch, ...(cleanBefore ? { beforeSnapshot: cleanBefore } : {}) };
            });
            stmts.push({
              sql: `UPDATE proposals SET server_diff_summary = ?1, operations_json = ?2 WHERE id = ?3`,
              params: ['涉及私密条目，内容已脱敏', JSON.stringify(redactedOps), pr.id],
            });
          } catch {
            // ignore malformed legacy JSON
          }
        }
        // Re-encrypt any plaintext attachments linked to this item when moving standard -> private!
        const plainAtts = await this.db.all<AttachmentRow>(
          `SELECT * FROM attachments WHERE item_id = ?1 AND encrypted = 0`,
          [current.id]
        );
        for (const att of plainAtts) {
          const oldKey = att.storage_key;
          const newKey = `attachments/${att.id}.enc`;
          if (this.archive.backendName !== 'none') {
            const rawBytes = await this.archive.get(oldKey);
            if (rawBytes) {
              const encBlob = await encryptBinaryBlob(this.encryptionKey!, rawBytes, `attachment:${att.id}`);
              await this.archive.put(newKey, encBlob, { contentType: 'application/octet-stream' });
              if (oldKey !== newKey) {
                await this.archive.delete(oldKey).catch(() => {});
              }
            }
          }
          const encFn = await this.maybeEncrypt(att.filename, `attachment:${att.id}:filename`, true);
          const encTr = att.transcript
            ? await this.maybeEncrypt(att.transcript, `attachment:${att.id}:transcript`, true)
            : { value: null };
          stmts.push({
            sql: `UPDATE attachments SET visibility = 'private', encrypted = 1, storage_key = ?1, filename = ?2, transcript = ?3 WHERE id = ?4`,
            params: [newKey, encFn.value, encTr.value, att.id],
          });
        }
      }

      if (stmts.length > 0) {
        await this.db.batch(stmts);
      }

      // Delete old plaintext mirror synchronously when moving to private vault (zero privacy window);
      // offload plain horizon-move mirror cleanup to background side-effect.
      if (this.archive.backendName !== 'none') {
        const oldMirrorKey = `mirror/items/${current.horizon}/${current.id}.md`;
        if (nextVisibility === 'private') {
          await this.archive.delete(oldMirrorKey).catch(() => {});
        } else if (nextHorizon !== current.horizon) {
          await this.runSideEffect(() => this.archive.delete(oldMirrorKey).catch(() => {}));
        }
      }

      const updated = await this.getItemDetail(principal, current.id);
      await this.mirrorItemToArchive(updated);
      return { mode: 'applied', item: updated, runId, cancelledTelegramMessageIds, nextOccurrenceItemId };
    };
    return { statements, finish };
  }

  async toggleStep(
    principal: AuthPrincipal,
    itemId: string,
    stepId: string,
    rawPatch: unknown
  ): Promise<FolioItem> {
    const patch = ToggleStepInputSchema.parse(rawPatch);
    const isOwner = isOwnerPrincipal(principal);
    this.assertNotProposeOnly(principal, 'step:update');

    if (patch.acceptanceState !== undefined) {
      assertHumanOnly(principal, 'proposals:approve');
    }
    if (patch.isDone !== undefined) {
      assertScope(principal, 'tasks:complete');
    }
    if (patch.title !== undefined) {
      assertScope(principal, 'tasks:organize');
    }
    if (patch.isDone === undefined && patch.title === undefined && patch.acceptanceState === undefined) {
      assertScope(principal, 'tasks:complete');
    }

    await enforceAgentWriteGuard(this.db, principal, 1);
    const item = await this.getItemDetail(principal, itemId);

    if (!isOwner) {
      if (!patch.ifMatchEtag) {
        throw new FolioError({
          message: 'Agent step updates require parent item `ifMatchEtag`.',
          type: 'etag_required',
          httpStatus: 428,
          exitCode: 2,
        });
      }
      if (normalizeEtag(patch.ifMatchEtag) !== normalizeEtag(item.etag)) {
        throw new FolioError({
          message: `ETag mismatch for item '${itemId}': expected ${item.etag}, got ${patch.ifMatchEtag}.`,
          type: 'etag_mismatch',
          httpStatus: 412,
          exitCode: 5,
        });
      }
    }

    const step = (item.steps ?? []).find((s) => s.id === stepId);
    if (!step) {
      throw new FolioError({ message: `Step '${stepId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (!isOwner && patch.title !== undefined && step.authoredBy === 'human') {
      throw new FolioError({
        message: 'Agent tokens cannot directly rewrite human-authored step titles.',
        type: 'human_ink_protected',
        httpStatus: 403,
        exitCode: 4,
      });
    }

    const now = new Date().toISOString();
    const nextDone = patch.isDone !== undefined ? (patch.isDone ? 1 : 0) : step.isDone ? 1 : 0;
    const nextAcc = patch.acceptanceState ?? step.acceptanceState;
    const nextTitle = patch.title ?? step.title;
    const nextAuthored = isOwner && patch.title !== undefined ? 'human' : step.authoredBy;
    const titleEnc = await this.maybeEncrypt(nextTitle, `step:${stepId}:title`, item.visibility === 'private');

    await this.db.run(
      `UPDATE steps SET is_done = ?1, acceptance_state = ?2, title = ?3, authored_by = ?4, updated_at = ?5 WHERE id = ?6`,
      [nextDone, nextAcc, titleEnc.value, nextAuthored, now, stepId]
    );
    const isPrivate = item.visibility === 'private';
    await this.recordAuditAndBumpRev({
      principal,
      entityType: 'step',
      entityId: stepId,
      op: 'step.update',
      before: { isDone: step.isDone, acceptanceState: step.acceptanceState, title: isPrivate ? '[private]' : step.title },
      after: { isDone: nextDone === 1, acceptanceState: nextAcc, title: isPrivate ? '[private]' : nextTitle },
      summary: isPrivate ? 'Updated private step' : `Updated step: ${nextTitle}`,
    });
    return this.getItemDetail(principal, itemId);
  }

  async addStep(
    principal: AuthPrincipal,
    itemId: string,
    rawInput: unknown
  ): Promise<FolioItem> {
    assertScope(principal, 'tasks:annotate');
    this.assertNotProposeOnly(principal, 'step:create');
    const input = AddStepInputSchema.parse(rawInput);
    await enforceAgentWriteGuard(this.db, principal, 1);

    const item = await this.getItemDetail(principal, itemId);
    this.assertPrivateEncryptionAvailable(item.visibility);

    const steps = item.steps ?? [];
    const prevRank = steps.length > 0 ? steps[steps.length - 1]!.sortRank : null;
    const now = new Date().toISOString();
    const stepId = prefixedId('stp');
    const authoredBy = isOwnerPrincipal(principal) ? 'human' : 'agent';
    const titleEnc = await this.maybeEncrypt(input.title, `step:${stepId}:title`, item.visibility === 'private');

    await this.db.run(
      `INSERT INTO steps (
        id, item_id, title, is_done, is_starter, effort_min, sort_rank,
        acceptance_state, authored_by, created_by_actor_id, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      [
        stepId,
        item.id,
        titleEnc.value,
        input.isStarter ? 1 : 0,
        input.effortMin ?? null,
        rankAfter(prevRank),
        authoredBy === 'human' ? 'accepted' : 'proposed',
        authoredBy,
        principal.actorId,
        now,
        now,
      ]
    );
    const isPrivate = item.visibility === 'private';
    await this.recordAuditAndBumpRev({
      principal,
      entityType: 'step',
      entityId: stepId,
      op: 'step.create',
      before: null,
      after: { itemId: item.id, title: isPrivate ? '[private]' : input.title },
      summary: isPrivate ? 'Added private step' : `Added step: ${input.title}`,
    });
    return this.getItemDetail(principal, itemId);
  }

  // ==================== PROPOSALS (SERVER-GENERATED DIFFS) ====================

  async createProposal(
    principal: AuthPrincipal,
    rawInput: unknown,
    internalOpts?: { skipQuotaGuard?: boolean }
  ): Promise<ChangeProposal> {
    const plan = await this.prepareProposal(principal, rawInput, internalOpts);
    await this.guardedBatch(plan.statements);
    return plan.finish();
  }

  private async proposalOperations(principal: AuthPrincipal, id: string, ops: ProposalOperation[]) {
    return Promise.all(ops.map(async (op, index) => {
      const patch = { ...op.patch };
      if (!canReadBilling(principal)) delete patch.billing;
      else if (typeof patch.billing === 'string') {
        patch.billing = ItemBillingSchema.parse(JSON.parse(await decryptField(this.requireEncryptionKey(), patch.billing,
          `proposal:${id}:${index}:billing:v1`)));
      }
      return { ...op, patch };
    }));
  }

  private async prepareProposal(principal: AuthPrincipal, rawInput: unknown, internalOpts?: { skipQuotaGuard?: boolean })
    : Promise<Prepared<ChangeProposal>> {
    const isOwner = isOwnerPrincipal(principal);
    if (!isOwner) {
      if (!principal.scopes.has('proposals:create') && !principal.scopes.has('tasks:organize')) {
        assertScope(principal, 'proposals:create');
      }
    }
    const input = CreateProposalInputSchema.parse(rawInput);
    await this.assertRunIdOwnership(principal, input.runId);
    if (!isOwner && !internalOpts?.skipQuotaGuard) {
      await enforceAgentWriteGuard(this.db, principal, 1);
    }

    const enrichedOps: ProposalOperation[] = [];
    const summaryLines: string[] = [];
    const settings = await this.getSettings();
    const zone = settings.timezone || 'UTC';
    const listRows = await this.db.all<{ slug: string; name: string; ai_hidden: number }>(`SELECT slug, name, ai_hidden FROM lists`);
    const listNames = new Map(listRows.map((l) => [l.slug, l.name]));

    // Deterministically generate human-readable diff summary on server (never trust Agent prose alone!)
    for (const op of input.operations.slice(0, 50)) {
      const target = await this.getItemDetail(principal, op.itemId);
      if (op.patch.listSlug) {
        await this.assertListAccessible(principal, op.patch.listSlug);
      }
      if (!isOwner && op.patch.visibility === 'private') {
        throw new FolioError({
          message: 'Agent proposals cannot target the private encrypted vault.',
          type: 'private_vault_restricted',
          httpStatus: 403,
          exitCode: 4,
        });
      }
      const changedFields: string[] = [];
      const beforeSnapshot: Record<string, unknown> = {};
      const isPrivateTarget = target.visibility === 'private' || listRows.some(list => list.slug === target.listSlug && list.ai_hidden);
      for (const [k, v] of Object.entries(op.patch)) {
        if (v === undefined) continue;
        if (k === 'billing') {
          assertScope(principal, 'billing:write');
          this.requireEncryptionKey();
          changedFields.push('账单信息已变更');
          continue;
        }
        const oldVal = (target as unknown as Record<string, unknown>)[k];
        beforeSnapshot[k] = oldVal ?? null;
        if (JSON.stringify(oldVal) !== JSON.stringify(v) && !isPrivateTarget) {
          changedFields.push(formatProposalFieldDiff(k, oldVal ?? null, v, zone, listNames));
        }
      }
      enrichedOps.push({
        op: op.op,
        itemId: op.itemId,
        ifMatchEtag: op.ifMatchEtag,
        patch: op.patch as Record<string, unknown>,
        beforeSnapshot,
      });
      if (isPrivateTarget) {
        summaryLines.push('私密条目：内容已脱敏');
      } else {
        summaryLines.push(
          `「${target.title}」：${changedFields.length > 0 ? changedFields.join('；') : '无变更'}`
        );
      }
    }

    const id = prefixedId('prp');
    const runId = input.runId ?? prefixedId('run');
    const now = new Date().toISOString();
    const serverDiffSummary = summaryLines.join('\n');

    const stored = await Promise.all(enrichedOps.map(async (op, index) => {
      if (!op.patch.billing) return op;
      const billing = await encryptField(this.requireEncryptionKey(), JSON.stringify(op.patch.billing), `proposal:${id}:${index}:billing:v1`);
      return { ...op, patch: { ...op.patch, billing } };
    }));
    const statements: SqlStatement[] = [{
      sql: `INSERT INTO proposals (
        id, run_id, actor_id, token_id, status, server_diff_summary, agent_reason, operations_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8)`,
      params: [id, runId, principal.actorId, principal.tokenId, serverDiffSummary,
        input.agentReason ?? null, JSON.stringify(stored), now],
    }];
    statements.push(this.prepareAudit({
      principal, runId, entityType: 'proposal', entityId: id, op: 'proposal.create', before: null,
      after: { operationCount: enrichedOps.length, serverDiffSummary }, reason: input.agentReason ?? null,
      summary: `Agent proposed ${enrichedOps.length} change(s)`,
    }));
    return { statements, finish: async () => {
      return {
        id, runId, actorId: principal.actorId, tokenId: principal.tokenId, status: 'pending',
        serverDiffSummary, agentReason: input.agentReason ?? null,
        operations: await this.proposalOperations(principal, id, enrichedOps), createdAt: now, resolvedAt: null,
      };
    } };
  }

  async listProposals(principal: AuthPrincipal, status?: ChangeProposal['status']): Promise<ChangeProposal[]> {
    assertScope(principal, 'proposals:read');
    const isOwner = isOwnerPrincipal(principal);
    let rows: ProposalRow[];
    if (isOwner) {
      rows = status
        ? await this.db.all<ProposalRow>(`SELECT * FROM proposals WHERE status = ?1 ORDER BY created_at DESC LIMIT 100`, [status])
        : await this.db.all<ProposalRow>(`SELECT * FROM proposals ORDER BY created_at DESC LIMIT 100`);
    } else {
      rows = status
        ? await this.db.all<ProposalRow>(
            `SELECT * FROM proposals WHERE token_id = ?1 AND status = ?2 ORDER BY created_at DESC LIMIT 100`,
            [principal.tokenId, status]
          )
        : await this.db.all<ProposalRow>(
            `SELECT * FROM proposals WHERE token_id = ?1 ORDER BY created_at DESC LIMIT 100`,
            [principal.tokenId]
          );
    }

    const parsed = rows.map(row => ({ row, ops: JSON.parse(row.operations_json) as ProposalOperation[] }));
    const visibility = !isOwner && rows.length
      ? await this.itemVisibility(principal, parsed.flatMap(({ ops }) => ops.map(op => op.itemId)))
      : new Map<string, boolean>();
    const out: ChangeProposal[] = [];

    for (const { row: r, ops } of parsed) {
      if (!isOwner && ops.some(op => !visibility.get(op.itemId))) continue;
      out.push({
        id: r.id,
        runId: r.run_id,
        actorId: r.actor_id,
        tokenId: r.token_id,
        status: r.status,
        serverDiffSummary: r.server_diff_summary,
        agentReason: r.agent_reason,
        operations: await this.proposalOperations(principal, r.id, ops),
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
      });
    }
    return out;
  }

  async approveProposal(principal: AuthPrincipal, proposalId: string): Promise<{ proposal: ChangeProposal; appliedItems: FolioItem[] }> {
    assertHumanOnly(principal, 'proposals:approve');
    const row = await this.db.get<ProposalRow>(`SELECT * FROM proposals WHERE id = ?1`, [proposalId]);
    if (!row) {
      throw new FolioError({ message: `Proposal '${proposalId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (row.status !== 'pending') {
      throw new FolioError({
        message: `Proposal '${proposalId}' is already ${row.status}.`,
        type: 'proposal_not_pending',
        httpStatus: 409,
        exitCode: 5,
      });
    }

    const stored = JSON.parse(row.operations_json) as ProposalOperation[];
    if (stored.some(op => op.patch.billing !== undefined)) assertScope(principal, 'billing:write');
    const ops = await this.proposalOperations(OWNER_PRINCIPAL, row.id, stored);
    // Pre-verify every operation's ETag in parallel before mutating anything (fail-closed)
    const uniqueItemIds = [...new Set(ops.map((op) => op.itemId))];
    const preTargets = await Promise.all(uniqueItemIds.map((itemId) => this.getItemDetail(OWNER_PRINCIPAL, itemId)));
    const targetById = new Map(uniqueItemIds.map((id, i) => [id, preTargets[i]!]));
    for (const op of ops) {
      const target = targetById.get(op.itemId)!;
      if (op.ifMatchEtag && normalizeEtag(op.ifMatchEtag) !== normalizeEtag(target.etag)) {
        const conflict = await this.db.run(`UPDATE proposals SET status = 'conflicted', resolved_at = ?1 WHERE id = ?2 AND status = 'pending'`, [
          new Date().toISOString(),
          proposalId,
        ]);
        if (conflict.changes) {
          await this.recordAuditAndBumpRev({
            principal, runId: row.run_id, entityType: 'proposal', entityId: proposalId, op: 'proposal.conflict',
            before: { status: 'pending' }, after: { status: 'conflicted' },
          });
        }
        throw new FolioError({
          message: `Proposal conflicted: item '${op.itemId}' changed since proposal was created.`,
          type: 'etag_mismatch',
          httpStatus: 412,
          exitCode: 5,
        });
      }
    }

    const now = new Date().toISOString();
    const appliedItems: FolioItem[] = [];
    if (uniqueItemIds.length === ops.length) {
      // Fast atomic path: prepare all distinct item updates in parallel and commit in ONE D1 batch.
      const plans = await Promise.all(
        ops.map((op) =>
          this.prepareUpdate(
            OWNER_PRINCIPAL,
            op.itemId,
            {
              ...(op.patch as Record<string, unknown>),
              ifMatchEtag: op.ifMatchEtag,
              runId: row.run_id,
              reason: `Approved proposal ${proposalId}`,
            },
            { skipQuotaGuard: true }
          )
        )
      );
      const statements: MutationStatement[] = [
        ...plans.flatMap((plan) => plan.statements),
        {
          sql: `UPDATE proposals SET status = 'approved', resolved_at = ?1 WHERE id = ?2 AND status = 'pending'`,
          params: [now, proposalId],
        },
        requireOneChange,
        this.prepareAudit({
          principal,
          runId: row.run_id,
          entityType: 'proposal',
          entityId: proposalId,
          op: 'proposal.approve',
          before: { status: 'pending' },
          after: { status: 'approved', appliedCount: plans.length },
        }),
      ];
      try {
        await this.guardedBatch(statements);
      } catch (err) {
        if (err instanceof FolioError && err.httpStatus === 412) {
          const latest = await this.db.get<{ status: string }>(`SELECT status FROM proposals WHERE id = ?1`, [proposalId]);
          if (latest && latest.status !== 'pending') {
            throw new FolioError({
              message: `Proposal '${proposalId}' was concurrently resolved.`,
              type: 'proposal_not_pending',
              httpStatus: 409,
              exitCode: 5,
            });
          }
        }
        throw err;
      }
      const results = await Promise.all(plans.map((plan) => plan.finish()));
      for (const res of results) {
        if (res.mode === 'applied') {
          if (!canReadBilling(principal)) delete res.item.billing;
          appliedItems.push(res.item);
        }
      }
    } else {
      // Fallback when multiple operations in one proposal sequentially touch the same item.
      const latestEtagByItem = new Map<string, string>();
      for (const op of ops) {
        const effectiveEtag = latestEtagByItem.get(op.itemId) ?? op.ifMatchEtag;
        const res = await this.updateItem(OWNER_PRINCIPAL, op.itemId, {
          ...(op.patch as Record<string, unknown>),
          ifMatchEtag: effectiveEtag,
          runId: row.run_id,
          reason: `Approved proposal ${proposalId}`,
        });
        if (res.mode === 'applied') {
          latestEtagByItem.set(op.itemId, res.item.etag);
          if (!canReadBilling(principal)) delete res.item.billing;
          appliedItems.push(res.item);
        }
      }
      const markRes = await this.db.run(
        `UPDATE proposals SET status = 'approved', resolved_at = ?1 WHERE id = ?2 AND status = 'pending'`,
        [now, proposalId]
      );
      if (markRes.changes !== 1) {
        throw new FolioError({
          message: `Proposal '${proposalId}' was concurrently resolved.`,
          type: 'proposal_not_pending',
          httpStatus: 409,
          exitCode: 5,
        });
      }
      await this.recordAuditAndBumpRev({
        principal,
        runId: row.run_id,
        entityType: 'proposal',
        entityId: proposalId,
        op: 'proposal.approve',
        before: { status: 'pending' },
        after: { status: 'approved', appliedCount: appliedItems.length },
      });
    }

    return {
      proposal: {
        id: row.id,
        runId: row.run_id,
        actorId: row.actor_id,
        tokenId: row.token_id,
        status: 'approved',
        serverDiffSummary: row.server_diff_summary,
        agentReason: row.agent_reason,
        operations: await this.proposalOperations(principal, row.id, ops),
        createdAt: row.created_at,
        resolvedAt: now,
      },
      appliedItems,
    };
  }

  async rejectProposal(principal: AuthPrincipal, proposalId: string): Promise<ChangeProposal> {
    assertHumanOnly(principal, 'proposals:approve');
    const row = await this.db.get<ProposalRow>(`SELECT * FROM proposals WHERE id = ?1`, [proposalId]);
    if (!row) {
      throw new FolioError({ message: `Proposal '${proposalId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (row.status !== 'pending') {
      throw new FolioError({
        message: `Proposal '${proposalId}' is already ${row.status}.`,
        type: 'proposal_not_pending',
        httpStatus: 409,
        exitCode: 5,
      });
    }
    const now = new Date().toISOString();
    const updRes = await this.db.run(
      `UPDATE proposals SET status = 'rejected', resolved_at = ?1 WHERE id = ?2 AND status = 'pending'`,
      [now, proposalId]
    );
    if (updRes.changes !== 1) {
      throw new FolioError({
        message: `Proposal '${proposalId}' was concurrently resolved.`,
        type: 'proposal_not_pending',
        httpStatus: 409,
        exitCode: 5,
      });
    }
    await this.recordAuditAndBumpRev({
      principal,
      runId: row.run_id,
      entityType: 'proposal',
      entityId: proposalId,
      op: 'proposal.reject',
      before: { status: row.status },
      after: { status: 'rejected' },
    });
    return {
      id: row.id,
      runId: row.run_id,
      actorId: row.actor_id,
      tokenId: row.token_id,
      status: 'rejected',
      serverDiffSummary: row.server_diff_summary,
      agentReason: row.agent_reason,
      operations: await this.proposalOperations(principal, row.id, JSON.parse(row.operations_json) as ProposalOperation[]),
      createdAt: row.created_at,
      resolvedAt: now,
    };
  }

  // ==================== ATOMIC CONFLICT-SAFE RUN ROLLBACK ====================

  async listAgentRuns(principal: AuthPrincipal, rawLimit = 30): Promise<AgentRunSummary[]> {
    assertScope(principal, 'tasks:read');
    const limit = sanitizeLimit(rawLimit, 30, 100);
    const isOwner = isOwnerPrincipal(principal);
    const [rows, revertRows] = await Promise.all([
      this.db.all<AuditRow & { token_prefix?: string | null }>(
        `SELECT e.*, a.display_name AS actor_name, a.kind AS actor_kind, t.prefix AS token_prefix
         FROM audit_events e
         LEFT JOIN actors a ON a.id = e.actor_id
         LEFT JOIN tokens t ON t.id = e.token_id
         WHERE e.run_id IS NOT NULL ${isOwner ? '' : 'AND e.token_id = ?1'}
         ORDER BY e.seq DESC LIMIT 300`, isOwner ? [] : [principal.tokenId]),
      this.db.all<{ reverts_run_id: string; created_at: string }>(
        'SELECT reverts_run_id, created_at FROM audit_events WHERE reverts_run_id IS NOT NULL'),
    ]);
    const revertedSet = new Map<string, string>();
    for (const r of revertRows) {
      if (r.reverts_run_id) revertedSet.set(r.reverts_run_id, r.created_at);
    }

    const grouped = new Map<string, AgentRunSummary>();
    for (const r of rows) {
      if (!r.run_id) continue;
      const evt: AuditEvent = {
        seq: r.seq,
        eventId: r.event_id,
        runId: r.run_id,
        hlc: r.hlc,
        actorId: r.actor_id,
        actorName: r.actor_name ?? r.actor_id,
        actorKind: r.actor_kind ?? 'agent',
        tokenId: r.token_id,
        entityType: r.entity_type,
        entityId: r.entity_id,
        op: r.op,
        before: r.before_json ? (({ billingState: _b, ...rest }) => rest)(JSON.parse(r.before_json) as Record<string, unknown>) : null,
        after: (({ billingState: _a, ...rest }) => rest)(JSON.parse(r.after_json) as Record<string, unknown>),
        reason: r.reason,
        revertsRunId: r.reverts_run_id,
        createdAt: r.created_at,
      };

      let run = grouped.get(r.run_id);
      if (!run) {
        run = {
          runId: r.run_id,
          actorId: r.actor_id,
          actorName: evt.actorName,
          tokenPrefix: r.token_prefix ?? null,
          createdAt: r.created_at,
          eventCount: 0,
          addedCount: 0,
          modifiedCount: 0,
          archivedCount: 0,
          sourceCaptureIds: [],
          reverted: revertedSet.has(r.run_id),
          revertedAt: revertedSet.get(r.run_id) ?? null,
          events: [],
        };
        grouped.set(r.run_id, run);
      }

      run.eventCount += 1;
      run.events.push(evt);
      if (evt.op === 'item.create') {
        run.addedCount += 1;
        const sc = evt.after.sourceCaptureId;
        if (typeof sc === 'string' && !run.sourceCaptureIds.includes(sc)) {
          run.sourceCaptureIds.push(sc);
        }
      } else if (evt.op === 'item.update' || evt.op === 'item.annotate') {
        if (evt.after.status === 'archived' || evt.after.status === 'wont_do') run.archivedCount += 1;
        else run.modifiedCount += 1;
      }
    }

    return Array.from(grouped.values()).slice(0, limit);
  }

  /**
   * Conflict-safe atomic rollback for an Agent run:
   * - Agents may ONLY rollback runs created by their own token and never touch private/disallowed items.
   * - Checks EVERY mutated field before reverting so subsequent human edits are NEVER overwritten!
   * - Re-indexes FTS and refreshes archive mirror after reverting.
   * - Appends a permanent `run.revert` audit entry (never erases audit history).
   */
  async rollbackRun(
    principal: AuthPrincipal,
    runId: string
  ): Promise<{ runId: string; revertedCount: number; skippedConflicts: Array<{ entityId: string; reason: string }> }> {
    const isOwner = isOwnerPrincipal(principal);
    if (!isOwner) {
      assertScope(principal, 'runs:rollback');
      this.assertNotProposeOnly(principal, 'runs:rollback');
      await enforceAgentWriteGuard(this.db, principal, 1);
    }

    const events = await this.db.all<AuditRow>(
      `SELECT * FROM audit_events WHERE run_id = ?1 ORDER BY seq DESC`,
      [runId]
    );
    if (events.length === 0) {
      throw new FolioError({ message: `Run '${runId}' not found.`, type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (!isOwner && events.some((e) => e.token_id !== principal.tokenId)) {
      throw new FolioError({
        message: 'Agent tokens can only roll back their own runs.',
        type: 'forbidden_rollback',
        httpStatus: 403,
        exitCode: 4,
      });
    }

    const hiddenLists = isOwner ? new Set<string>() : await this.getHiddenListSlugs();
    let revertedCount = 0;
    const skippedConflicts: Array<{ entityId: string; reason: string }> = [];
    const skippedSourceCaptures = new Set<string>();
    const deferredCaptureEvents: AuditRow[] = [];
    const now = new Date().toISOString();

    // Archive generated children before restoring a completed parent.
    const generated = (evt: AuditRow) => evt.op === 'item.create' && JSON.parse(evt.after_json).autoGeneratedRecurrence === true;
    events.sort((a, b) => Number(generated(b)) - Number(generated(a)));
    for (const evt of events) {
      if (evt.entity_type === 'capture' && evt.op === 'capture.triage_state') {
        deferredCaptureEvents.push(evt);
        continue;
      }
      const before = evt.before_json ? (JSON.parse(evt.before_json) as Record<string, unknown>) : null;
      const after = JSON.parse(evt.after_json) as Record<string, unknown>;

      if (evt.entity_type === 'item' && evt.op === 'item.create') {
        const row = await this.db.get<ItemRow>(`SELECT * FROM items WHERE id = ?1`, [evt.entity_id]);
        if (!row) continue;
        if (
          (row.visibility === 'private' && Boolean(after.autoGeneratedRecurrence)) ||
          (!isOwner &&
            (row.visibility === 'private' ||
              hiddenLists.has(row.list_slug) ||
              (principal.allowedLists.size > 0 && !principal.allowedLists.has(row.list_slug))))
        ) {
          if (typeof after.sourceCaptureId === 'string') skippedSourceCaptures.add(after.sourceCaptureId);
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Item moved to protected/private partition; preserved safely.' });
          continue;
        }
        if ((after.autoGeneratedRecurrence && row.version > 1) ||
            (row.authored_by === 'human' && (row.version > 1 || evt.actor_id !== row.created_by_actor_id)) ||
            (!isOwner && row.remind_origin === 'human' && row.version > 1)) {
          if (typeof after.sourceCaptureId === 'string') skippedSourceCaptures.add(after.sourceCaptureId);
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Human subsequently edited this item; preserved safely.' });
          continue;
        }
        // Soft-archive rather than hard-delete to uphold zero-loss hoarder invariant
        const archived = await this.db.run(
          `UPDATE items SET status = 'archived', wont_do_reason = ?1, version = version + 1, etag = ?2, updated_at = ?3
           WHERE id = ?4 AND version = ?5`,
          [`Reverted run ${runId}`, makeEtag(row.id, row.version + 1), now, row.id, row.version]
        );
        if (!archived.changes) {
          skippedConflicts.push({ entityId: row.id, reason: 'Item changed during rollback.' });
          continue;
        }
        if (row.remind_at) await this.reminderChanged(await this.hydrateItem(row), row.remind_at, 'archived');
        const refreshedRow = await this.db.get<ItemRow>(`SELECT * FROM items WHERE id = ?1`, [row.id]);
        if (refreshedRow) {
          const refreshed = await this.hydrateItem(refreshedRow, false);
          await this.mirrorItemToArchive(refreshed);
        }
        revertedCount += 1;
      } else if (
        evt.entity_type === 'item' &&
        (evt.op === 'item.annotate' || evt.op === 'item.update' || evt.op === 'item.complete') &&
        before
      ) {
        const row = await this.db.get<ItemRow>(`SELECT * FROM items WHERE id = ?1`, [evt.entity_id]);
        if (!row) continue;
        if (
          row.visibility === 'private' ||
          (!isOwner &&
            (hiddenLists.has(row.list_slug) ||
              (principal.allowedLists.size > 0 && !principal.allowedLists.has(row.list_slug))))
        ) {
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Item moved to protected/private partition; preserved safely.' });
          continue;
        }
        const hydrated = await this.hydrateItem(row, false);

        // Verify ALL recorded fields still match `after` before restoring `before`
        let conflictField: string | null = null;
        let restoreBilling: { payload: string; encrypted: number } | null | undefined;
        if (after.billingChanged) {
          if (after.billingState !== undefined && before.billingState !== undefined) {
            const curBill = await this.db.get<{ payload: string; encrypted: number }>(
              'SELECT payload, encrypted FROM item_billing WHERE item_id=?1',
              [row.id]
            );
            const expectedBill = after.billingState as { payload: string; encrypted: number } | null;
            const curPayload = curBill ? curBill.payload : null;
            const expPayload = expectedBill ? expectedBill.payload : null;
            if (curPayload !== expPayload) {
              conflictField = 'billing';
            } else {
              restoreBilling = before.billingState as { payload: string; encrypted: number } | null;
            }
          } else {
            conflictField = 'billing';
          }
        }
        if (conflictField) {
          // already conflicted on billing
        } else if (after.schedule !== undefined && JSON.stringify(hydrated.schedule) !== JSON.stringify(after.schedule)) conflictField = 'schedule';
        else if (after.kind !== undefined && hydrated.kind !== after.kind) conflictField = 'kind';
        else if (after.horizon !== undefined && hydrated.horizon !== after.horizon) conflictField = 'horizon';
        else if (after.status !== undefined && hydrated.status !== after.status) conflictField = 'status';
        else if (after.listSlug !== undefined && hydrated.listSlug !== after.listSlug) conflictField = 'listSlug';
        else if (after.title !== undefined && hydrated.title !== after.title) conflictField = 'title';
        else if (after.bodyMd !== undefined && hydrated.bodyMd !== after.bodyMd) conflictField = 'bodyMd';
        else if (after.aiSummary !== undefined && hydrated.aiSummary !== after.aiSummary) conflictField = 'aiSummary';
        else if (after.firstStep !== undefined && hydrated.firstStep !== after.firstStep) conflictField = 'firstStep';
        else if (after.waitingOn !== undefined && hydrated.waitingOn !== after.waitingOn) conflictField = 'waitingOn';
        else if (after.rolloverCount !== undefined && hydrated.rolloverCount !== after.rolloverCount) conflictField = 'rolloverCount';
        else if (after.tags !== undefined && JSON.stringify(hydrated.tags) !== JSON.stringify(after.tags)) {
          conflictField = 'tags';
        } else if (after.aiTags !== undefined && JSON.stringify(hydrated.aiTags) !== JSON.stringify(after.aiTags)) {
          conflictField = 'aiTags';
        } else if (after.energyLevel !== undefined && hydrated.energyLevel !== after.energyLevel) conflictField = 'energyLevel';
        else if (after.effortMin !== undefined && hydrated.effortMin !== after.effortMin) conflictField = 'effortMin';
        else if (after.hardDeadlineAt !== undefined && hydrated.hardDeadlineAt !== after.hardDeadlineAt) {
          conflictField = 'hardDeadlineAt';
        } else if (after.wontDoReason !== undefined && hydrated.wontDoReason !== after.wontDoReason) {
          conflictField = 'wontDoReason';
        }

        for (const key of ['movedAt', 'snoozedUntil', 'remindAt', 'remindOrigin', 'remindTier', 'recurrenceRule', 'recurrenceSeriesId', 'recurrenceSeq'] as const) {
          if (after[key] !== undefined && after[key] !== hydrated[key]) conflictField = key;
        }
        if (conflictField) {
          skippedConflicts.push({
            entityId: evt.entity_id,
            reason: `Field '${conflictField}' was modified after run ${runId}; skipped to protect newer edit.`,
          });
          continue;
        }

        const prevHorizon = row.horizon;
        const targetHorizon = (before.horizon as Horizon | undefined) ?? row.horizon;
        const restoredStatus = (before.status as ItemStatus | undefined) ?? row.status;
        const restoredCompletedAt = restoredStatus === 'done' ? row.completed_at : null;
        const restoredTitle =
          typeof before.title === 'string' && before.title !== '[private]' ? before.title : null;

        const restoredTier = (before.remindTier as FolioItem['remindTier'] | undefined) ?? row.remind_tier;
        const restoredReminder = before.remindAt !== undefined ? before.remindAt as string | null : row.remind_at;
        const restoredKind = (before.kind as string | undefined) ?? row.kind;
        const restoredWaitingOn = before.waitingOn !== undefined && before.waitingOn !== '[private]'
          ? (before.waitingOn as string | null) : row.waiting_on;
        const restoredRollover = typeof before.rolloverCount === 'number' ? before.rolloverCount : row.rollover_count;
        const rollbackStmts: SqlStatement[] = [
          {
            sql: `UPDATE items
           SET kind = ?28,
               title = COALESCE(?1, title),
               status = COALESCE(?2, status),
               horizon = COALESCE(?3, horizon),
               list_slug = COALESCE(?4, list_slug),
               body_md = COALESCE(?5, body_md),
               ai_summary = ?6,
               first_step = ?7,
               waiting_on = ?29,
               rollover_count = ?30,
               tags_json = COALESCE(?8, tags_json),
               ai_tags_json = COALESCE(?9, ai_tags_json),
               energy_level = ?10,
               effort_min = ?11,
               hard_deadline_at = ?12,
               wont_do_reason = ?13,
               completed_at = ?14,
               version = version + 1,
               etag = ?15,
               updated_at = ?16, remind_at = ?18, remind_origin = ?19, recurrence_rule = ?20,
               recurrence_series_id = ?21, recurrence_seq = ?22, schedule_json = ?24, remind_tier = ?25,
               moved_at = ?26, snoozed_until = ?27
           WHERE id = ?17 AND version = ?23 AND (?21 IS NULL OR ?2 IS NULL OR ?2 IN ('done','wont_do','archived')
             OR NOT EXISTS (SELECT 1 FROM items WHERE recurrence_series_id=?21 AND id<>?17 AND status NOT IN ('done','wont_do','archived')))`,
            params: [
              restoredTitle,
              (before.status as string | undefined) ?? null,
              (before.horizon as string | undefined) ?? null,
              (before.listSlug as string | undefined) ?? null,
              typeof before.bodyMd === 'string' && before.bodyMd !== '[private]' ? before.bodyMd : null,
              before.aiSummary !== undefined && before.aiSummary !== '[private]' ? (before.aiSummary as string | null) : row.ai_summary,
              before.firstStep !== undefined && before.firstStep !== '[private]' ? (before.firstStep as string | null) : row.first_step,
              Array.isArray(before.tags) ? JSON.stringify(before.tags) : null,
              Array.isArray(before.aiTags) ? JSON.stringify(before.aiTags) : null,
              before.energyLevel !== undefined ? (before.energyLevel as string | null) : row.energy_level,
              before.effortMin !== undefined ? (before.effortMin as number | null) : row.effort_min,
              before.hardDeadlineAt !== undefined ? (before.hardDeadlineAt as string | null) : row.hard_deadline_at,
              before.wontDoReason !== undefined ? (before.wontDoReason as string | null) : row.wont_do_reason,
              restoredCompletedAt,
              makeEtag(row.id, row.version + 1),
              now,
              row.id,
              restoredReminder,
              (before.remindOrigin as string | undefined) ?? row.remind_origin,
              before.recurrenceRule !== undefined ? before.recurrenceRule as string | null : row.recurrence_rule,
              before.recurrenceSeriesId !== undefined ? before.recurrenceSeriesId as string | null : row.recurrence_series_id,
              before.recurrenceSeq !== undefined ? before.recurrenceSeq as number | null : row.recurrence_seq,
              row.version,
              before.schedule === undefined ? row.schedule_json : before.schedule ? JSON.stringify(before.schedule) : null, restoredTier,
              (before.movedAt as string | undefined) ?? row.moved_at,
              before.snoozedUntil === undefined ? row.snoozed_until : before.snoozedUntil as string | null,
              restoredKind,
              restoredWaitingOn,
              restoredRollover,
            ],
          },
          requireOneChange,
        ];
        if (restoreBilling !== undefined) {
          rollbackStmts.push(
            restoreBilling
              ? {
                  sql: `INSERT INTO item_billing(item_id, payload, encrypted, updated_at) VALUES(?1,?2,?3,?4)
                        ON CONFLICT(item_id) DO UPDATE SET payload=excluded.payload, encrypted=excluded.encrypted, updated_at=excluded.updated_at`,
                  params: [row.id, restoreBilling.payload, restoreBilling.encrypted, now],
                }
              : { sql: 'DELETE FROM item_billing WHERE item_id=?1', params: [row.id] }
          );
        }
        try {
          await this.guardedBatch(rollbackStmts);
        } catch (err) {
          if (err instanceof FolioError && err.httpStatus === 409) {
            skippedConflicts.push({ entityId: row.id, reason: 'Item changed during rollback.' });
            continue;
          }
          throw err;
        }
        await this.reminderChanged(hydrated, restoredReminder, restoredStatus, restoredTier);

        if (targetHorizon !== prevHorizon && this.archive.backendName !== 'none') {
          await this.archive.delete(`mirror/items/${prevHorizon}/${row.id}.md`).catch(() => {});
        }
        const refreshedRow = await this.db.get<ItemRow>(`SELECT * FROM items WHERE id = ?1`, [row.id]);
        if (refreshedRow) {
          const refreshed = await this.hydrateItem(refreshedRow, false);
          await this.indexItem(refreshed);
          await this.mirrorItemToArchive(refreshed);
        }
        revertedCount += 1;
      } else if (evt.entity_type === 'list' && evt.op === 'list.create') {
        const row = await this.db.get<ListRow>(`SELECT * FROM lists WHERE id = ?1`, [evt.entity_id]);
        if (!row) continue;
        if (!isOwner && (!principal.scopes.has('lists:manage') || principal.allowedLists.size > 0 || row.ai_hidden === 1)) {
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Token lacks permission to revert group creation; preserved safely.' });
          continue;
        }
        if (row.slug === 'inbox' || row.slug === 'private' || row.kind === 'system') continue;
        if (!isOwner && row.authored_by === 'human') {
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Human subsequently edited this group; preserved safely.' });
          continue;
        }
        const liveItems = await this.db.get<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM items WHERE list_slug = ?1 AND status NOT IN ('done','wont_do','archived')`,
          [row.slug]
        );
        if (Number(liveItems?.cnt ?? 0) > 0) {
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Group still contains active items; preserved safely.' });
          continue;
        }
        await this.db.run(`UPDATE lists SET archived_at = ?1, updated_at = ?1, version=version+1 WHERE id = ?2`, [now, row.id]);
        revertedCount += 1;
      } else if (evt.entity_type === 'list' && evt.op === 'list.update' && before) {
        const row = await this.db.get<ListRow>(`SELECT * FROM lists WHERE id = ?1`, [evt.entity_id]);
        if (!row) continue;
        if (!isOwner && (!principal.scopes.has('lists:manage') || principal.allowedLists.size > 0 || row.ai_hidden === 1)) {
          skippedConflicts.push({ entityId: evt.entity_id, reason: 'Token lacks permission to revert group update; preserved safely.' });
          continue;
        }
        let conflictField: string | null = null;
        if (after.groupId !== undefined && row.group_id !== after.groupId) conflictField = 'groupId';
        else if (typeof before.groupId === 'string' && !await this.db.get('SELECT 1 FROM list_groups WHERE id=?1', [before.groupId])) conflictField = 'groupId';
        else if (after.name !== undefined && after.name !== '[private]' && row.name !== after.name) conflictField = 'name';
        else if (after.icon !== undefined && row.icon !== after.icon) conflictField = 'icon';
        else if (after.tone !== undefined && row.tone !== after.tone) conflictField = 'tone';
        else if (after.kind !== undefined && row.kind !== after.kind) conflictField = 'kind';
        else if (after.description !== undefined && after.description !== '[private]' && row.description !== after.description) {
          conflictField = 'description';
        } else if (after.pinned !== undefined && (row.pinned === 1) !== Boolean(after.pinned)) {
          conflictField = 'pinned';
        } else if (after.archivedAt !== undefined && row.archived_at !== after.archivedAt) {
          conflictField = 'archivedAt';
        }
        if (conflictField) {
          skippedConflicts.push({
            entityId: evt.entity_id,
            reason: `Group field '${conflictField}' was modified after run ${runId}; skipped to protect newer edit.`,
          });
          continue;
        }
        await this.db.run(
          `UPDATE lists
           SET name = COALESCE(?1, name),
               icon = COALESCE(?2, icon),
               tone = COALESCE(?3, tone),
               kind = COALESCE(?4, kind),
               description = COALESCE(?5, description),
               pinned = COALESCE(?6, pinned),
               archived_at = ?7, group_id = ?10, version=version+1,
               updated_at = ?8
           WHERE id = ?9`,
          [
            typeof before.name === 'string' && before.name !== '[private]' ? before.name : null,
            typeof before.icon === 'string' ? before.icon : null,
            typeof before.tone === 'string' ? before.tone : null,
            typeof before.kind === 'string' ? before.kind : null,
            typeof before.description === 'string' && before.description !== '[private]' ? before.description : null,
            typeof before.pinned === 'boolean' ? (before.pinned ? 1 : 0) : null,
            before.archivedAt !== undefined ? (before.archivedAt as string | null) : row.archived_at,
            now,
            row.id,
            before.groupId === undefined ? row.group_id : before.groupId as string | null,
          ]
        );
        revertedCount += 1;
      }
    }

    for (const evt of deferredCaptureEvents) {
      const before = evt.before_json ? (JSON.parse(evt.before_json) as Record<string, unknown>) : null;
      if (!before?.triageState) continue;
      if (skippedSourceCaptures.has(evt.entity_id)) {
        // Derived item from this capture was preserved (already recorded in skippedConflicts);
        // keep capture marked triaged so re-triaging cannot duplicate preserved items.
        continue;
      }
      const capRow = await this.db.get<RawCaptureRow>(`SELECT * FROM raw_captures WHERE id = ?1`, [evt.entity_id]);
      if (!capRow || (!isOwner && capRow.visibility === 'private')) continue;
      await this.db.run(`UPDATE raw_captures SET triage_state = ?1 WHERE id = ?2`, [
        String(before.triageState),
        evt.entity_id,
      ]);
      revertedCount += 1;
    }

    await this.recordAuditAndBumpRev({
      principal,
      entityType: 'item',
      entityId: runId,
      op: 'run.revert',
      before: { runId },
      after: { revertedCount, skippedConflictCount: skippedConflicts.length },
      revertsRunId: runId,
      summary: `Reverted ${runId} (${revertedCount} restored, ${skippedConflicts.length} protected)`,
    });

    return { runId, revertedCount, skippedConflicts };
  }

  // ==================== CJK HYBRID RECALL SEARCH ====================

  async recallSearch(
    principal: AuthPrincipal,
    rawQuery: string,
    opts: ItemFilters & { entityType?: 'all' | 'item' | 'capture'; limit?: number } = {}
  ): Promise<{ items: FolioItem[]; captures: RawCapture[]; softTimeHint: string | null }> {
    assertAnyReadScope(principal, ['tasks:read', 'vault:read', 'capture:read']);
    const isOwner = isOwnerPrincipal(principal);
    const canReadItems = isOwner || principal.scopes.has('tasks:read') || principal.scopes.has('vault:read');
    const canReadCaptures = isOwner || principal.scopes.has('capture:read');

    const limit = sanitizeLimit(opts.limit, 30, 100);
    const entityFilter = opts.entityType ?? 'all';
    const softTime = extractSoftTimeWindow(rawQuery);
    const ftsQuery = buildSafeFtsQuery(rawQuery);

    const hiddenLists = isOwner ? new Set<string>() : await this.getHiddenListSlugs();
    const matchedItems: Array<{ item: FolioItem; score: number }> = [];
    const matchedCaptures: Array<{ capture: RawCapture; score: number }> = [];

    const searchParams: SqlParam[] = [ftsQuery];
    const conditions = this.itemConditions(principal, opts, searchParams);
    const itemMatch = conditions.length
      ? `AND (entity_type <> 'item' OR EXISTS (SELECT 1 FROM items WHERE id=search_fts.entity_id AND ${conditions.join(' AND ')}))` : '';
    if (!rawQuery.trim() && canReadItems && entityFilter !== 'capture') {
      return { items: await this.queryItems(principal, { ...ItemFiltersSchema.parse(opts), limit }), captures: [], softTimeHint: null };
    }
    if (ftsQuery) {
      const ftsRows = await this.db.all<{
        entity_type: 'capture' | 'item';
        entity_id: string;
        visibility: Visibility;
        list_slug: string;
        created_at: string;
        rank_score: number;
      }>(
        `SELECT entity_type, entity_id, visibility, list_slug, created_at, bm25(search_fts) AS rank_score
         FROM search_fts
         WHERE search_fts MATCH ?1 ${itemMatch}
         ${entityFilter === 'item' ? "AND entity_type='item'" : entityFilter === 'capture' ? "AND entity_type='capture'" : ''}
         ORDER BY rank_score ASC
         LIMIT 120`,
        searchParams
      );

      for (let i = 0; i < ftsRows.length; i++) {
        const row = ftsRows[i]!;
        if (entityFilter !== 'all' && row.entity_type !== entityFilter) continue;
        if (!isOwner) {
          if (row.visibility === 'private' || hiddenLists.has(row.list_slug)) continue;
          if (principal.allowedLists.size > 0 && !principal.allowedLists.has(row.list_slug)) continue;
        }
        const score = computeRecallScore(i, row.created_at, softTime);
        if (row.entity_type === 'item' && canReadItems) {
          const itemRow = await this.db.get<ItemRow>(`SELECT ${itemColumns(principal)} FROM items WHERE id = ?1`, [row.entity_id]);
          if (!itemRow) continue;
          // Authoritative re-check against DB row (never trust potentially stale FTS columns alone!)
          if (!isOwner) {
            if (itemRow.visibility === 'private' || hiddenLists.has(itemRow.list_slug)) continue;
            if (principal.allowedLists.size > 0 && !principal.allowedLists.has(itemRow.list_slug)) continue;
          }
          matchedItems.push({ item: await this.hydrateItem(itemRow, false), score });
        } else if (row.entity_type === 'capture' && canReadCaptures) {
          const capRow = await this.db.get<RawCaptureRow>(`SELECT * FROM raw_captures WHERE id = ?1`, [row.entity_id]);
          if (!capRow) continue;
          if (!isOwner && capRow.visibility === 'private') continue;
          matchedCaptures.push({ capture: await this.hydrateCapture(capRow), score });
        }
      }
    }

    // For interactive owner only: decrypt & match private vault entries in memory (never indexed in FTS5!)
    if (isOwner && rawQuery.trim().length > 0) {
      const needle = rawQuery.trim().toLowerCase();
      if (entityFilter === 'all' || entityFilter === 'item') {
        const params: SqlParam[] = [];
        const where = ["visibility = 'private'", ...this.itemConditions(principal, opts, params)];
        const privItems = await this.db.all<ItemRow>(`SELECT ${itemColumns(principal)} FROM items WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 200`, params);
        for (const row of privItems) {
          const hydrated = await this.hydrateItem(row, false);
          const hay = `${hydrated.title} ${hydrated.bodyMd} ${hydrated.tags.join(' ')}`.toLowerCase();
          if (hay.includes(needle)) {
            matchedItems.push({ item: hydrated, score: computeRecallScore(0, hydrated.createdAt, softTime) });
          }
        }
      }
      if (entityFilter === 'all' || entityFilter === 'capture') {
        const privCaps = await this.db.all<RawCaptureRow>(
          `SELECT * FROM raw_captures WHERE visibility = 'private' ORDER BY captured_at DESC LIMIT 200`
        );
        for (const row of privCaps) {
          const hydrated = await this.hydrateCapture(row);
          if (`${hydrated.rawText} ${hydrated.polishedText ?? ''}`.toLowerCase().includes(needle)) {
            matchedCaptures.push({ capture: hydrated, score: computeRecallScore(0, hydrated.capturedAt, softTime) });
          }
        }
      }
    }

    matchedItems.sort((a, b) => b.score - a.score);
    matchedCaptures.sort((a, b) => b.score - a.score);

    return {
      items: matchedItems.slice(0, limit).map((x) => x.item),
      captures: matchedCaptures.slice(0, limit).map((x) => x.capture),
      softTimeHint: softTime?.matchedPhrase ?? null,
    };
  }

  // ==================== ADHD RESURFACING & CONTEXT SNAPSHOT ====================

  private assertDeviceOwner(principal: AuthPrincipal) {
    if (!isOwnerPrincipal(principal)) {
      throw new FolioError({ message: 'Owner access required.', type: 'human_only_action', httpStatus: 403, exitCode: 4 });
    }
  }

  async upcomingReminders(principal: AuthPrincipal, limit = 64) {
    this.assertDeviceOwner(principal);
    const rows = await this.db.all<Pick<ItemRow, 'id' | 'title' | 'visibility' | 'list_slug' | 'etag' |
      'remind_at' | 'remind_origin' | 'remind_tier' | 'first_step' | 'recurrence_rule' | 'encrypted'> & {
        ios: number; state: string | null; last_error: string | null;
      }>(
      `SELECT i.id,i.title,i.visibility,i.list_slug,i.etag,i.remind_at,i.remind_origin,i.remind_tier,i.recurrence_rule,
        CASE WHEN i.visibility='standard' AND i.encrypted=0 AND l.ai_hidden=0 THEN i.first_step END AS first_step,
        i.encrypted,d.state,d.last_error,
        EXISTS(SELECT 1 FROM device_reminder_acks a WHERE a.item_id=i.id AND a.remind_at=i.remind_at) AS ios
       FROM items i LEFT JOIN lists l ON l.slug=i.list_slug LEFT JOIN reminder_deliveries d ON d.item_id=i.id AND d.remind_at=i.remind_at AND d.channel='telegram'
       WHERE i.remind_at IS NOT NULL AND i.status NOT IN ('done','wont_do','archived')
       ORDER BY CASE WHEN julianday(i.remind_at) >= julianday('now', '-5 minutes') THEN 0 ELSE 1 END, julianday(i.remind_at), i.id LIMIT ?1`, [sanitizeLimit(limit, 64, 64)]);
    return Promise.all(rows.map(async row => ({
      id: row.id, title: await this.maybeDecrypt(row.title, `item:${row.id}:title`, row.encrypted === 1),
      firstStep: row.first_step,
      visibility: row.visibility, listSlug: row.list_slug, etag: row.etag, remindAt: row.remind_at,
      remindTier: row.remind_tier, remindOrigin: row.remind_origin, recurrenceRule: row.recurrence_rule,
      deliverySummary: { iosScheduled: Boolean(row.ios), telegramState: row.state, telegramError: row.last_error },
    })));
  }

  async replaceReminderAcks(principal: AuthPrincipal, deviceId: string, scheduled: { itemId: string; remindAt: string }[]) {
    this.assertDeviceOwner(principal);
    const results = await this.db.batch([
      { sql: 'DELETE FROM device_reminder_acks WHERE device_id = ?1', params: [deviceId] },
      {
        sql: `INSERT INTO device_reminder_acks (device_id,item_id,remind_at,scheduled_at)
              SELECT ?1, i.id, i.remind_at, ?2 FROM items i JOIN json_each(?3) a
              ON i.id = json_extract(a.value,'$.itemId') AND julianday(i.remind_at) = julianday(json_extract(a.value,'$.remindAt'))
              WHERE i.status NOT IN ('done','wont_do','archived') GROUP BY i.id`,
        params: [deviceId, new Date().toISOString(), JSON.stringify(scheduled)],
      },
    ]);
    await this.onReminderChange?.({ messageIds: [], reason: 'schedule' });
    return results[1]!.changes;
  }

  private async carryoverRows(principal: AuthPrincipal, startAt: string, preview: boolean, ids?: string[]) {
    const params: SqlParam[] = [startAt];
    const filters = [visibleSurface, "status NOT IN ('done','wont_do','archived')", "horizon IN ('today','now')", 'moved_at < ?1'];
    if (!isOwnerPrincipal(principal)) {
      filters.push("visibility = 'standard'", 'list_slug NOT IN (SELECT slug FROM lists WHERE ai_hidden = 1)');
      if (principal.allowedLists.size) {
        filters.push('list_slug IN (SELECT value FROM json_each(?2))');
        params.push(JSON.stringify([...principal.allowedLists]));
      }
    }
    if (ids) {
      params.push(JSON.stringify(ids));
      filters.push(`id IN (SELECT value FROM json_each(?${params.length}))`);
    }
    return this.db.all<ItemRow & { total: number }>(
      `SELECT ${itemColumns(principal)}, COUNT(*) OVER () AS total FROM items WHERE ${filters.join(' AND ')}
       ORDER BY moved_at, id ${preview ? 'LIMIT 10' : ''}`, params);
  }

  // The alarm worker has no decryption key. Never select a private title into the briefing.
  async briefingItems(timezone: string, now: number) {
    const today = localDate(timezone, now);
    const tomorrow = shiftDate(today, 1);
    const afterTomorrow = shiftDate(tomorrow, 1);
    const rows = await this.db.all<Pick<ItemRow, 'id' | 'etag' | 'hard_deadline_at' | 'remind_at' | 'horizon'> &
      { title: string | null }>(
      `SELECT i.id,i.etag,i.hard_deadline_at,i.remind_at,i.horizon,
        CASE WHEN i.visibility='standard' AND i.encrypted=0 AND l.ai_hidden=0 THEN i.title END AS title
       FROM items i LEFT JOIN lists l ON l.slug=i.list_slug
       WHERE ${activeStatus} AND ${visibleSurface} AND (i.moved_at <= i.updated_at OR i.moved_at <= ?1) AND
         (i.horizon IN ('now','today','evening') OR i.remind_at < ?2 OR i.hard_deadline_at < ?3 OR length(i.hard_deadline_at)>10)
       ORDER BY i.sort_rank,i.id`, [new Date(now).toISOString(), atLocalTime(afterTomorrow, timezone), afterTomorrow]);
    return rows.flatMap(row => {
      const dates = [deadlineDate(timezone, row.hard_deadline_at), instantDate(timezone, row.remind_at)];
      const group: 'overdue' | 'due' | 'planned' | 'tomorrow' | null = dates.some(date => date && date < today) ? 'overdue' :
        dates.includes(today) ? 'due' : ['today', 'now', 'evening'].includes(row.horizon) ? 'planned' :
        dates.includes(tomorrow) ? 'tomorrow' : null;
      return group ? [{ id: row.id, etag: row.etag, title: row.title, group }] : [];
    });
  }

  async carryover(principal: AuthPrincipal, action: 'keep_today' | 'defer_soon' | 'defer_someday' | 'tomorrow', ids?: string[],
    versions?: ReadonlyMap<string, string>) {
    this.assertDeviceOwner(principal);
    const { timezone, dayStartTime } = await this.getSettings();
    const now = Date.now();
    const items: FolioItem[] = [];
    const runId = prefixedId('run');
    if (action === 'tomorrow') {
      const today = localDate(timezone, now);
      const opening = atLocalTime(today, timezone, dayStartTime);
      const planStartAt = now < Date.parse(opening) ? opening : atLocalTime(shiftDate(today, 1), timezone);
      const selected = ids && new Set(ids);
      const plans: Prepared<UpdateResult>[] = [];
      for (const row of await this.briefingItems(timezone, now)) {
        if (row.group === 'tomorrow' || (selected && !selected.has(row.id)) ||
            (versions && (row.title === null || versions.get(row.id) !== row.etag))) continue;
        plans.push(await this.prepareUpdate(principal, row.id, {
          ifMatchEtag: row.etag, runId, horizon: 'today',
        }, { planStartAt }));
      }
      if (plans.length) await this.guardedBatch(plans.flatMap(plan => plan.statements));
      for (const plan of plans) {
        const result = await plan.finish();
        if (result.mode === 'applied') items.push(result.item);
      }
      return items;
    }
    const startAt = new Date(todayStartMs(timezone, now)).toISOString();
    const rows = await this.carryoverRows(principal, startAt, false, ids);
    for (const row of rows) {
      const result = await this.updateItem(principal, row.id, {
        ifMatchEtag: row.etag, runId,
        horizon: action === 'keep_today' ? row.horizon : action === 'defer_soon' ? 'soon' : 'someday',
      }, { refreshMovedAt: true });
      if (result.mode === 'applied') items.push(result.item);
    }
    return items;
  }

  async getResurfaceBrief(principal: AuthPrincipal): Promise<ResurfaceBrief> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read']);
    const settings = await this.getSettings();
    const now = Date.now();
    const window = dateWindow(settings.timezone, 1, now);
    const data = await this.snapshotItems(principal, false, settings.timezone, window, now);
    return this.loadResurfaceBrief(principal, settings, data, window, now);
  }

  private async loadResurfaceBrief(
    principal: AuthPrincipal, settings: WorkspaceSettings, data: { active: FolioItem[]; todayItems: FolioItem[] },
    window: ReturnType<typeof dateWindow>, now: number
  ): Promise<ResurfaceBrief> {
    const isOwner = isOwnerPrincipal(principal);
    const [carryover, rawCapRow, propRow] = await Promise.all([
      this.carryoverRows(principal, window.startAt, true),
      isOwner || principal.scopes.has('capture:read')
        ? this.db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM raw_captures WHERE triage_state = 'raw'
            ${isOwner ? '' : "AND visibility = 'standard'"}`)
        : null,
      isOwner || principal.scopes.has('proposals:read')
        ? this.db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM proposals WHERE status = 'pending'
            ${isOwner ? '' : 'AND token_id = ?1'}`, isOwner ? [] : [principal.tokenId])
        : null,
    ]);
    const activeItems = data.active.filter(item => {
      const reminder = validInstant(item.remindAt);
      const due = deadlineDate(settings.timezone, item.hardDeadlineAt);
      return item.schedule?.surfaceMode !== 'forecast_only' &&
        (!reminder || Date.parse(reminder) <= now) && (!due || due <= window.workspaceDate);
    });
    const morningCarryover = await Promise.all(carryover.map(row => this.hydrateItem(row, false, now)));
    const staleNudges = activeItems
      .filter(
        (i) =>
          i.horizon !== 'vault' &&
          i.horizon !== 'someday' &&
          (i.dwellDays >= settings.staleDaysThreshold || i.rolloverCount >= 3)
      )
      .slice(0, 4);

    // Gentle spaced-serendipity gems from Someday / Vault (never shaming, never forcing deletion)
    const vaultPool = activeItems.filter((i) => i.horizon === 'vault' || i.horizon === 'someday');
    const forgottenGems = vaultPool
      .sort((a, b) => b.dwellDays - a.dwellDays)
      .slice(0, 3);

    return {
      morningCarryover,
      morningCarryoverCount: carryover[0]?.total ?? 0,
      staleNudges,
      forgottenGems,
      unprocessedCapturesCount: Number(rawCapRow?.cnt ?? 0),
      pendingProposalsCount: Number(propRow?.cnt ?? 0),
      todayCount: data.todayItems.length,
      todayCapacityLimit: settings.todayCapacityLimit,
    };
  }

  private workspaceRows(principal: AuthPrincipal, conditions: string[], params: SqlParam[], order: string) {
    const where = [...conditions, ...this.itemConditions(principal, {}, params)];
    return this.db.all<ItemRow>(`SELECT ${itemColumns(principal)} FROM items WHERE ${where.join(' AND ')} ORDER BY ${order}`, params);
  }

  async queryAgenda(principal: AuthPrincipal, days = 30) {
    assertScope(principal, 'tasks:read');
    const { timezone } = await this.getSettings();
    const now = Date.now();
    const window = dateWindow(timezone, WindowDaysSchema.parse(days), now);
    // Agenda includes today separately and then the next N complete days.
    window.windowEndDate = shiftDate(window.windowEndDate, 1);
    const rows = await this.workspaceRows(principal, [activeStatus, visibleSurface,
      "(horizon IN ('now','today') OR remind_at < ?1 OR hard_deadline_at < ?2 OR length(hard_deadline_at)>10 OR recurrence_rule IS NOT NULL)"],
      [atLocalTime(window.windowEndDate, timezone), window.windowEndDate], "horizon <> 'now', sort_rank, id");
    return agenda(await Promise.all(rows.map(row => this.hydrateItem(row))), window, timezone, new Date(now).toISOString());
  }

  async getBillingSummary(principal: AuthPrincipal, days = 30) {
    assertScope(principal, 'billing:read');
    const { timezone } = await this.getSettings();
    const window = dateWindow(timezone, WindowDaysSchema.parse(days));
    const rows = await this.workspaceRows(principal, [activeStatus,
      'EXISTS (SELECT 1 FROM item_billing WHERE item_id=items.id)'], [], 'sort_rank, id');
    return billingSummary(await Promise.all(rows.map(row => this.hydrateItem(row))), window, timezone);
  }

  private async snapshotItems(principal: AuthPrincipal, full: boolean, timezone: string, window: ReturnType<typeof dateWindow>, now: number) {
    const [today, evening, active, recent] = await Promise.all([
      this.workspaceRows(principal, [visibleSurface, activeStatus,
        "(horizon IN ('now','today') OR remind_at < ?1 OR hard_deadline_at < ?2 OR length(hard_deadline_at)>10)"],
        [window.nextDayAt, window.windowEndDate], "horizon <> 'now', sort_rank, created_at DESC"),
      this.workspaceRows(principal, [activeStatus, "horizon = 'evening'", visibleSurface], [], 'sort_rank, created_at DESC LIMIT 50'),
      this.workspaceRows(principal, [activeStatus], [], 'sort_rank, created_at DESC LIMIT 500'),
      full ? this.workspaceRows(principal, [closedStatus], [], 'updated_at DESC, id DESC LIMIT 60') : [],
    ]);
    const rows = new Map([...active, ...recent, ...today, ...evening].map(row => [row.id, row]));
    const hydrated = await this.hydrateItemsWithChildren([...rows.values()], undefined, now);
    const byId = new Map(hydrated.map(item => [item.id, item]));
    const itemFor = (row: ItemRow) => byId.get(row.id)!;
    return {
      ...todaySections(today.map(itemFor), window, timezone, new Date(now).toISOString()),
      eveningItems: evening.map(itemFor),
      active: active.map(itemFor),
      allItems: full ? [...active, ...recent].map(itemFor) : [],
    };
  }

  async getContextSnapshot(principal: AuthPrincipal) {
    const { context } = await this.loadContext(principal, false);
    return context;
  }

  async getWorkspaceSnapshot(principal: AuthPrincipal, matches?: (etag: string) => boolean) {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read']);
    const now = Date.now();
    let versionRows: SettingRow[] | undefined;
    let window: ReturnType<typeof dateWindow> | undefined;
    let etag: string | undefined;
    if (matches) {
      versionRows = await this.snapshotVersionRows();
      const state = this.parseSettings(versionRows);
      window = dateWindow(state.settings.timezone, 1, now);
      etag = await this.getSnapshotEtag(principal, { ...state, workspaceDate: window.workspaceDate }, now);
      if (matches(etag)) return { etag, snapshot: null };
    }
    const owner = isOwnerPrincipal(principal);
    const [{ context, allItems }, allCaptures, runs, attachments] = await Promise.all([
      this.loadContext(principal, true, now, versionRows, window),
      owner || principal.scopes.has('capture:read') ? this.listCaptures(principal, { limit: 100 }) : [],
      owner || principal.scopes.has('tasks:read') ? this.listAgentRuns(principal, 30) : [],
      this.listAttachments(principal, { limit: 200 }),
    ]);
    return {
      etag: etag ?? await this.getSnapshotEtag(principal, context, now),
      snapshot: { ...context, allItems, allCaptures, runs, attachments },
    };
  }

  private async loadContext(principal: AuthPrincipal, full: boolean, now = Date.now(), versionRows?: SettingRow[], window?: ReturnType<typeof dateWindow>) {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read']);
    const isOwner = isOwnerPrincipal(principal);
    const state = this.db.all<SettingRow>(versionRows
      ? "SELECT key, value_json FROM settings WHERE key NOT IN ('workspace_rev','timezone','day_start_time')"
      : 'SELECT key, value_json FROM settings')
      .then(rows => {
        const parsed = this.parseSettings(versionRows ? [...versionRows, ...rows] : rows);
        return { ...parsed, window: window ?? dateWindow(parsed.settings.timezone, 1, now) };
      });
    const data = state.then(({ settings, window }) => this.snapshotItems(principal, full, settings.timezone, window, now));
    const [{ rev, settings }, lists, listGroups, { active: allActive, allItems, ...sections }, resurface, rawCaptures, pendingProposals] =
      await Promise.all([
        state,
        this.listLists(principal, { includeArchived: full && isOwner }),
        this.listGroups(principal),
        data,
        Promise.all([state, data]).then(([{ settings, window }, items]) => this.loadResurfaceBrief(principal, settings, items, window, now)),
        isOwner || principal.scopes.has('capture:read') ? this.listCaptures(principal, { triageState: 'raw', limit: 30 }) : [],
        isOwner || principal.scopes.has('proposals:read') ? this.listProposals(principal, 'pending') : [],
      ]);

    const tagSet = new Set<string>();
    for (const it of allActive) {
      if (it.visibility === 'private') continue;
      for (const t of it.tags) tagSet.add(t);
      for (const t of it.aiTags) tagSet.add(t);
    }

    const context = {
      serverTime: new Date(now).toISOString(),
      rev, settings, lists, knownTags: Array.from(tagSet).sort(), rawCaptures,
      ...sections, listGroups, pendingProposals, resurface,
    };
    return { context, allItems };
  }

  // ==================== SYNC DELTA & ENCRYPTED R2 BACKUPS ====================

  async getSyncDelta(
    principal: AuthPrincipal,
    sinceSeq = 0
  ): Promise<{ rev: number; nextSince: number; hasMore: boolean; events: AuditEvent[] }> {
    assertRealtimeOwner(principal, 'sync:delta');
    const rev = await this.getCurrentRev();
    const safeSince = Number.isFinite(sinceSeq) ? Math.max(0, Math.floor(sinceSeq)) : 0;
    const rows = await this.db.all<AuditRow>(
      `SELECT e.*, a.display_name AS actor_name, a.kind AS actor_kind
       FROM audit_events e
       LEFT JOIN actors a ON a.id = e.actor_id
       WHERE e.seq > ?1
       ORDER BY e.seq ASC
       LIMIT 201`,
      [safeSince]
    );
    const hasMore = rows.length > 200;
    const pageRows = hasMore ? rows.slice(0, 200) : rows;

    const events: AuditEvent[] = pageRows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      runId: r.run_id,
      hlc: r.hlc,
      actorId: r.actor_id,
      actorName: r.actor_name ?? r.actor_id,
      actorKind: r.actor_kind ?? 'system',
      tokenId: r.token_id,
      entityType: r.entity_type,
      entityId: r.entity_id,
      op: r.op,
      before: r.before_json ? (({ billingState: _b, ...rest }) => rest)(JSON.parse(r.before_json) as Record<string, unknown>) : null,
      after: (({ billingState: _a, ...rest }) => rest)(JSON.parse(r.after_json) as Record<string, unknown>),
      reason: r.reason,
      revertsRunId: r.reverts_run_id,
      createdAt: r.created_at,
    }));

    const nextSince = events.length > 0 ? events[events.length - 1]!.seq : safeSince;
    return { rev, nextSince, hasMore, events };
  }

  /**
   * Exports a full AES-256-GCM encrypted backup envelope (+ SHA-256 manifest) to Cloudflare R2 / S3 / Local FS.
   * Human-only operation. Never stores plaintext private records in cloud buckets.
   */
  async exportEncryptedBackup(
    principal: AuthPrincipal
  ): Promise<{ archiveKey: string | null; envelope: EncryptedBackupEnvelope; sha256: string; counts: Record<string, number> }> {
    assertHumanOnly(principal, 'export:all');
    if (!this.encryptionKey) {
      throw new FolioError({
        message: 'FOLIO_ENCRYPTION_KEY is required to produce an encrypted backup.',
        type: 'encryption_key_missing',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const [lists, rawCaptureRows, itemRows, propRows, auditRows, settings, attachmentRows, steps, annotations, listGroups, billingRows] = await Promise.all([
      this.listLists(OWNER_PRINCIPAL, { includeArchived: true, includeCounts: false }),
      this.db.all<RawCaptureRow>(`SELECT * FROM raw_captures ORDER BY receipt_no ASC`),
      this.db.all<ItemRow>(`SELECT * FROM items ORDER BY created_at ASC`),
      this.db.all<ProposalRow>(`SELECT * FROM proposals ORDER BY created_at ASC`),
      this.db.all<AuditRow>(`SELECT * FROM audit_events ORDER BY seq ASC`),
      this.getSettings(),
      this.db.all<AttachmentRow>(`SELECT * FROM attachments ORDER BY created_at, id`),
      this.db.all<StepRow>(`SELECT * FROM steps ORDER BY sort_rank, created_at`),
      this.db.all<AnnotationRow>(`SELECT * FROM annotations WHERE target_type='item' ORDER BY created_at DESC`),
      this.listGroups(OWNER_PRINCIPAL),
      this.db.all<BillingRow>('SELECT * FROM item_billing ORDER BY item_id'),
    ]);

    const captures = await Promise.all(rawCaptureRows.map((r) => this.hydrateCapture(r)));
    const items = await this.hydrateItemsWithChildren(itemRows, [steps, annotations]);
    const stepsCount = items.reduce((acc, it) => acc + (it.steps?.length ?? 0), 0);

    const payload = {
      schemaVersion: 2,
      listGroups,
      itemBilling: await Promise.all(billingRows.map(async row => ({
        itemId: row.item_id, updatedAt: row.updated_at,
        billing: await this.readBilling(row.item_id, row.payload, row.encrypted),
      }))),
      exportedAt: new Date().toISOString(),
      settings,
      lists,
      captures,
      items,
      proposals: propRows,
      attachments: await Promise.all(attachmentRows.map(row => this.hydrateAttachment(row))),
      auditEvents: auditRows,
    };

    const envelope = await encryptBackupEnvelope(this.encryptionKey, payload);
    const serialized = JSON.stringify(envelope, null, 2);
    const sha256 = await sha256Hex(serialized);

    let archiveKey: string | null = null;
    if (this.archive.backendName !== 'none') {
      const stamp = envelope.createdAt.replace(/[:.]/g, '-');
      archiveKey = `backups/${stamp}.enc.json`;
      await this.archive.putImmutable(archiveKey, serialized, 'application/json');
      await this.archive.putImmutable(`backups/${stamp}.sha256`, `${sha256}  ${stamp}.enc.json\n`, 'text/plain');
    }

    return {
      archiveKey,
      envelope,
      sha256,
      counts: {
        listGroups: listGroups.length,
        itemBilling: billingRows.length,
        lists: lists.length,
        captures: captures.length,
        items: items.length,
        steps: stepsCount,
        attachments: attachmentRows.length,
        auditEvents: auditRows.length,
      },
    };
  }

  async verifyEncryptedBackup(envelope: EncryptedBackupEnvelope): Promise<{ valid: boolean; exportedAt: string; counts: Record<string, number> }> {
    if (!this.encryptionKey) {
      throw new FolioError({ message: 'FOLIO_ENCRYPTION_KEY is required to verify backup.', type: 'encryption_key_missing', httpStatus: 400, exitCode: 2 });
    }
    const payload = await decryptBackupEnvelope<{
      schemaVersion: number;
      listGroups?: unknown[];
      itemBilling?: unknown[];
      exportedAt: string;
      captures: unknown[];
      items: unknown[];
      lists: unknown[];
      auditEvents: unknown[];
      attachments?: unknown[];
    }>(this.encryptionKey, envelope);
    if (![1, 2].includes(payload.schemaVersion) || ![payload.lists, payload.items, payload.captures, payload.auditEvents].every(Array.isArray)
        || (payload.schemaVersion === 2 && (!Array.isArray(payload.listGroups) || !Array.isArray(payload.itemBilling)))) {
      throw new FolioError({ message: 'Invalid backup schema.', type: 'invalid_backup', httpStatus: 400, exitCode: 2 });
    }
    return {
      valid: true,
      exportedAt: payload.exportedAt,
      counts: {
        listGroups: payload.listGroups?.length ?? 0,
        itemBilling: payload.itemBilling?.length ?? 0,
        lists: payload.lists.length,
        captures: payload.captures.length,
        items: payload.items.length,
        auditEvents: payload.auditEvents.length,
        attachments: payload.attachments?.length ?? 0,
      },
    };
  }

  // ==================== BINARY R2 ATTACHMENTS (IMAGES, AUDIO NOTES, FILES) ====================

  private async hydrateAttachment(row: AttachmentRow): Promise<AttachmentRecord> {
    const isEnc = row.encrypted === 1;
    const filename = isEnc
      ? await this.maybeDecrypt(row.filename, `attachment:${row.id}:filename`, true)
      : row.filename;
    const transcript =
      row.transcript && isEnc
        ? await this.maybeDecrypt(row.transcript, `attachment:${row.id}:transcript`, true)
        : row.transcript;
    return {
      id: row.id,
      captureId: row.capture_id,
      itemId: row.item_id,
      filename,
      mimeType: row.mime_type,
      kind: (row.kind === 'image' || row.kind === 'audio' ? row.kind : 'file') as AttachmentKind,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
      visibility: (row.visibility === 'private' ? 'private' : 'standard') as Visibility,
      encrypted: isEnc,
      durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
      transcript: transcript ?? null,
      actorId: row.actor_id,
      createdAt: row.created_at,
    };
  }

  async createAttachment(
    principal: AuthPrincipal,
    input: {
      bytes: Uint8Array;
      filename: string;
      mimeType: string;
      captureId?: string | null;
      itemId?: string | null;
      visibility?: Visibility;
      durationMs?: number | null;
      transcript?: string | null;
    }
  ): Promise<AttachmentRecord> {
    const isOwner = isOwnerPrincipal(principal);
    if (!isOwner) {
      if (input.itemId) {
        assertScope(principal, 'tasks:annotate');
        this.assertNotProposeOnly(principal, 'attachment:create');
      } else {
        assertScope(principal, 'capture:append');
      }
      await enforceAgentWriteGuard(this.db, principal, 1);
    }
    if (this.archive.backendName === 'none') {
      throw new FolioError({
        message: '当前服务端未挂载对象存储（R2），无法保存附件。',
        type: 'storage_unavailable',
        httpStatus: 503,
        exitCode: 1,
      });
    }
    if (input.bytes.byteLength === 0) {
      throw new FolioError({ message: '附件不能为空。', type: 'validation_error', httpStatus: 400, exitCode: 2 });
    }
    if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new FolioError({
        message: `单个附件不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB。`,
        type: 'validation_error',
        httpStatus: 413,
        exitCode: 2,
      });
    }

    let resolvedVisibility: Visibility = input.visibility === 'private' ? 'private' : 'standard';
    if (input.itemId) {
      const parentItem = await this.getItemDetail(principal, input.itemId);
      if (parentItem.visibility === 'private') resolvedVisibility = 'private';
    }
    if (input.captureId) {
      const parentCap = await this.getCaptureById(principal, input.captureId);
      if (parentCap.visibility === 'private') resolvedVisibility = 'private';
    }

    if (!isOwner && resolvedVisibility === 'private') {
      throw new FolioError({
        message: 'Agent tokens cannot upload private encrypted attachments.',
        type: 'private_vault_restricted',
        httpStatus: 403,
        exitCode: 4,
      });
    }
    this.assertPrivateEncryptionAvailable(resolvedVisibility);

    const safeMime = (input.mimeType || 'application/octet-stream').split(';')[0]!.replace(/[\r\n]+/g, '').trim().toLowerCase().slice(0, 100) || 'application/octet-stream';
    const kind: AttachmentKind = safeMime.startsWith('image/')
      ? 'image'
      : safeMime.startsWith('audio/')
        ? 'audio'
        : 'file';
    const cleanFilename = (input.filename || 'attachment').replace(/[\r\n/\\<>:"|?*]+/g, '_').trim().slice(0, 180) || 'attachment';

    const id = prefixedId('att');
    const now = new Date().toISOString();
    const digest = await sha256Hex(input.bytes);
    const isPrivate = resolvedVisibility === 'private';
    const storageKey = isPrivate ? `attachments/${id}.enc` : `attachments/${id}.bin`;

    const blobPayload = isPrivate
      ? await encryptBinaryBlob(this.encryptionKey!, input.bytes, `attachment:${id}`)
      : input.bytes;

    await this.archive.put(storageKey, blobPayload, {
      contentType: isPrivate ? 'application/octet-stream' : safeMime,
    });

    try {
      const encFilename = await this.maybeEncrypt(cleanFilename, `attachment:${id}:filename`, isPrivate);
      const encTranscript = input.transcript?.trim()
        ? await this.maybeEncrypt(input.transcript.trim().slice(0, 20000), `attachment:${id}:transcript`, isPrivate)
        : { value: null };

      await this.db.run(
        `INSERT INTO attachments (
          id, capture_id, item_id, filename, mime_type, kind, size_bytes, sha256, storage_key,
          visibility, encrypted, duration_ms, transcript, actor_id, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
        [
          id,
          input.captureId ?? null,
          input.itemId ?? null,
          encFilename.value,
          safeMime,
          kind,
          input.bytes.byteLength,
          digest,
          storageKey,
          resolvedVisibility,
          isPrivate ? 1 : 0,
          input.durationMs != null && Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : null,
          encTranscript.value,
          principal.actorId,
          now,
        ]
      );

      await this.recordAuditAndBumpRev({
        principal,
        entityType: input.itemId ? 'item' : 'capture',
        entityId: input.itemId ?? input.captureId ?? id,
        op: 'attachment.create',
        before: null,
        after: {
          attachmentId: id,
          kind,
          sizeBytes: input.bytes.byteLength,
          visibility: resolvedVisibility,
          itemId: input.itemId ?? null,
          captureId: input.captureId ?? null,
        },
        summary: isPrivate ? 'Uploaded encrypted attachment' : `Uploaded ${kind} attachment (${cleanFilename})`,
      });
    } catch (err) {
      await this.archive.delete(storageKey).catch(() => {});
      throw err;
    }

    const row = await this.db.get<AttachmentRow>(`SELECT * FROM attachments WHERE id = ?1`, [id]);
    return this.hydrateAttachment(row!);
  }

  private async itemVisibility(principal: AuthPrincipal, ids: string[]) {
    const rows = await this.db.all<{ id: string; list_slug: string; visibility: Visibility; ai_hidden: number | null }>(
      `SELECT i.id, i.list_slug, i.visibility, l.ai_hidden FROM items i LEFT JOIN lists l ON i.list_slug = l.slug
       WHERE i.id IN (SELECT value FROM json_each(?1))`, [JSON.stringify([...new Set(ids)])]);
    return new Map(rows.map(row => [row.id, row.visibility === 'standard' && row.ai_hidden !== 1 &&
      (!principal.allowedLists.size || principal.allowedLists.has(row.list_slug))]));
  }

  private async visibleAttachments(principal: AuthPrincipal, rows: AttachmentRow[]) {
    if (isOwnerPrincipal(principal) || !rows.length) return rows;
    const canReadItems =
      principal.scopes.has('tasks:read') || principal.scopes.has('inbox:read') || principal.scopes.has('vault:read');
    const canReadCaptures = principal.scopes.has('capture:read');
    const itemIds = rows.flatMap(row => row.item_id ? [row.item_id] : []);
    const captureIds = rows.flatMap(row => row.capture_id ? [row.capture_id] : []);
    const [items, captures] = await Promise.all([
      canReadItems && itemIds.length ? this.itemVisibility(principal, itemIds) : new Map<string, boolean>(),
      canReadCaptures && captureIds.length ? this.db.all<{ id: string }>(
        "SELECT id FROM raw_captures WHERE visibility = 'standard' AND id IN (SELECT value FROM json_each(?1))",
        [JSON.stringify(captureIds)]) : [],
    ]);
    const visibleCaptures = new Set(captures.map(c => c.id));
    return rows.filter(row =>
      row.visibility === 'standard' && row.encrypted === 0 &&
      (!row.item_id || items.get(row.item_id)) &&
      (!row.capture_id || visibleCaptures.has(row.capture_id)) &&
      (row.item_id || canReadCaptures));
  }

  // Batch the snapshot lookup while applying both parent permissions to dual-linked attachments.
  async agentAttachments(principal: AuthPrincipal, itemIds: string[], captureIds: string[]) {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read', 'capture:read']);
    const canReadItems = principal.scopes.has('tasks:read') || principal.scopes.has('inbox:read') || principal.scopes.has('vault:read');
    const rows = await this.db.all<Pick<AttachmentRow, 'id' | 'item_id' | 'capture_id' | 'kind' | 'mime_type' |
      'size_bytes' | 'duration_ms' | 'created_at' | 'filename' | 'transcript'>>(
      `SELECT a.id,a.item_id,a.capture_id,a.kind,a.mime_type,a.size_bytes,a.duration_ms,a.created_at,a.filename,a.transcript
       FROM attachments a LEFT JOIN items i ON i.id=a.item_id LEFT JOIN lists l ON l.slug=i.list_slug
       LEFT JOIN raw_captures c ON c.id=a.capture_id
       WHERE a.visibility='standard' AND a.encrypted=0
       AND (a.item_id IN (SELECT value FROM json_each(?1)) OR a.capture_id IN (SELECT value FROM json_each(?2)))
       AND (a.item_id IS NULL OR (?3 AND i.visibility='standard' AND l.ai_hidden=0
         AND (?4='[]' OR i.list_slug IN (SELECT value FROM json_each(?4)))))
       AND (a.capture_id IS NULL OR (?5 AND c.visibility='standard')) ORDER BY a.created_at DESC`,
      [JSON.stringify(itemIds), JSON.stringify(captureIds), Number(canReadItems),
        JSON.stringify([...principal.allowedLists]), Number(principal.scopes.has('capture:read'))]);
    return rows.map(a => ({
      id: a.id, itemId: a.item_id, captureId: a.capture_id, kind: a.kind, mimeType: a.mime_type,
      sizeBytes: a.size_bytes, durationMs: a.duration_ms, createdAt: a.created_at,
      filename: a.filename, transcript: a.transcript,
    }));
  }

  async listAttachments(
    principal: AuthPrincipal,
    filter: { itemId?: string; captureId?: string; limit?: number } = {}
  ): Promise<AttachmentRecord[]> {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read', 'capture:read']);
    const isOwner = isOwnerPrincipal(principal);
    const where: string[] = [];
    const params: SqlParam[] = [];
    let p = 1;
    if (!isOwner) {
      where.push(`visibility = 'standard' AND encrypted = 0`);
    }
    if (filter.itemId) {
      where.push(`item_id = ?${p++}`);
      params.push(filter.itemId);
    }
    if (filter.captureId) {
      where.push(`capture_id = ?${p++}`);
      params.push(filter.captureId);
    }
    const limit = sanitizeLimit(filter.limit, 100, 300);
    const sql = `SELECT * FROM attachments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${limit}`;
    const rows = await this.db.all<AttachmentRow>(sql, params);
    const visible = await this.visibleAttachments(principal, rows);
    return Promise.all(visible.map(row => this.hydrateAttachment(row)));
  }

  private async attachmentRecord(principal: AuthPrincipal, attachmentId: string) {
    assertAnyReadScope(principal, ['tasks:read', 'inbox:read', 'vault:read', 'capture:read']);
    const row = await this.db.get<AttachmentRow>('SELECT * FROM attachments WHERE id = ?1', [attachmentId]);
    if (!row || !(await this.visibleAttachments(principal, [row])).length) {
      throw new FolioError({ message: 'Attachment not found.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    return this.hydrateAttachment(row);
  }

  private missingAttachment() {
    return new FolioError({ message: 'Attachment object missing in storage.', type: 'not_found', httpStatus: 404, exitCode: 3 });
  }

  private async attachmentBytes(record: AttachmentRecord) {
    const rawBytes = await this.archive.get(record.storageKey);
    if (!rawBytes) throw this.missingAttachment();
    if (!record.encrypted) return rawBytes;
    if (!this.encryptionKey) {
      throw new FolioError({
        message: 'FOLIO_ENCRYPTION_KEY is required to decrypt private attachment.',
        type: 'encryption_key_missing', httpStatus: 400, exitCode: 2,
      });
    }
    return decryptBinaryBlob(this.encryptionKey, rawBytes, `attachment:${record.id}`);
  }

  async getAttachmentBlob(principal: AuthPrincipal, attachmentId: string) {
    const record = await this.attachmentRecord(principal, attachmentId);
    return { record, bytes: await this.attachmentBytes(record) };
  }

  // Authorize before evaluating HTTP validators. Keep the storage key bound to the authorized row.
  async openAttachmentBlob(principal: AuthPrincipal, attachmentId: string) {
    const record = await this.attachmentRecord(principal, attachmentId);
    const read = async (range?: ByteRange) => {
      if (record.encrypted) return this.attachmentBytes(record);
      if (this.archive.getStream) {
        const body = await this.archive.getStream(record.storageKey, range ? { range } : undefined);
        if (!body) throw this.missingAttachment();
        return body;
      }
      const bytes = await this.attachmentBytes(record);
      return range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
    };
    return { record: { ...record }, read };
  }

  async deleteAttachment(principal: AuthPrincipal, attachmentId: string): Promise<{ deleted: boolean }> {
    assertHumanOnly(principal, 'vault:delete');
    const row = await this.db.get<AttachmentRow>(`SELECT * FROM attachments WHERE id = ?1`, [attachmentId]);
    if (!row) {
      throw new FolioError({ message: 'Attachment not found.', type: 'not_found', httpStatus: 404, exitCode: 3 });
    }
    if (this.archive.backendName !== 'none') {
      await this.archive.delete(row.storage_key);
    }
    await this.db.run(`DELETE FROM attachments WHERE id = ?1`, [attachmentId]);
    await this.recordAuditAndBumpRev({
      principal,
      entityType: row.item_id ? 'item' : 'capture',
      entityId: row.item_id ?? row.capture_id ?? attachmentId,
      op: 'attachment.delete',
      before: { attachmentId, kind: row.kind, sizeBytes: row.size_bytes },
      after: { deleted: true },
      summary: `Deleted attachment ${attachmentId}`,
    });
    return { deleted: true };
  }
}
