import type {
  CapabilityTokenRecord,
  ChangeProposal,
  FolioItem,
  RawCapture,
  WorkspaceSettings,
  WorkspaceSnapshot,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: { type?: string; message?: string };
  } & T;
  if (!res.ok) {
    throw new ApiError(res.status, data.error?.type || 'http_error', data.error?.message || `请求失败（${res.status}）`);
  }
  return data;
}

// ==================== OFFLINE CAPTURE OUTBOX ====================

export interface QueuedCapture {
  idempotencyKey: string;
  rawText: string;
  kind: 'text' | 'voice' | 'link';
  sourceChannel: string;
  visibility: 'standard' | 'private';
  capturedAt: string;
}

const OUTBOX_KEY = 'folio-offline-outbox-v1';

export function readOfflineOutbox(): QueuedCapture[] {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    return raw ? (JSON.parse(raw) as QueuedCapture[]) : [];
  } catch {
    return [];
  }
}

export function enqueueOfflineCapture(entry: QueuedCapture): boolean {
  try {
    const list = readOfflineOutbox();
    if (!list.some((x) => x.idempotencyKey === entry.idempotencyKey)) {
      list.push(entry);
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(list));
    }
    return true;
  } catch {
    return false;
  }
}

export function removeOfflineCapture(idempotencyKey: string): void {
  try {
    const next = readOfflineOutbox().filter((x) => x.idempotencyKey !== idempotencyKey);
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota / private mode
  }
}

export async function flushOfflineOutbox(): Promise<{ flushed: number; dropped: number }> {
  const pending = readOfflineOutbox();
  if (pending.length === 0) return { flushed: 0, dropped: 0 };
  let flushed = 0;
  let dropped = 0;
  for (const item of pending) {
    try {
      await api.appendCapture(item);
      removeOfflineCapture(item.idempotencyKey);
      flushed += 1;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
        // Only drop permanently malformed payloads; keep captures safe across 401/403/408/423/429/5xx!
        removeOfflineCapture(item.idempotencyKey);
        dropped += 1;
        continue;
      }
      break;
    }
  }
  return { flushed, dropped };
}

// ==================== API METHODS ====================

