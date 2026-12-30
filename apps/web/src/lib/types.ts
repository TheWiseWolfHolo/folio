export type ViewTab = 'focus' | 'inbox' | 'vault' | 'agent' | 'security';
export type FocusMode = 'standard' | 'floor' | 'rescue';
export type Horizon = 'now' | 'today' | 'evening' | 'soon' | 'someday' | 'vault';
export type ItemKind = 'task' | 'idea' | 'reference' | 'waiting_for' | 'project';
export type ItemStatus = 'inbox' | 'open' | 'active' | 'blocked' | 'done' | 'wont_do' | 'archived';
export type EnergyLevel = 'low' | 'medium' | 'high';
export type Visibility = 'standard' | 'private';
export type CaptureKind = 'text' | 'voice' | 'link' | 'image' | 'file' | 'clip';
export type TriageState = 'raw' | 'proposed' | 'triaged' | 'parked';
export type WriteMode = 'direct_safe' | 'propose_only' | 'read_only';

export type ListKind = 'system' | 'area' | 'project' | 'collection';
export type ListTone = 'ink' | 'vermilion' | 'sage' | 'amber' | 'cobalt' | 'plum';
export type ListIcon =
  | 'inbox'
  | 'compass'
  | 'rocket'
  | 'sparkles'
  | 'wrench'
  | 'book-open'
  | 'lightbulb'
  | 'users'
  | 'heart'
  | 'lock'
  | 'folder'
  | 'layers'
  | 'code'
  | 'terminal'
  | 'flame'
  | 'bookmark'
  | 'film'
  | 'music'
  | 'shopping-bag'
  | 'plane'
  | 'wallet'
  | 'graduation-cap'
  | 'briefcase'
  | 'home'
  | 'star'
  | 'globe'
  | 'calendar'
  | 'cpu';

export interface ListBucket {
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
  itemCount?: number;
}

export interface MicroStep {
  id: string;
  itemId: string;
  title: string;
  isDone: boolean;
  isStarter: boolean;
  effortMin: number | null;
  acceptanceState: 'accepted' | 'proposed' | 'dismissed';
  authoredBy: 'human' | 'agent';
}

export interface AgentAnnotation {
  id: string;
  kind: string;
  content: string;
  confidence: number | null;
  runId: string | null;
  createdAt: string;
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
  capturedAt: string;
  createdAt: string;
}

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
  remindAt: string | null;
  remindOrigin?: 'human' | 'agent';
  recurrenceRule?: string | null;
  recurrenceSeriesId?: string | null;
  recurrenceSeq?: number | null;
  waitingOn: string | null;
  energyLevel: EnergyLevel | null;
  effortMin: number | null;
  stance: 'asserted' | 'tentative' | 'negated';
  confidence: number | null;
  visibility: Visibility;
  encrypted: boolean;
  tags: string[];
  aiTags: string[];
  sourceCaptureId: string | null;
  sourceQuote: string | null;
  authoredBy: 'human' | 'agent';
  version: number;
  etag: string;
  rolloverCount: number;
  dwellDays: number;
  wontDoReason: string | null;
  createdAt: string;
  movedAt: string;
  updatedAt: string;
  completedAt: string | null;
  steps?: MicroStep[];
  annotations?: AgentAnnotation[];
}

export interface ChangeProposal {
  id: string;
  runId: string;
  actorId: string;
  status: 'pending' | 'approved' | 'rejected' | 'conflicted';
  serverDiffSummary: string;
  agentReason: string | null;
  operations: Array<{
    op: string;
    itemId: string;
    ifMatchEtag: string;
    patch: Record<string, unknown>;
    beforeSnapshot?: Record<string, unknown>;
  }>;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AuditEvent {
  seq: number;
  eventId: string;
  runId: string | null;
  actorName: string;
  actorKind: string;
  entityType: string;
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
  name: string;
  kind: 'cap' | 'ro' | 'agt' | 'pat';
  keyId: string;
  prefix: string;
  scopes: string[];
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

export interface WorkspaceSettings {
  agentWritesEnabled: boolean;
  todayCapacityLimit: number;
  focusMode: FocusMode;
  staleDaysThreshold: number;
  timezone?: string;
  encryptionEnabled: boolean;
  r2ArchiveConfigured: boolean;
}

export interface ResurfaceBrief {
  morningCarryover: FolioItem[];
  morningCarryoverCount?: number;
  staleNudges: FolioItem[];
  forgottenGems: FolioItem[];
  unprocessedCapturesCount: number;
  pendingProposalsCount: number;
  todayCount: number;
  todayCapacityLimit: number;
}

export type AttachmentKind = 'image' | 'audio' | 'file';

export interface AttachmentRecord {
  id: string;
  captureId: string | null;
  itemId: string | null;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  sha256: string;
  visibility: Visibility;
  encrypted: boolean;
  durationMs: number | null;
  transcript: string | null;
  createdAt: string;
}

export interface ReminderDeliverySummary {
  iosScheduled: boolean;
  telegramState: string | null;
  telegramError: string | null;
}

export interface UpcomingReminderItem {
  id: string;
  title: string;
  visibility: Visibility;
  remindAt: string;
  remindOrigin: 'human' | 'agent';
  recurrenceRule: string | null;
  listSlug: string;
  etag: string;
  deliverySummary: ReminderDeliverySummary;
}

export interface PushDeliveryRow {
  channel: string;
  state: string;
  attempts: number;
  remindAt: string;
  updatedAt: string;
  lastError: string | null;
}

export interface PushStatusResponse {
  ok: boolean;
  telegramConfigured: boolean;
  telegramChatBound: boolean;
  webhookConfigured: boolean;
  recentDeliveries: PushDeliveryRow[];
}

export interface WorkspaceSnapshot {
  serverTime: string;
  rev: number;
  settings: WorkspaceSettings;
  lists: ListBucket[];
  knownTags: string[];
  rawCaptures: RawCapture[];
  todayItems: FolioItem[];
  eveningItems: FolioItem[];
  pendingProposals: ChangeProposal[];
  resurface: ResurfaceBrief;
  allItems: FolioItem[];
  allCaptures: RawCapture[];
  runs: AgentRunSummary[];
  attachments?: AttachmentRecord[];
}

export interface ReceiptToast {
  id: string;
  label: string;
  sub?: string;
  tone?: 'sage' | 'signal' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}
