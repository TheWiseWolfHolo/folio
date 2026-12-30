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
  encryptionEnabled: boolean;
  r2ArchiveConfigured: boolean;
}

export interface ResurfaceBrief {
  morningCarryover: FolioItem[];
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

export type TtsDriverId = 'fish-audio' | 'openai-compat' | 'custom-http' | 'browser';
export type BriefingMode = 'today_briefing' | 'next_step' | 'evening_review' | 'custom';

export interface TtsVoicePreset {
  id: string;
  name: string;
  driver: Exclude<TtsDriverId, 'browser'>;
  voiceId: string;
  model?: string;
  speed?: number;
  note?: string;
}

export interface ProviderDriverMeta {
  id: TtsDriverId;
  name: string;
  version: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  recommendedModels: Array<{ id: string; label: string; free?: boolean }>;
  capabilities: {
    tts: boolean;
    voiceDirectory: boolean;
    customVoiceId: boolean;
    multiKeyFailover: boolean;
    balanceCheck: boolean;
  };
}

export interface ProviderVoiceEntry {
  id: string;
  name: string;
  description?: string;
  author?: string;
  languages?: string[];
}

export interface ExtensionsConfigView {
  ttsDriver: TtsDriverId;
  ttsBaseUrl: string;
  ttsModel: string;
  ttsSpeed: number;
  ttsFormat: 'mp3' | 'wav' | 'opus';
  activeVoicePresetId: string;
  voicePresets: TtsVoicePreset[];
  customHttp: {
    method: 'POST' | 'GET';
    url: string;
    headersJson: string;
    bodyTemplateJson: string;
    responseContentType: string;
  };
  notificationsEnabled: boolean;
  autoSpeakReminders: boolean;
  autoSpeakTimerDone: boolean;
  reminderLeadMin: number;
  hasCustomTtsKey: boolean;
  aiAssist: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    hasCustomAiKey: boolean;
  };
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
