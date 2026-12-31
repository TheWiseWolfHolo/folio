import { z } from 'zod';

export const ACTOR_KINDS = ['human', 'device', 'agent', 'shortcut', 'system'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const TOKEN_KINDS = ['cap', 'ro', 'agt', 'pat'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export const AGENT_SCOPES = [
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
  'lists:manage',
  'billing:read',
  'billing:write',
  'proposals:create',
  'proposals:read',
  'runs:rollback',
] as const;

export const HUMAN_ONLY_SCOPES = [
  'proposals:approve',
  'vault:delete',
  'tokens:admin',
  'settings:admin',
  'export:all',
  'private:access',
  'realtime:sync',
] as const;

export const ALL_SCOPES = [...AGENT_SCOPES, ...HUMAN_ONLY_SCOPES] as const;
export type Scope = (typeof ALL_SCOPES)[number];
export type TokenScope = Scope;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export const WRITE_MODES = ['direct_full', 'direct_safe', 'propose_only', 'read_only'] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

export const CAPTURE_KINDS = ['text', 'voice', 'link', 'image', 'file', 'clip'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

export const TRIAGE_STATES = ['raw', 'proposed', 'triaged', 'parked'] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];

export const ITEM_KINDS = ['task', 'idea', 'reference', 'waiting_for', 'project'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const ITEM_STATUSES = ['inbox', 'open', 'active', 'blocked', 'done', 'wont_do', 'archived'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const HORIZONS = ['now', 'today', 'evening', 'soon', 'someday', 'vault'] as const;
export type Horizon = (typeof HORIZONS)[number];

export const ENERGY_LEVELS = ['low', 'medium', 'high'] as const;
export type EnergyLevel = (typeof ENERGY_LEVELS)[number];

export const FOCUS_MODES = ['standard', 'floor', 'rescue'] as const;
export type FocusMode = (typeof FOCUS_MODES)[number];

export const VISIBILITIES = ['standard', 'private'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const ATTACHMENT_KINDS = ['image', 'audio', 'file'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export interface AttachmentRecord {
  id: string;
  captureId: string | null;
  itemId: string | null;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  visibility: Visibility;
  encrypted: boolean;
  durationMs: number | null;
  transcript: string | null;
  actorId: string;
  createdAt: string;
}

export const STANCES = ['asserted', 'tentative', 'negated'] as const;
export type EpistemicStance = (typeof STANCES)[number];

export const LIST_KINDS = ['system', 'area', 'project', 'collection'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

export const LIST_TONES = ['ink', 'vermilion', 'sage', 'amber', 'cobalt', 'plum'] as const;
export type ListTone = (typeof LIST_TONES)[number];

export const LIST_ICONS = [
  'inbox',
  'compass',
  'rocket',
  'sparkles',
  'wrench',
  'book-open',
  'lightbulb',
  'users',
  'heart',
  'lock',
  'folder',
  'layers',
  'code',
  'terminal',
  'flame',
  'bookmark',
  'film',
  'music',
  'shopping-bag',
  'plane',
  'wallet',
  'graduation-cap',
  'briefcase',
  'home',
  'star',
  'globe',
  'calendar',
  'cpu',
] as const;
export type ListIcon = (typeof LIST_ICONS)[number];

export const LIST_DEFAULT_SLUGS: ReadonlyArray<{
  slug: string;
  name: string;
  zhName: string;
  icon: ListIcon;
  tone: ListTone;
  kind: ListKind;
  description: string;
  isStarter: boolean;
  aiHidden: boolean;
}> = [
  {
    slug: 'inbox',
    name: 'Inbox',
    zhName: '收件箱',
    icon: 'inbox',
    tone: 'ink',
    kind: 'system',
    description: '随手丢进来的原始想法、语音和链接，稍后由你或 Agent 分拣',
    isStarter: false,
    aiHidden: false,
  },
  {
    slug: 'focus',
    name: 'Focus',
    zhName: '主线',
    icon: 'compass',
    tone: 'vermilion',
    kind: 'area',
    description: '近期最值得推进的核心事项与阶段目标',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'ai',
    name: 'AI',
    zhName: 'AI 与工具',
    icon: 'sparkles',
    tone: 'cobalt',
    kind: 'area',
    description: 'Agent、MCP、提示词、自动化工作流与顺手工具',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'deploy',
    name: 'Deploy',
    zhName: '发布与运维',
    icon: 'rocket',
    tone: 'amber',
    kind: 'area',
    description: '服务器、域名、发版、备份与基础设施维护',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'fixes',
    name: 'Fixes',
    zhName: '修补与琐事',
    icon: 'wrench',
    tone: 'ink',
    kind: 'area',
    description: '顺手修掉的小 bug、零碎杂务与临时跑腿',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'concepts',
    name: 'Concepts',
    zhName: '灵感与构想',
    icon: 'lightbulb',
    tone: 'plum',
    kind: 'collection',
    description: '半成品点子、产品脑暴与值得先囤下来的想法',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'reading',
    name: 'Reading',
    zhName: '阅读与资料',
    icon: 'book-open',
    tone: 'sage',
    kind: 'collection',
    description: '文章、仓库、视频参考和稍后细看的收藏资料',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'people',
    name: 'People',
    zhName: '人际与跟进',
    icon: 'users',
    tone: 'amber',
    kind: 'area',
    description: '要回复的人、约定事项与等待对方反馈的跟进',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'health',
    name: 'Health',
    zhName: '健康与作息',
    icon: 'heart',
    tone: 'sage',
    kind: 'area',
    description: '睡眠、运动、体检、吃药与日常状态照顾',
    isStarter: true,
    aiHidden: false,
  },
  {
    slug: 'private',
    name: 'Private Vault',
    zhName: '私密',
    icon: 'lock',
    tone: 'sage',
    kind: 'system',
    description: '端到端加密，仅本人可见，所有 Agent 无法读取或修改',
    isStarter: false,
    aiHidden: true,
  },
];

export interface ListGroup {
  id: string;
  name: string;
  sortRank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ListBucket {
  groupId: string | null;
  version: number;
  id: string;
  slug: string;
  name: string;
  icon: ListIcon;
  tone: ListTone;
  kind: ListKind;
  description: string;
  isStarter: boolean;
  pinned: boolean;
  aiHidden: boolean;
  archivedAt: string | null;
  authoredBy: 'system' | 'human' | 'agent';
  sortRank: string;
  itemCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface RawCapture {
  id: string;
  receiptNo: number;
  kind: CaptureKind;
  rawText: string;
  polishedText: string | null;
  sourceChannel: string;
  sourceContext: string | null;
  sourceUri: string | null;
  visibility: Visibility;
  encrypted: boolean;
  contentHash: string;
  archiveKey: string | null;
  triageState: TriageState;
  actorId: string;
  idempotencyKey: string;
  capturedAt: string;
  createdAt: string;
}

export interface MicroStep {
  id: string;
  itemId: string;
  title: string;
  isDone: boolean;
  isStarter: boolean;
  effortMin: number | null;
  sortRank: string;
  acceptanceState: 'accepted' | 'proposed' | 'dismissed';
  authoredBy: 'human' | 'agent';
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentAnnotation {
  id: string;
  targetType: 'capture' | 'item';
  targetId: string;
  kind: 'summary' | 'triage_note' | 'first_step_suggestion' | 'conflict_copy' | 'uncertainty_flag' | 'agent_note';
  content: string;
  meta: Record<string, unknown>;
  confidence: number | null;
  authorActorId: string;
  runId: string | null;
  status: 'active' | 'accepted' | 'dismissed';
  createdAt: string;
}

export const REMIND_TIERS = ['passive', 'standard', 'alarm'] as const;
export type RemindTier = (typeof REMIND_TIERS)[number];

export const BRIEFING_CHANNELS = ['telegram', 'ios', 'both', 'off'] as const;
export type BriefingChannel = (typeof BRIEFING_CHANNELS)[number];

export interface FolioItem {
  id: string;
  kind: ItemKind;
  title: string;
  bodyMd: string;
  aiSummary: string | null;
  firstStep: string | null;
  status: ItemStatus;
  horizon: Horizon;
  listSlug: string;
  hardDeadlineAt: string | null;
  schedule: ItemSchedule | null;
  billing?: ItemBilling;
  remindAt: string | null;
  remindTier: RemindTier;
  remindOrigin: 'human' | 'agent';
  recurrenceRule: string | null;
  recurrenceSeriesId: string | null;
  recurrenceSeq: number | null;
  snoozedUntil: string | null;
  waitingOn: string | null;
  energyLevel: EnergyLevel | null;
  effortMin: number | null;
  stance: EpistemicStance;
  confidence: number | null;
  visibility: Visibility;
  encrypted: boolean;
  tags: string[];
  aiTags: string[];
  contexts: string[];
  sourceCaptureId: string | null;
  sourceQuote: string | null;
  sourceSpanStart: number | null;
  sourceSpanEnd: number | null;
  authoredBy: 'human' | 'agent';
  sortRank: string;
  version: number;
  etag: string;
  rolloverCount: number;
  dwellDays: number;
  wontDoReason: string | null;
  createdByActorId: string;
  createdAt: string;
  movedAt: string;
  updatedAt: string;
  completedAt: string | null;
  steps?: MicroStep[];
  annotations?: AgentAnnotation[];
}

export interface ProposalOperation {
  op: 'update_item' | 'merge_items' | 'set_hard_deadline' | 'archive_item' | 'complete_item';
  itemId: string;
  ifMatchEtag: string;
  patch: Record<string, unknown>;
  beforeSnapshot?: Record<string, unknown>;
}

export interface ChangeProposal {
  id: string;
  runId: string;
  actorId: string;
  tokenId: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'conflicted';
  /** Deterministically generated by server — never blindly trusting Agent claims. */
  serverDiffSummary: string;
  agentReason: string | null;
  operations: ProposalOperation[];
  createdAt: string;
  resolvedAt: string | null;
}

export interface AuditEvent {
  seq: number;
  eventId: string;
  runId: string | null;
  hlc: string;
  actorId: string;
  actorName: string;
  actorKind: ActorKind;
  tokenId: string | null;
  entityType: 'capture' | 'item' | 'step' | 'annotation' | 'proposal' | 'token' | 'setting' | 'list';
  entityId: string;
  op: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  reason: string | null;
  revertsRunId: string | null;
  createdAt: string;
}

export interface AgentRunSummary {
  runId: string;
  actorId: string;
  actorName: string;
  tokenPrefix: string | null;
  createdAt: string;
  eventCount: number;
  addedCount: number;
  modifiedCount: number;
  archivedCount: number;
  sourceCaptureIds: string[];
  reverted: boolean;
  revertedAt: string | null;
  events: AuditEvent[];
}

export interface CapabilityTokenRecord {
  id: string;
  actorId: string;
  name: string;
  kind: TokenKind;
  keyId: string;
  prefix: string;
  scopes: Scope[];
  writeMode: WriteMode;
  allowedLists: string[];
  dailyWriteLimit: number;
  minuteWriteLimit: number;
  writesToday: number;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface AuthPrincipal {
  kind: 'human' | 'token';
  actorId: string;
  displayName: string;
  tokenId: string | null;
  tokenKind: TokenKind | null;
  tokenPrefix: string | null;
  scopes: Set<Scope>;
  writeMode: WriteMode;
  allowedLists: Set<string>; // empty = all non-ai_hidden lists
  dailyWriteLimit: number;
  minuteWriteLimit: number;
}

export const RHYTHM_KEYS = {
  dayStartTime: 'day_start_time', eveningTime: 'evening_time',
  morningBriefingEnabled: 'morning_briefing_enabled', eveningBriefingEnabled: 'evening_briefing_enabled',
  briefingChannel: 'briefing_channel',
} as const;

export const RHYTHM_DEFAULTS = {
  dayStartTime: '11:00', eveningTime: '21:00', morningBriefingEnabled: true,
  eveningBriefingEnabled: true, briefingChannel: 'both',
} as const;

export interface WorkspaceSettings {
  dayStartTime: string;
  eveningTime: string;
  morningBriefingEnabled: boolean;
  eveningBriefingEnabled: boolean;
  briefingChannel: BriefingChannel;
  timezone: string;
  agentWritesEnabled: boolean;
  todayCapacityLimit: number;
  focusMode: FocusMode;
  staleDaysThreshold: number;
  encryptionEnabled: boolean;
  r2ArchiveConfigured: boolean;
}

export interface ResurfaceBrief {
  morningCarryover: FolioItem[];
  morningCarryoverCount: number;
  staleNudges: FolioItem[];
  forgottenGems: FolioItem[];
  unprocessedCapturesCount: number;
  pendingProposalsCount: number;
  todayCount: number;
  todayCapacityLimit: number;
}

export class FolioError extends Error {
  readonly code: number; // Maps directly to CLI semantic exit codes 1..6 & HTTP status
  readonly httpStatus: number;
  readonly type: string;
  readonly recoverable: boolean;
  readonly suggestions: string[];

  constructor(opts: {
    message: string;
    type: string;
    httpStatus: number;
    exitCode: number;
    recoverable?: boolean;
    suggestions?: string[];
  }) {
    super(opts.message);
    this.name = 'FolioError';
    this.type = opts.type;
    this.httpStatus = opts.httpStatus;
    this.code = opts.exitCode;
    this.recoverable = opts.recoverable ?? false;
    this.suggestions = opts.suggestions ?? [];
  }
}

// Zod Input Schemas (shared across REST API, MCP Tools, and CLI)
export const CaptureAppendInputSchema = z.object({
  rawText: z.string().min(1).max(100_000),
  polishedText: z.string().max(100_000).optional(),
  kind: z.enum(CAPTURE_KINDS).default('text'),
  sourceChannel: z.string().min(1).max(64).default('web'),
  sourceContext: z.string().max(500).optional(),
  sourceUri: z.string().max(2048).optional(),
  visibility: z.enum(VISIBILITIES).default('standard'),
  capturedAt: z.string().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const inStoredYearBounds = (year: number) => year >= 1970 && year <= 2999;
const inInputYearBounds = (year: number) => year >= 1971 && year <= 2998;

export const ReminderTimeSchema = z.string().max(64).datetime({ offset: true })
  .refine(value => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && inInputYearBounds(new Date(ms).getUTCFullYear());
  }, 'Reminder timestamp must be between years 1971 and 2998')
  .transform(value => new Date(value).toISOString());

export const StoredDateOnlySchema = z.string().date()
  .refine(value => inStoredYearBounds(Number(value.slice(0, 4))), 'Date year must be between 1970 and 2999');

export const DateOnlySchema = z.string().date()
  .refine(value => inInputYearBounds(Number(value.slice(0, 4))), 'Date year must be between 1971 and 2998');

export const HardDeadlineSchema = z.union([
  DateOnlySchema,
  z.string().max(64).datetime({ offset: true }).refine(value => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && inInputYearBounds(new Date(ms).getUTCFullYear());
  }, 'Deadline year must be between 1971 and 2998'),
]);
export const WindowDaysSchema = z.number().int().min(1).max(365).default(30);
export const ItemScheduleSchema = z.object({
  basis: z.enum(['reminder', 'deadline']),
  anchorDate: StoredDateOnlySchema,
  timeZone: z.string().min(1).max(100).refine(timeZone => {
    try { return !/^[+-]/.test(timeZone) && Boolean(new Intl.DateTimeFormat('en', { timeZone })); }
    catch { return false; }
  }, 'Expected an IANA timezone'),
  leadDays: z.number().int().min(0).max(3650).nullable(),
  reminderLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
  surfaceMode: z.enum(['normal', 'forecast_only']).optional(),
}).strict();
export type ItemSchedule = z.infer<typeof ItemScheduleSchema>;

export const ItemBillingSchema = z.object({
  amount: z.string().regex(/^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/).refine(v => Number(v) > 0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  paymentAlias: z.string().trim().min(1).max(64).refine(v => v.normalize('NFKC').replace(/\D/g, '').length < 13,
    'Use a card alias, never a full card number'),
  settle: z.enum(['auto', 'manual']),
  mode: z.enum(['notify', 'forecast_only']),
}).strict();
export type ItemBilling = z.infer<typeof ItemBillingSchema>;

export const RenewItemInputSchema = z.object({
  ifMatchEtag: z.string().min(1).max(128),
  nextDeadline: DateOnlySchema.nullable().optional(),
  preset: z.enum(['1m', '3m', '1y']).optional(),
  nextRemindAt: ReminderTimeSchema.nullable().optional(),
  stopRenewing: z.boolean().optional(),
}).strict();
export type RenewItemInput = z.infer<typeof RenewItemInputSchema>;

export const ItemFiltersSchema = z.object({
  activeOnly: z.boolean().optional(),
  dueFrom: DateOnlySchema.optional(),
  dueTo: DateOnlySchema.optional(),
  hasBilling: z.boolean().optional(),
  hasRecurrence: z.boolean().optional(),
});
export type ItemFilters = z.infer<typeof ItemFiltersSchema>;
export type TodayReason = 'planned' | 'reminder_today' | 'due_today' | 'due_past';

export const RecurrenceRuleSchema = z.string().max(100)
  .regex(/^(daily|weekdays|weekly:[1-7](,[1-7])*|monthly:([1-9]|[12]\d|3[01])|every_months:([2-9]|1[0-2]):([1-9]|[12]\d|3[01])|yearly:(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])|after_done:([1-9]\d?|[12]\d\d|3[0-5]\d|36[0-5]))$/)
  .transform(rule => rule.startsWith('weekly:')
    ? 'weekly:' + [...new Set(rule.slice(7).split(','))].sort().join(',')
    : rule);

export const CreateItemInputSchema = z.object({
  kind: z.enum(ITEM_KINDS).default('task'),
  title: z.string().min(1).max(500),
  bodyMd: z.string().max(100_000).default(''),
  aiSummary: z.string().max(4000).optional(),
  firstStep: z.string().max(500).optional(),
  status: z.enum(ITEM_STATUSES).default('open'),
  horizon: z.enum(HORIZONS).default('today'),
  listSlug: z.string().min(1).max(64).default('inbox'),
  hardDeadlineAt: HardDeadlineSchema.nullable().optional(),
  schedule: ItemScheduleSchema.nullable().optional(),
  billing: ItemBillingSchema.nullable().optional(),
  remindAt: ReminderTimeSchema.nullable().optional(),
  remindTier: z.enum(REMIND_TIERS).optional(),
  recurrenceRule: RecurrenceRuleSchema.nullable().optional(),
  waitingOn: z.string().max(200).nullable().optional(),
  energyLevel: z.enum(ENERGY_LEVELS).nullable().optional(),
  effortMin: z.number().int().min(1).max(600).nullable().optional(),
  stance: z.enum(STANCES).default('asserted'),
  confidence: z.number().min(0).max(1).nullable().optional(),
  visibility: z.enum(VISIBILITIES).default('standard'),
  tags: z.array(z.string().min(1).max(48)).max(20).default([]),
  aiTags: z.array(z.string().min(1).max(48)).max(20).default([]),
  contexts: z.array(z.string().min(1).max(48)).max(10).default([]),
  sourceCaptureId: z.string().nullable().optional(),
  sourceQuote: z.string().max(2000).nullable().optional(),
  sourceSpanStart: z.number().int().min(0).nullable().optional(),
  sourceSpanEnd: z.number().int().min(0).nullable().optional(),
  steps: z
    .array(
      z.object({
        title: z.string().min(1).max(300),
        isDone: z.boolean().optional(),
        isStarter: z.boolean().optional(),
        effortMin: z.number().int().min(1).max(240).optional(),
      })
    )
    .max(30)
    .optional(),
  createdAt: z.string().max(64).optional(),
  completedAt: z.string().max(64).nullable().optional(),
  reason: z.string().max(500).optional(),
  runId: z.string().max(64).optional(),
  idempotencyKey: z.string().max(128).optional(),
});

export const TriageCaptureInputSchema = z.object({
  captureId: z.string().min(1),
  markState: z.enum(['triaged', 'parked']).default('triaged'),
  items: z.array(CreateItemInputSchema.omit({ sourceCaptureId: true })).max(25),
  dryRun: z.boolean().default(false),
  runId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});

export const AnnotateItemInputSchema = z.object({
  itemId: z.string().min(1),
  appendNote: z.string().max(20_000).optional(),
  aiSummary: z.string().max(4000).optional(),
  firstStep: z.string().max(500).optional(),
  addAiTags: z.array(z.string().min(1).max(48)).max(20).optional(),
  removeAiTags: z.array(z.string().min(1).max(48)).max(20).optional(),
  horizon: z.enum(HORIZONS).optional(),
  energyLevel: z.enum(ENERGY_LEVELS).nullable().optional(),
  effortMin: z.number().int().min(1).max(600).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  proposeSteps: z
    .array(
      z.object({
        title: z.string().min(1).max(300),
        isStarter: z.boolean().optional(),
        effortMin: z.number().int().min(1).max(240).optional(),
      })
    )
    .max(20)
    .optional(),
  annotationKind: z
    .enum(['summary', 'triage_note', 'first_step_suggestion', 'uncertainty_flag', 'agent_note'])
    .optional(),
  annotationContent: z.string().max(8000).optional(),
  reason: z.string().max(500).optional(),
  runId: z.string().max(64).optional(),
});

export const CreateTokenInputSchema = z.object({
  name: z.string().min(1).max(80),
  kind: z.enum(TOKEN_KINDS).default('agt'),
  scopes: z.array(z.enum(ALL_SCOPES)).min(1),
  writeMode: z.enum(WRITE_MODES).default('direct_safe'),
  allowedLists: z.array(z.string().min(1).max(64)).default([]),
  dailyWriteLimit: z.number().int().min(1).max(20000).default(300),
  minuteWriteLimit: z.number().int().min(1).max(600).default(30),
  ttlDays: z.number().int().min(1).max(3650).nullable().optional(),
});

export const UpdateTokenInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  scopes: z.array(z.enum(ALL_SCOPES)).min(1).optional(),
  writeMode: z.enum(WRITE_MODES).optional(),
  allowedLists: z.array(z.string().min(1).max(64)).optional(),
  dailyWriteLimit: z.number().int().min(1).max(20000).optional(),
  minuteWriteLimit: z.number().int().min(1).max(600).optional(),
  ttlDays: z.number().int().min(1).max(3650).nullable().optional(),
});

export const UpdateItemInputSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  bodyMd: z.string().max(100_000).optional(),
  aiSummary: z.string().max(4000).nullable().optional(),
  firstStep: z.string().max(500).nullable().optional(),
  kind: z.enum(ITEM_KINDS).optional(),
  status: z.enum(ITEM_STATUSES).optional(),
  horizon: z.enum(HORIZONS).optional(),
  listSlug: z.string().min(1).max(64).optional(),
  hardDeadlineAt: HardDeadlineSchema.nullable().optional(),
  schedule: ItemScheduleSchema.nullable().optional(),
  billing: ItemBillingSchema.nullable().optional(),
  remindAt: ReminderTimeSchema.nullable().optional(),
  remindTier: z.enum(REMIND_TIERS).optional(),
  recurrenceRule: RecurrenceRuleSchema.nullable().optional(),
  snoozedUntil: ReminderTimeSchema.nullable().optional(),
  waitingOn: z.string().max(200).nullable().optional(),
  energyLevel: z.enum(ENERGY_LEVELS).nullable().optional(),
  effortMin: z.number().int().min(1).max(600).nullable().optional(),
  visibility: z.enum(VISIBILITIES).optional(),
  tags: z.array(z.string().min(1).max(48)).max(20).optional(),
  aiTags: z.array(z.string().min(1).max(48)).max(20).optional(),
  wontDoReason: z.string().max(500).nullable().optional(),
  rolloverCount: z.number().int().min(0).max(1000).optional(),
  ifMatchEtag: z.string().min(1).max(128).optional(),
  runId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});

export const AddStepInputSchema = z.object({
  title: z.string().trim().min(1).max(300),
  isStarter: z.boolean().optional(),
  effortMin: z.number().int().min(1).max(240).nullable().optional(),
});

export const ToggleStepInputSchema = z.object({
  isDone: z.boolean().optional(),
  acceptanceState: z.enum(['accepted', 'dismissed']).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  ifMatchEtag: z.string().min(1).max(128).optional(),
});

export const CreateProposalInputSchema = z.object({
  runId: z.string().max(64).optional(),
  agentReason: z.string().max(500).optional(),
  operations: z
    .array(
      z.object({
        op: z.enum(['update_item', 'merge_items', 'set_hard_deadline', 'archive_item', 'complete_item']),
        itemId: z.string().min(1).max(64),
        ifMatchEtag: z.string().min(1).max(128),
        patch: UpdateItemInputSchema.omit({ ifMatchEtag: true, runId: true, reason: true }),
      })
    )
    .min(1)
    .max(50),
});

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const UpdateSettingsInputSchema = z.object({
  dayStartTime: clockTime.optional(),
  eveningTime: clockTime.optional(),
  morningBriefingEnabled: z.boolean().optional(),
  eveningBriefingEnabled: z.boolean().optional(),
  briefingChannel: z.enum(BRIEFING_CHANNELS).optional(),
  timezone: z.string().min(1).max(100).refine(timeZone => {
    if (/^[+-]/.test(timeZone)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone });
      return true;
    } catch {
      return false;
    }
  }, 'Expected an IANA timezone').optional(),
  agentWritesEnabled: z.boolean().optional(),
  todayCapacityLimit: z.number().int().min(1).max(20).optional(),
  focusMode: z.enum(FOCUS_MODES).optional(),
  staleDaysThreshold: z.number().int().min(1).max(60).optional(),
});

export const CreateListInputSchema = z.object({
  slug: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  icon: z.enum(LIST_ICONS).optional(),
  tone: z.enum(LIST_TONES).optional(),
  kind: z.enum(LIST_KINDS).optional(),
  description: z.string().trim().max(240).optional(),
  pinned: z.boolean().optional(),
  aiHidden: z.boolean().optional(),
  runId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});

const GroupIdSchema = z.string().startsWith('grp_').max(64);
export const ListGroupInputSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const UpdateGroupInputSchema = ListGroupInputSchema.partial().extend({
  ifMatchVersion: z.number().int().positive().optional(),
});
export const ReorderListsInputSchema = z.object({
  orderedSlugs: z.array(z.string().min(1).max(64)).optional(),
  orderedGroupIds: z.array(GroupIdSchema).optional(),
  moves: z.array(z.object({ slug: z.string().min(1).max(64), groupId: GroupIdSchema.nullable() }).strict()).optional(),
}).strict();

export const UpdateListInputSchema = z.object({
  groupId: GroupIdSchema.nullable().optional(),
  ifMatchVersion: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  icon: z.enum(LIST_ICONS).optional(),
  tone: z.enum(LIST_TONES).optional(),
  kind: z.enum(LIST_KINDS).optional(),
  description: z.string().trim().max(240).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  runId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});

export const MergeListInputSchema = z.object({
  sourceSlug: z.string().trim().min(1).max(64),
  targetSlug: z.string().trim().min(1).max(64),
  archiveSource: z.boolean().optional(),
  runId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});