export const api = {
  getAuthStatus: () =>
    apiFetch<{
      ok: boolean;
      authenticated: boolean;
      passphraseRequired: boolean;
      cfAccessConfigured: boolean;
      localBypassActive: boolean;
      realtimeMode?: 'sse' | 'ws' | 'poll';
      displayName: string | null;
    }>('/api/v1/auth/status'),

  login: (passphrase: string) =>
    apiFetch<{ ok: boolean; authenticated: boolean }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passphrase }),
    }),

  logout: () => apiFetch<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' }),

  getSnapshot: () => apiFetch<{ ok: boolean } & WorkspaceSnapshot>('/api/v1/snapshot'),

  search: (q: string, signal?: AbortSignal) =>
    apiFetch<{ ok: boolean; items: FolioItem[]; captures: RawCapture[]; softTimeHint: string | null }>(
      `/api/v1/search?q=${encodeURIComponent(q)}`,
      { signal }
    ),

  appendCapture: (input: {
    rawText: string;
    polishedText?: string;
    kind?: 'text' | 'voice' | 'link';
    sourceChannel?: string;
    visibility?: 'standard' | 'private';
    capturedAt?: string;
    idempotencyKey?: string;
  }) =>
    apiFetch<{ ok: boolean; deduplicated: boolean; receiptLabel: string; capture: RawCapture }>('/api/v1/captures', {
      method: 'POST',
      headers: input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : undefined,
      body: JSON.stringify(input),
    }),

  triageCapture: (captureId: string, body: { markState?: 'triaged' | 'parked'; items: Array<Record<string, unknown>>; reason?: string }) =>
    apiFetch<{ ok: boolean; runId: string; capture: RawCapture; createdItems: FolioItem[] }>(
      `/api/v1/captures/${encodeURIComponent(captureId)}/triage`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  createItem: (body: Record<string, unknown>) =>
    apiFetch<{ ok: boolean; item: FolioItem }>('/api/v1/items', { method: 'POST', body: JSON.stringify(body) }),

  updateItem: (itemId: string, patch: Record<string, unknown>, ifMatchEtag?: string) =>
    apiFetch<{ ok: boolean; mode: 'applied' | 'proposed'; item?: FolioItem; proposal?: ChangeProposal; runId?: string }>(
      `/api/v1/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: ifMatchEtag ? { 'If-Match': ifMatchEtag } : undefined,
        body: JSON.stringify(patch),
      }
    ),

  addStep: (itemId: string, title: string, isStarter = false) =>
    apiFetch<{ ok: boolean; item: FolioItem }>(`/api/v1/items/${encodeURIComponent(itemId)}/steps`, {
      method: 'POST',
      body: JSON.stringify({ title, isStarter }),
    }),

  toggleStep: (
    itemId: string,
    stepId: string,
    patch: { isDone?: boolean; acceptanceState?: 'accepted' | 'dismissed'; title?: string }
  ) =>
    apiFetch<{ ok: boolean; item: FolioItem }>(
      `/api/v1/items/${encodeURIComponent(itemId)}/steps/${encodeURIComponent(stepId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) }
    ),

  listLists: (includeArchived = false) =>
    apiFetch<{ ok: boolean; lists: import('./types').ListBucket[] }>(
      `/api/v1/lists${includeArchived ? '?includeArchived=1' : ''}`
    ),

  createList: (body: {
    name: string;
    slug?: string;
    icon?: import('./types').ListIcon;
    tone?: import('./types').ListTone;
    kind?: import('./types').ListKind;
    description?: string;
    pinned?: boolean;
    aiHidden?: boolean;
  }) =>
    apiFetch<{ ok: boolean; list: import('./types').ListBucket; runId: string }>('/api/v1/lists', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateList: (
    slug: string,
    patch: {
      name?: string;
      icon?: import('./types').ListIcon;
      tone?: import('./types').ListTone;
      kind?: import('./types').ListKind;
      description?: string;
      pinned?: boolean;
      archived?: boolean;
    }
  ) =>
    apiFetch<{ ok: boolean; list: import('./types').ListBucket; runId: string }>(
      `/api/v1/lists/${encodeURIComponent(slug)}`,
      { method: 'PATCH', body: JSON.stringify(patch) }
    ),

  mergeList: (sourceSlug: string, targetSlug: string, archiveSource = true) =>
    apiFetch<{ ok: boolean; sourceSlug: string; targetSlug: string; movedCount: number; archivedSource: boolean; runId: string }>(
      `/api/v1/lists/${encodeURIComponent(sourceSlug)}/merge`,
      { method: 'POST', body: JSON.stringify({ targetSlug, archiveSource }) }
    ),

  approveProposal: (id: string) =>
    apiFetch<{ ok: boolean; proposal: ChangeProposal }>(`/api/v1/proposals/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
    }),

  rejectProposal: (id: string) =>
    apiFetch<{ ok: boolean; proposal: ChangeProposal }>(`/api/v1/proposals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
    }),

  rollbackRun: (runId: string) =>
    apiFetch<{ ok: boolean; runId: string; revertedCount: number; skippedConflicts: Array<{ entityId: string; reason: string }> }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/rollback`,
      { method: 'POST' }
    ),

  listTokens: () => apiFetch<{ ok: boolean; tokens: CapabilityTokenRecord[] }>('/api/v1/tokens'),

  createToken: (body: {
    name: string;
    kind: 'cap' | 'ro' | 'agt' | 'pat';
    scopes: string[];
    writeMode: 'direct_safe' | 'propose_only' | 'read_only';
    allowedLists: string[];
    dailyWriteLimit: number;
    minuteWriteLimit: number;
    ttlDays: number | null;
  }) =>
    apiFetch<{ ok: boolean; record: CapabilityTokenRecord; plaintextToken: string }>('/api/v1/tokens', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateToken: (
    id: string,
    patch: {
      name?: string;
      scopes?: string[];
      writeMode?: 'direct_safe' | 'propose_only' | 'read_only';
      dailyWriteLimit?: number;
      minuteWriteLimit?: number;
      ttlDays?: number | null;
    }
  ) =>
    apiFetch<{ ok: boolean; record: CapabilityTokenRecord }>(`/api/v1/tokens/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  revokeToken: (id: string) =>
    apiFetch<{ ok: boolean; revoked: boolean }>(`/api/v1/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  updateSettings: (patch: Partial<Pick<WorkspaceSettings, 'agentWritesEnabled' | 'todayCapacityLimit' | 'focusMode' | 'staleDaysThreshold'>>) =>
    apiFetch<{ ok: boolean; settings: WorkspaceSettings }>('/api/v1/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  exportBackup: () =>
    apiFetch<{ ok: boolean; archiveKey: string | null; sha256: string; counts: Record<string, number>; createdAt: string; archiveBackend: string }>(
      '/api/v1/backups/export',
      { method: 'POST' }
    ),

  listBackups: () =>
    apiFetch<{ ok: boolean; backend: string; objects: Array<{ key: string; size: number; uploadedAt?: string }> }>('/api/v1/backups'),

  // ==================== ATTACHMENTS (R2) ====================

  listAttachments: (opts?: { itemId?: string; captureId?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.itemId) qs.set('itemId', opts.itemId);
    if (opts?.captureId) qs.set('captureId', opts.captureId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ ok: boolean; attachments: import('./types').AttachmentRecord[] }>(`/api/v1/attachments${suffix}`);
  },

  uploadAttachment: async (input: {
    file: Blob;
    filename: string;
    itemId?: string;
    captureId?: string;
    visibility?: 'standard' | 'private';
    durationMs?: number;
    transcript?: string;
  }): Promise<{ ok: boolean; attachment: import('./types').AttachmentRecord }> => {
    const form = new FormData();
    form.append('file', input.file, input.filename);
    form.append('filename', input.filename);
    if (input.itemId) form.append('itemId', input.itemId);
    if (input.captureId) form.append('captureId', input.captureId);
    if (input.visibility) form.append('visibility', input.visibility);
    if (input.durationMs !== undefined) form.append('durationMs', String(Math.round(input.durationMs)));
    if (input.transcript) form.append('transcript', input.transcript);
    const res = await fetch('/api/v1/attachments', {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const errObj = (data as { error?: { type?: string; message?: string } })?.error;
      throw new ApiError(res.status, errObj?.type ?? 'http_error', errObj?.message ?? `上传失败 (${res.status})`);
    }
    return data as { ok: boolean; attachment: import('./types').AttachmentRecord };
  },

  attachmentBlobUrl: (id: string) => `/api/v1/attachments/${encodeURIComponent(id)}/blob`,

  deleteAttachment: (id: string) =>
    apiFetch<{ ok: boolean; deleted: boolean }>(`/api/v1/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ==================== EXTENSIONS & SPEECH ====================

  getExtensions: () =>
    apiFetch<{
      ok: boolean;
      config: import('./types').ExtensionsConfigView;
      drivers: import('./types').ProviderDriverMeta[];
      serverSecrets: { fishAudioKeyCount: number; hasFishServerKey: boolean };
    }>('/api/v1/extensions'),

  updateExtensions: (patch: Record<string, unknown>) =>
    apiFetch<{ ok: boolean; config: import('./types').ExtensionsConfigView }>('/api/v1/extensions', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  searchSpeechVoices: (opts: { q?: string; id?: string; self?: boolean; driver?: string }) => {
    const qs = new URLSearchParams();
    if (opts.q) qs.set('q', opts.q);
    if (opts.id) qs.set('id', opts.id);
    if (opts.self) qs.set('self', '1');
    if (opts.driver) qs.set('driver', opts.driver);
    return apiFetch<{ ok: boolean; supported: boolean; voices: import('./types').ProviderVoiceEntry[] }>(
      `/api/v1/speech/voices?${qs.toString()}`
    );
  },

  synthesizeSpeech: async (body: {
    mode?: import('./types').BriefingMode;
    text?: string;
    voicePresetId?: string;
    voiceId?: string;
    model?: string;
    speed?: number;
  }): Promise<
    | { kind: 'audio'; blob: Blob; driver: string; model: string; text: string }
    | { kind: 'browser'; text: string; reason?: string }
  > => {
    const res = await fetch('/api/v1/speech/tts', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      let msg = `语音合成失败 (${res.status})`;
      let type = 'provider_error';
      try {
        const j = (await res.json()) as { error?: { type?: string; message?: string } };
        if (j.error?.message) msg = j.error.message;
        if (j.error?.type) type = j.error.type;
      } catch {}
      throw new ApiError(res.status, type, msg);
    }
    if (ct.includes('application/json')) {
      const data = (await res.json()) as { text?: string; reason?: string };
      return { kind: 'browser', text: data.text ?? body.text ?? '', reason: data.reason };
    }
    const blob = await res.blob();
    const rawText = res.headers.get('x-folio-speech-text') || '';
    let decodedText = body.text ?? '';
    if (rawText) {
      try {
        decodedText = decodeURIComponent(rawText);
      } catch {
        decodedText = rawText;
      }
    }
    return {
      kind: 'audio',
      blob,
      driver: res.headers.get('x-folio-speech-driver') || 'fish-audio',
      model: res.headers.get('x-folio-speech-model') || '',
      text: decodedText,
    };
  },
};
