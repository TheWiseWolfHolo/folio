import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Inbox,
  Lock,
  Moon,
  Plus,
  Repeat,
  Search,
  Shield,
  Sun,
  SunMedium,
  X,
} from 'lucide-react';
import { api, ApiError, enqueueOfflineCapture, flushOfflineOutbox, readOfflineOutbox } from './lib/api';
import {
  displayListName,
  formatRecurrenceRule,
  formatRemindBadge,
  formatUserError,
  HORIZON_LABELS,
  isLocalToday,
} from './lib/format';
import { playCompleteChime } from './lib/sound';
import { handleOpticalSheenLeave, handleOpticalSheenMove } from './hooks/useOpticalSheen';
import {
  fireDesktopNotification,
  readNotificationsEnabled,
  useReminderNotifications,
  writeNotificationsEnabled,
} from './hooks/useNotifications';
import type {
  FocusMode,
  FolioItem,
  Horizon,
  ListBucket,
  PushStatusResponse,
  ReceiptToast,
  ReminderDeliverySummary,
  ViewTab,
  WorkspaceSnapshot,
} from './lib/types';
import { DropComposer, type CaptureSubmitPayload } from './components/DropComposer';
import { SideFolio } from './components/SideFolio';
import { CommandPalette } from './components/CommandPalette';
import { AgentView } from './components/AgentView';
import { VaultView } from './components/VaultView';
import { SecurityView } from './components/SecurityView';
import { InkCheck } from './components/InkCheck';
import { OrbitalClock, MeridianHairline } from './components/OrbitalClock';
import { ChronographDial } from './components/ChronographDial';
import { FolioBrandRoute, FolioGlyph } from './components/FolioMark';
import { GlassOptics, LiquidSurface, ScrollVeil } from './components/LiquidSurface';
import { LiquidLensBar, type LiquidLensItem } from './components/LiquidLensBar';
import { ListGlyph } from './components/ListGlyph';

const CLOSED_STATUSES = new Set(['done', 'wont_do', 'archived']);

const FOCUS_MODES: ReadonlyArray<{ id: FocusMode; label: string }> = [
  { id: 'standard', label: '标准' },
  { id: 'floor', label: '精简' },
  { id: 'rescue', label: '专注' },
];

function formatDeadline(date: string): string {
  return `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8, 10))} 日`;
}

function formatMastheadDate(iso: string) {
  const d = new Date(iso);
  const dayNum = String(d.getDate());
  const monthLabel = `${d.getMonth() + 1}月`;
  const weekday = d.toLocaleDateString('zh-CN', { weekday: 'short' });
  const dateLabel = d.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
  return { dayNum, monthLabel, weekday, dateLabel };
}

export function App() {
  const [authState, setAuthState] = useState<'loading' | 'locked' | 'offline_boot' | 'ready'>('loading');
  const [passphraseRequired, setPassphraseRequired] = useState(true);
  const [cfAccessConfigured, setCfAccessConfigured] = useState(false);
  const [realtimeMode, setRealtimeMode] = useState<'sse' | 'ws' | 'poll'>('sse');
  const [passphraseInput, setPassphraseInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [tab, setTab] = useState<ViewTab>('focus');
  const [activeListSlug, setActiveListSlug] = useState<string | null>(null);
  const [focusMode, setFocusMode] = useState<FocusMode>('standard');
  const [rescueOffset, setRescueOffset] = useState(0);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [highlightCaptureId, setHighlightCaptureId] = useState<string | null>(null);
  const [completingIds, setCompletingIds] = useState<Record<string, boolean>>({});
  const [eveningExpanded, setEveningExpanded] = useState(true);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [staleExpanded, setStaleExpanded] = useState(false);
  const [carryoverExpanded, setCarryoverExpanded] = useState(false);
  const [carryoverBusy, setCarryoverBusy] = useState(false);
  const [quickFilter15m, setQuickFilter15m] = useState(false);
  const [reminderDeliveryMap, setReminderDeliveryMap] = useState<Map<string, ReminderDeliverySummary>>(() => new Map());
  const [pushStatus, setPushStatus] = useState<PushStatusResponse | null>(null);
  const [todayGrouped, setTodayGrouped] = useState(() => {
    try {
      return localStorage.getItem('folio-today-grouped') === '1';
    } catch {
      return false;
    }
  });
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => readNotificationsEnabled());
  const [cmdOpen, setCmdOpen] = useState(false);
  const [composerSheetOpen, setComposerSheetOpen] = useState(false);
  const [composerDefaultTarget, setComposerDefaultTarget] = useState<'inbox' | 'today' | 'evening'>('inbox');
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  );
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 959px)').matches : false
  );
  const [clockTickMs, setClockTickMs] = useState(() => Date.now());
  const [transportState, setTransportState] = useState<'live' | 'offline'>('live');
  const [outboxCount, setOutboxCount] = useState(() => readOfflineOutbox().length);
  const [receipts, setReceipts] = useState<ReceiptToast[]>([]);

  const captureInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sheetCaptureInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sideFolioFlushRef = useRef<(() => Promise<boolean>) | null>(null);
  const latestRevRef = useRef(0);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const chordPrefixRef = useRef<{ key: string; at: number } | null>(null);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 959px)');
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const id = setInterval(() => setClockTickMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const dismissReceipt = useCallback((id: string) => {
    const t = toastTimersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      toastTimersRef.current.delete(id);
    }
    setReceipts((prev) => prev.filter((r) => r.id !== id));
  }, []);

  const pushReceipt = useCallback(
    (
      label: string,
      sub?: string,
      actionLabel?: string,
      onAction?: () => void,
      tone: 'sage' | 'signal' | 'danger' = 'sage'
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setReceipts((prev) => [{ id, label, sub, tone, actionLabel, onAction }, ...prev].slice(0, 3));
      const t = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setReceipts((prev) => prev.filter((r) => r.id !== id));
      }, 4800);
      toastTimersRef.current.set(id, t);
    },
    []
  );

  useEffect(() => {
    return () => {
      for (const t of toastTimersRef.current.values()) clearTimeout(t);
      toastTimersRef.current.clear();
    };
  }, []);

  const refreshSnapshot = useCallback(async (): Promise<'ok' | 'locked' | 'offline'> => {
    try {
      const data = await api.getSnapshot();
      latestRevRef.current = data.rev;
      setSnapshot(data);
      setFocusMode(data.settings.focusMode);
      setTransportState('live');
      return 'ok';
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthState('locked');
        return 'locked';
      }
      setTransportState('offline');
      return 'offline';
    }
  }, []);

  const handleApiError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          setAuthState('locked');
          pushReceipt('登录已失效，请重新验证', undefined, undefined, undefined, 'signal');
          return;
        }
        if (err.status === 412) {
          pushReceipt('内容已被更新，已为你刷新', '请基于最新内容重试', undefined, undefined, 'signal');
          void refreshSnapshot();
          return;
        }
        if (err.status === 423 || err.status === 403) {
          pushReceipt('操作未获允许', formatUserError(err), undefined, undefined, 'danger');
          void refreshSnapshot();
          return;
        }
        pushReceipt('操作未完成', formatUserError(err), undefined, undefined, 'danger');
        return;
      }
      setTransportState('offline');
      pushReceipt('网络连接已断开', '恢复后自动重连', undefined, undefined, 'signal');
    },
    [pushReceipt, refreshSnapshot]
  );

  const bootWorkspace = useCallback(async () => {
    setAuthState('loading');
    try {
      const status = await api.getAuthStatus();
      setRealtimeMode(status.realtimeMode ?? 'sse');
      setPassphraseRequired(status.passphraseRequired);
      setCfAccessConfigured(status.cfAccessConfigured);
      if (!status.authenticated) {
        setAuthState('locked');
        return;
      }
      const { flushed, dropped } = await flushOfflineOutbox();
      setOutboxCount(readOfflineOutbox().length);
      if (flushed > 0) pushReceipt(`已补传 ${flushed} 条离线记录`);
      if (dropped > 0) pushReceipt(`已清理 ${dropped} 条无效离线记录`, undefined, undefined, undefined, 'signal');
      const snapState = await refreshSnapshot();
      if (snapState === 'ok') {
        setAuthState('ready');
      } else if (snapState === 'locked') {
        setAuthState('locked');
      } else {
        setAuthState('offline_boot');
      }
    } catch {
      setTransportState('offline');
      setAuthState('offline_boot');
    }
  }, [pushReceipt, refreshSnapshot]);

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    void bootWorkspace();
  }, [bootWorkspace]);

  // Adaptive live sync: Hibernating WS on CF Workers, SSE on Node, Poll fallback
  useEffect(() => {
    if (authState !== 'ready') return;

    let es: EventSource | null = null;
    let ws: WebSocket | null = null;
    let wsPing: ReturnType<typeof setInterval> | null = null;
    let wsReconnect: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let backoffMs = 1000;

    const handleSyncSignal = (payload: { rev?: number; actor?: string; summary?: string }) => {
      if (typeof payload.rev === 'number' && payload.rev <= latestRevRef.current) return;
      void refreshSnapshot();
      if (payload.actor && payload.actor !== 'Owner') {
        pushReceipt(`${payload.actor} 已同步`, '列表已更新');
      }
    };

    const connectWs = () => {
      if (closed || document.visibilityState !== 'visible') return;
      if (wsReconnect) {
        clearTimeout(wsReconnect);
        wsReconnect = null;
      }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/v1/ws`);
      ws = socket;
      socket.onopen = () => {
        if (ws !== socket) return;
        backoffMs = 1000;
        setTransportState('live');
        if (wsPing) {
          clearInterval(wsPing);
          wsPing = null;
        }
        wsPing = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send('ping');
        }, 25_000);
      };
      socket.onmessage = (ev) => {
        if (ev.data === 'pong') return;
        try {
          handleSyncSignal(JSON.parse(String(ev.data)) as { rev?: number; actor?: string; summary?: string });
        } catch {
          void refreshSnapshot();
        }
      };
      socket.onclose = () => {
        if (ws !== socket) return;
        if (wsPing) {
          clearInterval(wsPing);
          wsPing = null;
        }
        if (closed) return;
        setTransportState('offline');
        const delay = Math.min(30_000, backoffMs + Math.floor(Math.random() * 500));
        backoffMs = Math.min(30_000, backoffMs * 2);
        if (wsReconnect) clearTimeout(wsReconnect);
        wsReconnect = setTimeout(connectWs, delay);
      };
      socket.onerror = () => {
        socket.close();
      };
    };

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    if (realtimeMode === 'ws') {
      connectWs();
    } else if (realtimeMode === 'sse') {
      try {
        es = new EventSource('/api/v1/events');
        es.addEventListener('sync', (ev) => {
          try {
            handleSyncSignal(JSON.parse((ev as MessageEvent).data) as { rev?: number; actor?: string; summary?: string });
          } catch {
            void refreshSnapshot();
          }
        });
        es.onerror = () => setTransportState('offline');
        es.onopen = () => setTransportState('live');
      } catch {
        setTransportState('offline');
      }
    } else {
      pollTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void refreshSnapshot();
      }, 20_000);
    }

    const onWake = async () => {
      if (document.visibilityState === 'visible') {
        const { flushed, dropped } = await flushOfflineOutbox();
        setOutboxCount(readOfflineOutbox().length);
        if (flushed > 0) pushReceipt(`已补传 ${flushed} 条离线记录`);
        if (dropped > 0) pushReceipt(`已清理 ${dropped} 条无效离线记录`, undefined, undefined, undefined, 'signal');
        await refreshSnapshot();
        if (realtimeMode === 'ws' && (!ws || ws.readyState === WebSocket.CLOSED)) {
          connectWs();
        }
      }
    };
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      closed = true;
      if (wsPing) clearInterval(wsPing);
      if (wsReconnect) clearTimeout(wsReconnect);
      if (pollTimer) clearInterval(pollTimer);
      es?.close();
      ws?.close();
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [authState, realtimeMode, pushReceipt, refreshSnapshot]);

  // Input-Modality Detection (`data-kbd` disables list transition lag during rapid keyboard traversal)
  useEffect(() => {
    let lastX = 0;
    let lastY = 0;
    const onKey = () => document.documentElement.setAttribute('data-kbd', 'true');
    const onMove = (e: PointerEvent) => {
      if (Math.abs(e.clientX - lastX) > 2 || Math.abs(e.clientY - lastY) > 2) {
        lastX = e.clientX;
        lastY = e.clientY;
        document.documentElement.removeAttribute('data-kbd');
      }
    };
    window.addEventListener('keydown', onKey, { passive: true });
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointermove', onMove);
    };
  }, []);

  const applyTheme = useCallback((next: 'light' | 'dark') => {
    setTheme(next);
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('folio-theme', next);
    } catch {}
  }, []);

  const toggleTheme = useCallback(() => {
    applyTheme(theme === 'dark' ? 'light' : 'dark');
  }, [applyTheme, theme]);

  const changeFocusMode = useCallback((nextMode: FocusMode) => {
    const apply = () => {
      setFocusMode(nextMode);
      setRescueOffset(0);
    };
    const doc = document as Document & { startViewTransition?: (cb: () => void) => void };
    if (doc.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      doc.startViewTransition(apply);
    } else {
      apply();
    }
    api.updateSettings({ focusMode: nextMode }).catch(() => {});
  }, []);

  const openQuickCapture = useCallback(
    (target: 'inbox' | 'today' | 'evening' = 'inbox', forceModal = false) => {
      setComposerDefaultTarget(target);
      if (forceModal || window.innerWidth <= 959 || tab !== 'focus' || focusMode === 'rescue') {
        setComposerSheetOpen(true);
      } else {
        setTimeout(() => captureInputRef.current?.focus(), 20);
      }
    },
    [tab, focusMode]
  );

  const handleSelectTab = useCallback(
    (nextId: string) => {
      const nextTab = nextId as ViewTab;
      if (nextTab === 'focus' && tab === 'focus' && focusMode === 'rescue') {
        changeFocusMode('standard');
        return;
      }
      setTab(nextTab);
      if (nextTab !== 'vault') setActiveListSlug(null);
    },
    [tab, focusMode, changeFocusMode]
  );

  const allItems = snapshot?.allItems ?? [];
  const allCaptures = snapshot?.allCaptures ?? [];
  const allAttachments = snapshot?.attachments ?? [];
  const listsMap = useMemo(
    () => new Map<string, ListBucket>((snapshot?.lists ?? []).map((l) => [l.slug, l])),
    [snapshot?.lists]
  );

  const refreshReminderMeta = useCallback(async () => {
    try {
      const [up, ps] = await Promise.all([api.getUpcomingReminders(64), api.getPushStatus()]);
      const map = new Map<string, ReminderDeliverySummary>();
      for (const r of up.items) {
        map.set(r.id, r.deliverySummary);
      }
      setReminderDeliveryMap(map);
      setPushStatus(ps);
    } catch {
      // non-fatal metadata refresh
    }
  }, []);

  useEffect(() => {
    if (authState !== 'ready') return;
    void refreshReminderMeta();
  }, [authState, snapshot?.rev, refreshReminderMeta]);

  const notifyReminderToast = useCallback(
    (label: string, sub?: string) => pushReceipt(label, sub, undefined, undefined, 'signal'),
    [pushReceipt]
  );
  useReminderNotifications({
    items: allItems,
    enabled: notificationsEnabled,
    onToast: notifyReminderToast,
  });

  const selectedItem = useMemo(
    () => allItems.find((i) => i.id === selectedItemId) ?? null,
    [allItems, selectedItemId]
  );
  const selectedSourceCapture = useMemo(
    () =>
      selectedItem?.sourceCaptureId
        ? allCaptures.find((c) => c.id === selectedItem.sourceCaptureId) ?? null
        : null,
    [selectedItem, allCaptures]
  );

  const activeTodayPool = useMemo(
    () =>
      allItems
        .filter((i) => !CLOSED_STATUSES.has(i.status) && (i.horizon === 'now' || i.horizon === 'today'))
        .sort((a, b) => {
          if (a.horizon === 'now' && b.horizon !== 'now') return -1;
          if (b.horizon === 'now' && a.horizon !== 'now') return 1;
          return 0;
        }),
    [allItems]
  );

  const activeFocusItems = useMemo(() => {
    if (focusMode === 'floor') {
      const sorted = [...activeTodayPool].sort((a, b) => {
        if (a.horizon === 'now' && b.horizon !== 'now') return -1;
        if (b.horizon === 'now' && a.horizon !== 'now') return 1;
        if (a.energyLevel === 'low' && b.energyLevel !== 'low') return -1;
        return 0;
      });
      return sorted.slice(0, 3);
    }
    if (focusMode === 'rescue') {
      if (activeTodayPool.length === 0) return [];
      const pick = activeTodayPool[rescueOffset % activeTodayPool.length]!;
      return [pick];
    }
    if (quickFilter15m) {
      return activeTodayPool.filter(
        (i) => (i.effortMin !== null && i.effortMin <= 15) || i.energyLevel === 'low'
      );
    }
    return activeTodayPool;
  }, [activeTodayPool, focusMode, rescueOffset, quickFilter15m]);

  const eveningItems = useMemo(
    () => allItems.filter((i) => !CLOSED_STATUSES.has(i.status) && i.horizon === 'evening'),
    [allItems]
  );

  const doneTodayItems = useMemo(
    () => allItems.filter((i) => i.status === 'done' && isLocalToday(i.completedAt)),
    [allItems]
  );

  const vaultCount = useMemo(
    () =>
      allItems.filter(
        (i) =>
          !CLOSED_STATUSES.has(i.status) &&
          (i.horizon === 'vault' || i.horizon === 'someday' || i.horizon === 'soon' || i.visibility === 'private')
      ).length,
    [allItems]
  );

  const queuedEffortMin = useMemo(
    () => activeTodayPool.reduce((sum, it) => sum + (it.effortMin ?? 0), 0),
    [activeTodayPool]
  );

  const mastheadFinishClock = useMemo(() => {
    if (queuedEffortMin <= 0) return null;
    const d = new Date(clockTickMs + queuedEffortMin * 60_000);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }, [clockTickMs, queuedEffortMin]);

  const handleUpdateItem = useCallback(
    async (itemId: string, patch: Record<string, unknown>, etag: string): Promise<FolioItem | null> => {
      try {
        const res = await api.updateItem(itemId, patch, etag);
        await refreshSnapshot();
        if (patch.status === 'done' && res.nextOccurrenceItemId) {
          pushReceipt('已完成 · 已自动生成下一期');
        } else if (patch.status === 'wont_do') {
          pushReceipt('已标记为不做', undefined, '撤销', () => {
            void api.updateItem(itemId, { status: 'open' }).then(refreshSnapshot).catch(handleApiError);
          });
        }
        return res.item ?? null;
      } catch (err) {
        handleApiError(err);
        return null;
      }
    },
    [handleApiError, pushReceipt, refreshSnapshot]
  );

  const handleSnoozeReminder = useCallback(
    async (
      itemId: string,
      body: { preset: '1h' | 'tonight' | 'tomorrow_9am' } | { remindAt: string }
    ): Promise<FolioItem | null> => {
      try {
        const res = await api.snoozeReminder(itemId, body);
        await Promise.all([refreshSnapshot(), refreshReminderMeta()]);
        const label = formatRemindBadge(res.item.remindAt);
        pushReceipt(label ? `提醒已设为 ${label}` : '提醒时间已更新');
        return res.item;
      } catch (err) {
        handleApiError(err);
        return null;
      }
    },
    [handleApiError, pushReceipt, refreshReminderMeta, refreshSnapshot]
  );

  const handleResolveCarryover = useCallback(
    async (action: 'keep_today' | 'defer_soon' | 'defer_someday', itemIds?: string[]) => {
      setCarryoverBusy(true);
      try {
        const res = await api.resolveCarryover(action, itemIds);
        await refreshSnapshot();
        if (res.count > 0) {
          pushReceipt(
            action === 'keep_today'
              ? `已确认 ${res.count} 项留在今日`
              : action === 'defer_soon'
                ? `已将 ${res.count} 项移至近期`
                : `已将 ${res.count} 项移至以后`
          );
        }
      } catch (err) {
        handleApiError(err);
      } finally {
        setCarryoverBusy(false);
      }
    },
    [handleApiError, pushReceipt, refreshSnapshot]
  );

  const selectionSeqRef = useRef(0);

  const selectItemSafely = useCallback(
    async (nextId: string | null) => {
      const seq = ++selectionSeqRef.current;
      if (nextId === selectedItemId) return;
      if (selectedItemId && sideFolioFlushRef.current) {
        const ok = await sideFolioFlushRef.current();
        if (!ok || selectionSeqRef.current !== seq) return;
      }
      if (selectionSeqRef.current !== seq) return;
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement.closest('.side-folio')
      ) {
        document.activeElement.blur();
      }
      setSelectedItemId(nextId);
    },
    [selectedItemId]
  );

  // Beside the desktop inspector the list stays readable, so a click on another row switches to it.
  // The mobile sheet covers the list with a scrim, where any outside tap closes.
  const switchItemAt = useCallback(
    (x: number, y: number): boolean => {
      if (window.innerWidth <= 959) return false;
      const row = document
        .elementsFromPoint(x, y)
        .map((el) => el.closest<HTMLElement>('[data-item-id]'))
        .find(Boolean);
      const nextId = row?.dataset.itemId;
      if (!nextId || nextId === selectedItemId) return false;
      void selectItemSafely(nextId);
      return true;
    },
    [selectedItemId, selectItemSafely]
  );

  // Global Keyboard Shortcuts
  useEffect(() => {
    if (authState !== 'ready') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const editable =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable;

      if (e.key === 'Escape') {
        if (cmdOpen) {
          setCmdOpen(false);
          return;
        }
        if (composerSheetOpen) {
          setComposerSheetOpen(false);
          return;
        }
        if (!editable && selectedItemId) {
          void selectItemSafely(null);
          return;
        }
      }

      if (editable || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();

      if (chordPrefixRef.current && Date.now() - chordPrefixRef.current.at < 900 && chordPrefixRef.current.key === 'g') {
        chordPrefixRef.current = null;
        if (k === 'f') { setTab('focus'); setActiveListSlug(null); return; }
        if (k === 'i') { setTab('inbox'); return; }
        if (k === 'v') { setTab('vault'); return; }
        if (k === 'a') { setTab('agent'); return; }
        if (k === 's') { setTab('security'); return; }
      }
      if (k === 'g') {
        chordPrefixRef.current = { key: 'g', at: Date.now() };
        return;
      }

      if (k === 'c') {
        e.preventDefault();
        openQuickCapture(tab === 'focus' ? 'today' : 'inbox');
      } else if (k === '1') {
        setTab('focus');
        changeFocusMode('standard');
      } else if (k === '2') {
        setTab('focus');
        changeFocusMode('floor');
      } else if (k === '3') {
        setTab('focus');
        changeFocusMode('rescue');
      } else if (k === 't') {
        toggleTheme();
      } else if (k === 'n' && selectedItem) {
        e.preventDefault();
        const nextH: Horizon = selectedItem.horizon === 'now' ? 'today' : 'now';
        void handleUpdateItem(selectedItem.id, { horizon: nextH }, selectedItem.etag);
      } else if ((k === 'j' || e.key === 'ArrowDown') && tab === 'focus' && activeFocusItems.length > 0) {
        e.preventDefault();
        const cur = activeFocusItems.findIndex((i) => i.id === selectedItemId);
        const next = activeFocusItems[Math.min(activeFocusItems.length - 1, cur + 1)] ?? activeFocusItems[0]!;
        void selectItemSafely(next.id);
        document.getElementById(`ledger-row-${next.id}`)?.scrollIntoView({ block: 'nearest' });
      } else if ((k === 'k' || e.key === 'ArrowUp') && tab === 'focus' && activeFocusItems.length > 0) {
        e.preventDefault();
        const cur = activeFocusItems.findIndex((i) => i.id === selectedItemId);
        const prev = activeFocusItems[Math.max(0, cur - 1)] ?? activeFocusItems[0]!;
        void selectItemSafely(prev.id);
        document.getElementById(`ledger-row-${prev.id}`)?.scrollIntoView({ block: 'nearest' });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    authState,
    cmdOpen,
    composerSheetOpen,
    selectedItemId,
    selectedItem,
    tab,
    activeFocusItems,
    changeFocusMode,
    toggleTheme,
    handleUpdateItem,
    openQuickCapture,
    selectItemSafely,
  ]);

  async function handleCapture(payload: CaptureSubmitPayload): Promise<boolean> {
    const idempotencyKey = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let capRes;
    try {
      capRes = await api.appendCapture({
        rawText: payload.rawText,
        kind: payload.kind,
        sourceChannel: payload.kind === 'voice' ? 'web_voice' : 'web_drop',
        visibility: payload.visibility,
        idempotencyKey,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) {
        handleApiError(err);
        return false;
      }
      const saved = enqueueOfflineCapture({
        idempotencyKey,
        rawText: payload.rawText,
        kind: payload.kind,
        sourceChannel: 'pwa_offline',
        visibility: payload.visibility,
        capturedAt: new Date().toISOString(),
      });
      setOutboxCount(readOfflineOutbox().length);
      if (saved) {
        pushReceipt('已离线暂存', '联网后自动补传', undefined, undefined, 'signal');
        setComposerSheetOpen(false);
        return true;
      }
      pushReceipt('暂存失败，请保留内容重试', undefined, undefined, undefined, 'danger');
      return false;
    }

    const receiptNo = String(capRes.capture.receiptNo).padStart(3, '0');
    const titleSource = payload.cleanText || payload.rawText;
    let createdItemId: string | undefined;

    if (payload.directTaskHorizon) {
      try {
        const triaged = await api.triageCapture(capRes.capture.id, {
          markState: 'triaged',
          items: [
            {
              kind: 'task',
              title: titleSource.split('\n')[0]!.slice(0, 140),
              bodyMd: payload.rawText.includes('\n') ? payload.rawText : '',
              horizon: payload.directTaskHorizon,
              listSlug: payload.visibility === 'private' ? 'private' : 'inbox',
              visibility: payload.visibility,
              effortMin: payload.effortMin ?? null,
              ...(payload.remindAt ? { remindAt: payload.remindAt } : {}),
              tags: payload.tags ?? [],
              sourceQuote: payload.rawText.slice(0, 240),
            },
          ],
        });
        createdItemId = triaged.createdItems[0]?.id;
        const receiptLabel =
          payload.directTaskHorizon === 'now'
            ? `已设为现在做 #${receiptNo}`
            : `已加入${HORIZON_LABELS[payload.directTaskHorizon]} #${receiptNo}`;
        pushReceipt(receiptLabel, undefined, '撤销', () => {
          void api.rollbackRun(triaged.runId).then(refreshSnapshot).catch(handleApiError);
        });
      } catch {
        pushReceipt(
          `已存入收件箱 #${receiptNo}`,
          '转为待办失败，可在收件箱重试',
          '查看',
          () => {
            setHighlightCaptureId(capRes.capture.id);
            setTab('inbox');
          },
          'signal'
        );
      }
    } else {
      pushReceipt(
        `已存入收件箱 #${receiptNo}`,
        payload.visibility === 'private' ? '已加密，对 Agent 不可见' : undefined,
        '查看',
        () => {
          setHighlightCaptureId(capRes.capture.id);
          setTab('inbox');
        }
      );
    }

    if (payload.pendingAttachments && payload.pendingAttachments.length > 0) {
      for (const att of payload.pendingAttachments) {
        try {
          await api.uploadAttachment({
            file: att.blob,
            filename: att.filename,
            captureId: capRes.capture.id,
            itemId: createdItemId,
            visibility: payload.visibility,
            durationMs: att.durationMs,
            transcript: att.kind === 'audio' ? payload.rawText : undefined,
          });
        } catch (err) {
          handleApiError(err);
        }
      }
    }

    setComposerSheetOpen(false);
    await refreshSnapshot();
    return true;
  }

  async function handleCalmComplete(item: FolioItem) {
    if (completingIds[item.id]) return;
    const nextStatus = item.status === 'done' ? 'open' : 'done';
    setCompletingIds((prev) => ({ ...prev, [item.id]: true }));
    if (nextStatus === 'done') playCompleteChime();

    setTimeout(async () => {
      try {
        const res = await api.updateItem(item.id, { status: nextStatus }, item.etag);
        await refreshSnapshot();
        if (nextStatus === 'done') {
          pushReceipt(
            `已完成 · ${item.title.slice(0, 22)}`,
            res.nextOccurrenceItemId ? '周期事项已自动生成下一期' : undefined,
            '撤销',
            () => {
              void api.updateItem(item.id, { status: 'open' }).then(refreshSnapshot).catch(handleApiError);
            }
          );
        }
      } catch (err) {
        handleApiError(err);
      } finally {
        setCompletingIds((prev) => {
          const copy = { ...prev };
          delete copy[item.id];
          return copy;
        });
      }
    }, 280);
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    try {
      await api.login(passphraseInput);
      setPassphraseInput('');
      const { flushed, dropped } = await flushOfflineOutbox();
      setOutboxCount(readOfflineOutbox().length);
      if (flushed > 0) pushReceipt(`已补传 ${flushed} 条离线记录`);
      if (dropped > 0) pushReceipt(`已清理 ${dropped} 条无效离线记录`, undefined, undefined, undefined, 'signal');
      const snapState = await refreshSnapshot();
      if (snapState === 'ok') {
        setAuthState('ready');
      } else if (snapState === 'locked') {
        setAuthState('locked');
      } else {
        setAuthState('offline_boot');
      }
    } catch (err) {
      setAuthError(formatUserError(err));
    }
  }

  const rawCount = snapshot?.resurface.unprocessedCapturesCount ?? 0;
  const proposalCount = snapshot?.resurface.pendingProposalsCount ?? 0;

  const desktopNavItems = useMemo<LiquidLensItem[]>(
    () => [
      {
        id: 'focus',
        label: '今日',
        icon: <SunMedium size={14} strokeWidth={1.85} />,
        badge: activeTodayPool.length > 0 ? activeTodayPool.length : undefined,
        badgeTone: 'default',
      },
      {
        id: 'inbox',
        label: '收件箱',
        icon: <Inbox size={14} strokeWidth={1.85} />,
        badge: rawCount > 0 ? rawCount : undefined,
        badgeTone: 'default',
      },
      {
        id: 'vault',
        label: '资料库',
        icon: <Archive size={14} strokeWidth={1.85} />,
        badge: vaultCount > 0 ? vaultCount : undefined,
        badgeTone: 'default',
      },
      {
        id: 'agent',
        label: 'Agent',
        icon: <Cpu size={14} strokeWidth={1.85} />,
        badge: proposalCount > 0 ? proposalCount : undefined,
        badgeTone: proposalCount > 0 ? 'signal' : 'default',
      },
      {
        id: 'security',
        label: '安全',
        icon: <Shield size={14} strokeWidth={1.85} />,
      },
    ],
    [activeTodayPool.length, rawCount, vaultCount, proposalCount]
  );

  const mobileDockItems = useMemo<LiquidLensItem[]>(
    () => [
      {
        id: 'focus',
        label: '今日',
        icon: <SunMedium size={17} strokeWidth={1.85} />,
      },
      {
        id: 'inbox',
        label: '收件箱',
        icon: <Inbox size={17} strokeWidth={1.85} />,
        badge: rawCount > 0 ? rawCount : undefined,
        badgeTone: 'default',
      },
      {
        id: 'vault',
        label: '资料库',
        icon: <Archive size={17} strokeWidth={1.85} />,
      },
      {
        id: 'agent',
        label: 'Agent',
        icon: <Cpu size={17} strokeWidth={1.85} />,
        badge: proposalCount > 0 ? proposalCount : undefined,
        badgeTone: proposalCount > 0 ? 'signal' : 'default',
      },
    ],
    [rawCount, proposalCount]
  );

  // Loading / Offline / Locked screens (pure calm mineral canvas with FolioGlyph)
  if (authState === 'loading') {
    return (
      <div className="auth-stage">
        <div className="desk-atmosphere" aria-hidden="true" />
        <div className="auth-panel">
          <div className="auth-glyph">
            <FolioGlyph size={44} />
          </div>
          <div className="auth-brand">Folio</div>
          <div className="auth-sub">正在加载…</div>
        </div>
      </div>
    );
  }

  if (authState === 'offline_boot') {
    return (
      <div className="auth-stage">
        <div className="desk-atmosphere" aria-hidden="true" />
        <div className="auth-panel">
          <div className="auth-glyph">
            <FolioGlyph size={44} />
          </div>
          <div className="auth-brand">Folio</div>
          <div className="auth-sub">暂时无法连接服务器，请检查网络或登录状态后重试</div>
          <button
            type="button"
            className="btn-ink"
            style={{ width: '100%', height: 40, marginTop: 22 }}
            onClick={() => void bootWorkspace()}
          >
            重新连接
          </button>
        </div>
      </div>
    );
  }

  if (authState === 'locked') {
    if (!passphraseRequired) {
      return (
        <div className="auth-stage">
          <div className="desk-atmosphere" aria-hidden="true" />
          <div className="auth-panel" data-auth-mode={cfAccessConfigured ? 'cf-access' : 'external'}>
            <div className="auth-glyph">
              <FolioGlyph size={44} />
            </div>
            <div className="auth-brand">Folio</div>
            <div className="auth-sub">登录验证已过期，请通过 Cloudflare Access 重新验证</div>
            <button
              type="button"
              className="btn-ink"
              style={{ width: '100%', height: 40, marginTop: 22 }}
              onClick={() => window.location.reload()}
            >
              重新验证
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="auth-stage">
        <div className="desk-atmosphere" aria-hidden="true" />
        <form className="auth-panel" onSubmit={(e) => void handleLogin(e)}>
          <div className="auth-glyph">
            <FolioGlyph size={44} />
          </div>
          <div className="auth-brand">Folio</div>
          <div className="auth-sub">请输入访问口令以继续</div>
          <label className="meta-field" style={{ marginTop: 22, textAlign: 'left' }}>
            <span className="meta-label">访问口令</span>
            <input
              type="password"
              className="meta-input"
              style={{ height: 40 }}
              value={passphraseInput}
              onChange={(e) => setPassphraseInput(e.target.value)}
              autoFocus
              required
            />
          </label>
          {authError && (
            <div className="auth-error" role="alert">
              {authError}
            </div>
          )}
          <button type="submit" className="btn-ink" style={{ width: '100%', height: 40, marginTop: 20 }}>
            进入工作台
          </button>
        </form>
      </div>
    );
  }

  const { dayNum, monthLabel, weekday } = formatMastheadDate(snapshot?.serverTime ?? new Date().toISOString());
  const capacityLimit = snapshot?.settings.todayCapacityLimit ?? 5;
  const agentPaused = snapshot ? !snapshot.settings.agentWritesEnabled : false;
  const isFreshWorkspace = allItems.length === 0 && allCaptures.length === 0;
  const rescueItem = activeFocusItems[0] ?? null;
  const syncState: 'live' | 'paused' | 'offline' =
    transportState === 'offline' ? 'offline' : agentPaused ? 'paused' : 'live';
  const syncTitle =
    transportState === 'offline'
      ? `离线${outboxCount > 0 ? `（待补传 ${outboxCount}）` : ''}`
      : agentPaused
        ? 'Agent 写入已暂停'
        : '实时同步中';

  const routeLabel =
    tab === 'focus'
      ? '今日'
      : tab === 'inbox'
        ? '收件箱'
        : tab === 'vault'
          ? activeListSlug
            ? displayListName(activeListSlug, listsMap)
            : '资料库'
          : tab === 'agent'
            ? 'Agent'
            : '安全';

  const mobileDockKey = tab === 'security' ? null : tab;
  const isRescue = tab === 'focus' && focusMode === 'rescue';

  const renderLedgerRow = (it: FolioItem, isEvening = false) => {
    const isCompleting = Boolean(completingIds[it.id]);
    const isChecked = isCompleting || it.status === 'done';
    const activeSteps = (it.steps ?? []).filter((s) => s.acceptanceState !== 'dismissed');
    const remindBadge = !isChecked ? formatRemindBadge(it.remindAt) : null;
    const recBadge = formatRecurrenceRule(it.recurrenceRule, true);
    const showSubmeta =
      it.listSlug !== 'inbox' ||
      Boolean(it.hardDeadlineAt) ||
      Boolean(remindBadge) ||
      Boolean(recBadge) ||
      activeSteps.length > 0;

    return (
      <div
        key={it.id}
        id={`ledger-row-${it.id}`}
        role="listitem"
        tabIndex={0}
        className="ledger-row"
        data-item-id={it.id}
        data-selected={selectedItemId === it.id ? 'true' : undefined}
        data-agent-unclaimed={it.authoredBy === 'agent' ? 'true' : undefined}
        data-completing={isCompleting ? 'true' : undefined}
        onClick={() => void selectItemSafely(it.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key.toLowerCase() === 'e') {
            e.preventDefault();
            void selectItemSafely(it.id);
          } else if (e.key === ' ') {
            e.preventDefault();
            void handleCalmComplete(it);
          }
        }}
      >
        <InkCheck
          checked={isChecked}
          horizon={it.horizon}
          label={`${isChecked ? '取消完成' : '勾选完成'} ${it.title}`}
          onToggle={(e) => {
            e.stopPropagation();
            void handleCalmComplete(it);
          }}
        />

        <div className="row-body">
          <div className="row-title-line">
            <span
              className="row-title"
              data-authored={it.authoredBy}
              data-done={isChecked ? 'true' : undefined}
              data-uncertain={it.confidence !== null && it.confidence < 0.85 ? 'true' : undefined}
            >
              <span className="row-title-text">{it.title}</span>
            </span>
            {it.visibility === 'private' && (
              <span className="private-icon" title="私密条目">
                <Lock size={11} strokeWidth={1.8} />
              </span>
            )}
            <div className="row-telemetry">
              <button
                type="button"
                className="row-action-btn"
                title={isEvening ? '移至今日' : it.horizon === 'now' ? '取消进行中' : '设为现在做 (N)'}
                onClick={(e) => {
                  e.stopPropagation();
                  const nextHorizon: Horizon = isEvening ? 'today' : it.horizon === 'now' ? 'today' : 'now';
                  void handleUpdateItem(it.id, { horizon: nextHorizon }, it.etag);
                }}
              >
                {isEvening ? '移至今日' : it.horizon === 'now' ? '取消进行中' : '现在做'}
              </button>
              {it.effortMin != null && <span className="telemetry-num">{it.effortMin} 分钟</span>}
              {it.dwellDays > 0 && <span className="telemetry-num">{it.dwellDays} 天</span>}
              {it.horizon === 'now' && <span className="now-pip" title="正在进行" />}
            </div>
          </div>

          {(it.firstStep || showSubmeta) && (
            <div className="row-sub-line">
              {it.firstStep && <span className="row-first-step">{it.firstStep}</span>}
              {showSubmeta && (
                <span className="row-submeta">
                  {activeSteps.length > 0 && (
                    <span>
                      {activeSteps.filter((s) => s.isDone).length}/{activeSteps.length} 步
                    </span>
                  )}
                  {remindBadge && (
                    <span className="row-remind-chip mono">
                      <Bell size={10.5} strokeWidth={1.85} />
                      <span>{remindBadge}</span>
                    </span>
                  )}
                  {recBadge && (
                    <span className="row-rec-chip">
                      <Repeat size={10.5} strokeWidth={1.85} />
                      <span>{recBadge}</span>
                    </span>
                  )}
                  {it.hardDeadlineAt && (
                    <span className="deadline-chip">截止 {formatDeadline(it.hardDeadlineAt)}</span>
                  )}
                  {it.listSlug !== 'inbox' && (
                    <span className="row-list-chip">
                      <ListGlyph list={listsMap.get(it.listSlug)} size={11.5} />
                      <span>{displayListName(it.listSlug, listsMap)}</span>
                    </span>
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="folio-stage">
      {/* 1. Window-light field: the thing every glass surface refracts */}
      <div className="desk-atmosphere" aria-hidden="true" />

      {/* 2. Scroll veils */}
      <ScrollVeil position="top" />
      <ScrollVeil position="bottom" />

      {/* 3. Floating Top Architectural Chrome */}
      <header className="top-chrome" data-focus-dim={isRescue ? 'true' : undefined}>
        <div className="top-chrome-left">
          <FolioBrandRoute
            routeLabel={routeLabel}
            syncState={syncState}
            syncTitle={syncTitle}
            onHome={() => {
              if (tab === 'focus' && focusMode === 'rescue') {
                changeFocusMode('standard');
              }
              setTab('focus');
              setActiveListSlug(null);
            }}
          />
        </div>

        <div className="top-chrome-center">
          <LiquidLensBar
            layout="horizontal"
            activeId={tab}
            onSelect={handleSelectTab}
            ariaLabel="主导航"
            items={desktopNavItems}
          />
          <button
            type="button"
            className="liquid-surface kbd-search-pill"
            data-variant="pill"
            onPointerMove={handleOpticalSheenMove}
            onPointerLeave={handleOpticalSheenLeave}
            onClick={() => setCmdOpen(true)}
            aria-label="搜索与命令"
            title="搜索与命令 (⌘K)"
          >
            <GlassOptics />
            <Search size={13.5} strokeWidth={1.8} />
            <span>⌘K</span>
          </button>
        </div>

        <div className="top-chrome-right">
          <OrbitalClock />

          {isMobile && (
            <button
              type="button"
              className="liquid-surface mobile-util-btn"
              onClick={() => setCmdOpen(true)}
              aria-label="搜索"
            >
              <GlassOptics />
              <Search size={15} strokeWidth={1.75} />
            </button>
          )}

          {isMobile && (
            <button
              type="button"
              className="liquid-surface mobile-util-btn"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
              title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
            >
              <GlassOptics />
              {theme === 'dark' ? <Sun size={15} strokeWidth={1.75} /> : <Moon size={15} strokeWidth={1.75} />}
            </button>
          )}

          <LiquidSurface variant="pill" className="theme-pill desktop-only" role="radiogroup" aria-label="外观主题">
            <span className="theme-thumb" data-side={theme} aria-hidden="true" />
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'light'}
              className="theme-btn"
              onClick={() => applyTheme('light')}
              aria-label="浅色主题"
              title="浅色"
            >
              <Sun size={13} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'dark'}
              className="theme-btn"
              onClick={() => applyTheme('dark')}
              aria-label="深色主题"
              title="深色"
            >
              <Moon size={13} strokeWidth={1.85} />
            </button>
          </LiquidSurface>

          {isMobile && (
            <button
              type="button"
              className="liquid-surface mobile-util-btn"
              data-active={tab === 'security' ? 'true' : undefined}
              onClick={() => setTab(tab === 'security' ? 'focus' : 'security')}
              aria-label="安全设置"
            >
              <GlassOptics />
              <Shield size={15} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>

      {/* 4. Centered Editorial Reading Canvas */}
      <main className="editorial-main" data-inspector-open={selectedItem ? 'true' : undefined}>
        <div className={tab === 'agent' || tab === 'security' ? 'editorial-measure-wide' : 'editorial-measure'}>
          {tab === 'focus' && (
            <>
              {focusMode !== 'rescue' ? (
                <>
                  {/* Editorial Masthead: Huge Instrument Serif Day + Carter Telemetry + PDA Bare Mode Switcher */}
                  <header className="masthead">
                    <div className="masthead-date-row">
                      <h1 className="masthead-day">{dayNum}</h1>
                      <div className="masthead-date-meta">
                        <div className="masthead-month-row">
                          <span className="masthead-month">{monthLabel}</span>
                          <span className="masthead-weekday">{weekday}</span>
                        </div>
                        <div className="telemetry-whisper">
                          {activeTodayPool.length > 0 ? `${activeTodayPool.length} 项待办` : '没有待办'}
                          {doneTodayItems.length > 0 && `，已完成 ${doneTodayItems.length} 项`}
                          {mastheadFinishClock && `，约 ${mastheadFinishClock} 做完`}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                      <div className="bare-mode-switcher" role="tablist" aria-label="今日视图模式">
                        {FOCUS_MODES.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            role="tab"
                            className="bare-mode-btn"
                            aria-selected={focusMode === m.id}
                            onClick={() => changeFocusMode(m.id)}
                          >
                            <span className="bare-mode-dot" aria-hidden="true" />
                            <span>{m.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </header>

                  {/* Continuous 24-Hour Meridian Hairline */}
                  <MeridianHairline
                    queuedEffortMin={queuedEffortMin}
                    todayCount={activeTodayPool.length}
                    capacityLimit={capacityLimit}
                  />

                  {/* Quiet Action Whisper Bar (only when actionable) */}
                  {(proposalCount > 0 || rawCount > 0) && (
                    <div className="whisper-bar" data-tone={proposalCount > 0 ? 'signal' : 'sage'}>
                      <div className="whisper-left">
                        <span className="whisper-dot" aria-hidden="true" />
                        <span className="whisper-text">
                          {proposalCount > 0
                            ? `Agent 提交了 ${proposalCount} 项待确认修改`
                            : `收件箱有 ${rawCount} 条待整理记录`}
                        </span>
                      </div>
                      <div className="whisper-actions">
                        {proposalCount > 0 && (
                          <button type="button" className="whisper-link" onClick={() => setTab('agent')}>
                            去确认
                          </button>
                        )}
                        {rawCount > 0 && (
                          <button type="button" className="whisper-link" onClick={() => setTab('inbox')}>
                            查看 ({rawCount})
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {focusMode === 'standard' && activeTodayPool.length > capacityLimit && (
                    <div className="whisper-bar">
                      <div className="whisper-left">
                        <span className="whisper-dot" aria-hidden="true" />
                        <span className="whisper-text">
                          今日已安排 {activeTodayPool.length} 项（上限 {capacityLimit}）
                        </span>
                      </div>
                      <div className="whisper-actions">
                        <button type="button" className="whisper-link" onClick={() => changeFocusMode('floor')}>
                          切到精简
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Sleek Desktop Inline Borderless Quick-Drop */}
                  {!isMobile && (
                    <DropComposer
                      mode="inline"
                      inputRef={captureInputRef}
                      encryptionEnabled={Boolean(snapshot?.settings.encryptionEnabled)}
                      defaultTarget={composerDefaultTarget}
                      onCapture={handleCapture}
                    />
                  )}

                  {/* Unified Guilt-Free Morning Carryover + Stale Hairline Review (Never stacks 3 banners) */}
                  {snapshot &&
                    (snapshot.resurface.morningCarryover.length > 0 || snapshot.resurface.staleNudges.length > 0) && (
                      <section className="ledger-section">
                        {snapshot.resurface.morningCarryover.length > 0 && (
                          <div className="carryover-block">
                            <div className="section-header carryover-head">
                              <button
                                type="button"
                                className="section-toggle-btn"
                                onClick={() => setCarryoverExpanded((v) => !v)}
                              >
                                {carryoverExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                <span>
                                  昨天留下 {snapshot.resurface.morningCarryoverCount ?? snapshot.resurface.morningCarryover.length} 件
                                </span>
                              </button>
                              <div className="carryover-quick-actions">
                                <button
                                  type="button"
                                  className="ghost-btn"
                                  disabled={carryoverBusy}
                                  onClick={() => void handleResolveCarryover('keep_today')}
                                >
                                  全留今日
                                </button>
                                <button
                                  type="button"
                                  className="ghost-btn"
                                  disabled={carryoverBusy}
                                  onClick={() => void handleResolveCarryover('defer_soon')}
                                >
                                  放进近期
                                </button>
                              </div>
                            </div>
                            {carryoverExpanded && (
                              <div className="stale-list">
                                {snapshot.resurface.morningCarryover.map((ci) => (
                                  <div key={ci.id} className="stale-row">
                                    <button
                                      type="button"
                                      className="stale-title-btn"
                                      onClick={() => void selectItemSafely(ci.id)}
                                    >
                                      <span>{ci.title}</span>
                                      {ci.dwellDays > 0 && <span className="stale-days">{ci.dwellDays} 天</span>}
                                    </button>
                                    <div style={{ display: 'flex', gap: 6 }}>
                                      <button
                                        type="button"
                                        className="ghost-btn"
                                        disabled={carryoverBusy}
                                        onClick={() => void handleResolveCarryover('keep_today', [ci.id])}
                                      >
                                        留今日
                                      </button>
                                      <button
                                        type="button"
                                        className="ghost-btn"
                                        disabled={carryoverBusy}
                                        onClick={() => void handleResolveCarryover('defer_soon', [ci.id])}
                                      >
                                        近期
                                      </button>
                                      <button
                                        type="button"
                                        className="ghost-btn"
                                        disabled={carryoverBusy}
                                        onClick={() => void handleResolveCarryover('defer_someday', [ci.id])}
                                      >
                                        以后
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {snapshot.resurface.staleNudges.length > 0 &&
                          snapshot.resurface.morningCarryover.length === 0 && (
                            <>
                              <div className="section-header">
                                <button
                                  type="button"
                                  className="section-toggle-btn"
                                  onClick={() => setStaleExpanded((v) => !v)}
                                >
                                  {staleExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <span>停留较久 ({snapshot.resurface.staleNudges.length})</span>
                                </button>
                              </div>
                              {staleExpanded && (
                                <div className="stale-list">
                                  {snapshot.resurface.staleNudges.map((st) => (
                                    <div key={st.id} className="stale-row">
                                      <button
                                        type="button"
                                        className="stale-title-btn"
                                        onClick={() => void selectItemSafely(st.id)}
                                      >
                                        <span>{st.title}</span>
                                        <span className="stale-days">{st.dwellDays} 天</span>
                                      </button>
                                      <div style={{ display: 'flex', gap: 6 }}>
                                        <button
                                          type="button"
                                          className="ghost-btn"
                                          onClick={() => void handleUpdateItem(st.id, { horizon: 'someday' }, st.etag)}
                                        >
                                          移至以后
                                        </button>
                                        <button
                                          type="button"
                                          className="ghost-btn"
                                          onClick={() =>
                                            void handleUpdateItem(st.id, { status: 'wont_do', wontDoReason: '暂不处理' }, st.etag)
                                          }
                                        >
                                          不做
                                        </button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                      </section>
                    )}

                  {/* Primary Open Hairline Dot-Leader Ledger or Pure Typographic Editorial Empty State */}
                  <section className="ledger-section">
                    {(activeFocusItems.length > 0 || quickFilter15m) && (
                      <div className="ledger-head">
                        <span className="ledger-head-title">
                          {focusMode === 'floor' ? '精简前三项' : '今日待办'}
                        </span>
                        <div className="ledger-head-right">
                          {focusMode === 'standard' && (
                            <>
                              <button
                                type="button"
                                className="quick-15m-toggle"
                                aria-pressed={quickFilter15m}
                                onClick={() => setQuickFilter15m((v) => !v)}
                                title="仅看低精力或 15 分钟内可完成的小事"
                              >
                                ≤15分
                              </button>
                              <div className="ledger-view-toggle" role="tablist" aria-label="今日排列方式">
                                <button
                                  type="button"
                                  role="tab"
                                  className="bare-mode-btn"
                                  aria-selected={!todayGrouped}
                                  onClick={() => {
                                    setTodayGrouped(false);
                                    try {
                                      localStorage.setItem('folio-today-grouped', '0');
                                    } catch {}
                                  }}
                                >
                                  <span className="bare-mode-dot" aria-hidden="true" />
                                  <span>按序</span>
                                </button>
                                <button
                                  type="button"
                                  role="tab"
                                  className="bare-mode-btn"
                                  aria-selected={todayGrouped}
                                  onClick={() => {
                                    setTodayGrouped(true);
                                    try {
                                      localStorage.setItem('folio-today-grouped', '1');
                                    } catch {}
                                  }}
                                >
                                  <span className="bare-mode-dot" aria-hidden="true" />
                                  <span>分组</span>
                                </button>
                              </div>
                            </>
                          )}
                          <span className="ledger-head-count">{activeFocusItems.length} 项</span>
                        </div>
                      </div>
                    )}

                    {activeFocusItems.length === 0 ? (
                      <div className="editorial-empty">
                        <h2 className="editorial-empty-title">
                          {quickFilter15m
                            ? '当前没有 ≤15 分钟或低精力的今日待办'
                            : isFreshWorkspace
                              ? '今天还没有待办'
                              : '今日待办已清空'}
                        </h2>
                        <p className="editorial-empty-sub">
                          {quickFilter15m
                            ? '点一下关闭筛选就能回到完整今日列表'
                            : isFreshWorkspace
                            ? '随手记下一件，或者交给 Agent 整理'
                            : doneTodayItems.length > 0
                              ? `今天已完成 ${doneTodayItems.length} 项`
                              : vaultCount > 0
                                ? `资料库中存有 ${vaultCount} 项记录`
                                : rawCount > 0
                                  ? `收件箱还有 ${rawCount} 条待整理`
                                  : '此刻没有其他待办'}
                        </p>
                        <div className="editorial-empty-actions">
                          <button
                            type="button"
                            className="bare-link"
                            onClick={() => openQuickCapture('today')}
                          >
                            <Plus size={13} strokeWidth={2} />
                            <span>记一条今日待办</span>
                          </button>
                          {isFreshWorkspace ? (
                            <>
                              <button
                                type="button"
                                className="bare-link"
                                onClick={() => openQuickCapture('inbox', true)}
                              >
                                记一条想法或语音
                              </button>
                              <button
                                type="button"
                                className="bare-link"
                                onClick={() => setTab('security')}
                              >
                                连接 Agent 或快捷指令
                              </button>
                            </>
                          ) : (
                            <>
                              {rawCount > 0 && (
                                <button
                                  type="button"
                                  className="bare-link"
                                  onClick={() => setTab('inbox')}
                                >
                                  整理收件箱 ({rawCount})
                                </button>
                              )}
                              {vaultCount > 0 && (
                                <button
                                  type="button"
                                  className="bare-link"
                                  onClick={() => setTab('vault')}
                                >
                                  查看资料库
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    ) : focusMode === 'standard' && todayGrouped ? (
                      <div>
                        {Array.from(
                          activeFocusItems.reduce((acc, it) => {
                            const key = it.listSlug || 'inbox';
                            const arr = acc.get(key) ?? [];
                            arr.push(it);
                            acc.set(key, arr);
                            return acc;
                          }, new Map<string, FolioItem[]>())
                        ).map(([slug, groupItems]) => {
                          const bucket = listsMap.get(slug);
                          return (
                            <div key={slug} className="today-group-block">
                              <div className="today-group-head">
                                <span className="today-group-title">
                                  <ListGlyph list={bucket} size={13} />
                                  <span>{displayListName(slug, listsMap)}</span>
                                  <span className="mono list-index-count">{groupItems.length}</span>
                                </span>
                                {bucket?.description && (
                                  <span className="today-group-desc">{bucket.description}</span>
                                )}
                              </div>
                              <div className="ledger-list" role="list">
                                {groupItems.map((it) => renderLedgerRow(it, false))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="ledger-list" role="list">
                        {activeFocusItems.map((it) => renderLedgerRow(it, false))}
                      </div>
                    )}
                  </section>

                  {/* This Evening Collapsible Hairline Section */}
                  {focusMode === 'standard' && eveningItems.length > 0 && (
                    <section className="ledger-section">
                      <div className="section-header">
                        <button
                          type="button"
                          className="section-toggle-btn"
                          onClick={() => setEveningExpanded((v) => !v)}
                        >
                          <Clock size={12.5} strokeWidth={1.75} />
                          <span>今晚 ({eveningItems.length})</span>
                          {eveningExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                      </div>
                      {eveningExpanded && (
                        <div className="ledger-list" role="list">
                          {eveningItems.map((it) => renderLedgerRow(it, true))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* Completed Today Collapsible Hairline Section */}
                  {doneTodayItems.length > 0 && (
                    <section className="ledger-section">
                      <div className="section-header">
                        <button
                          type="button"
                          className="section-toggle-btn"
                          onClick={() => setDoneExpanded((v) => !v)}
                        >
                          <Check size={12.5} strokeWidth={2} />
                          <span>今日已完成 ({doneTodayItems.length})</span>
                          {doneExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                      </div>
                      {doneExpanded && (
                        <div className="ledger-list" role="list">
                          {doneTodayItems.map((it) => renderLedgerRow(it, false))}
                        </div>
                      )}
                    </section>
                  )}
                </>
              ) : rescueItem ? (
                /* Pure Full-Screen Sanctuary Instrument */
                <ChronographDial
                  item={rescueItem}
                  index={rescueOffset % activeTodayPool.length}
                  total={activeTodayPool.length}
                  listsMap={listsMap}
                  onComplete={() => void handleCalmComplete(rescueItem)}
                  onNext={() => setRescueOffset((n) => (n + 1) % activeTodayPool.length)}
                  onOpenDetail={() => void selectItemSafely(rescueItem.id)}
                  onExit={() => changeFocusMode('standard')}
                  onTimerFinished={() => {
                    pushReceipt('本段专注计时结束', '可以休息片刻，或继续下一项');
                    if (notificationsEnabled) {
                      fireDesktopNotification('Folio · 专注计时结束', '本段专注已经完成，先活动一下吧');
                    }
                  }}
                />
              ) : (
                <div className="sanctuary-stage">
                  <div className="editorial-empty" style={{ textAlign: 'center', margin: '0 auto' }}>
                    <h2 className="editorial-empty-title">暂无可专注的今日待办</h2>
                    <p className="editorial-empty-sub">先添加一条今日任务，或从收件箱挑一件开始</p>
                    <div className="editorial-empty-actions" style={{ justifyContent: 'center' }}>
                      <button
                        type="button"
                        className="bare-link"
                        onClick={() => openQuickCapture('today', true)}
                      >
                        记一条今日待办
                      </button>
                      {rawCount > 0 && (
                        <button type="button" className="bare-link" onClick={() => setTab('inbox')}>
                          从收件箱挑选 ({rawCount})
                        </button>
                      )}
                      <button type="button" className="bare-link" onClick={() => changeFocusMode('standard')}>
                        返回标准视图
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {tab !== 'focus' && (
            <header className="masthead room-masthead">
              <h1 className="masthead-title">{routeLabel}</h1>
            </header>
          )}

          {(tab === 'inbox' || tab === 'vault') && (
            <VaultView
              mode={tab}
              captures={allCaptures}
              items={allItems}
              lists={snapshot?.lists ?? []}
              attachments={allAttachments}
              activeListSlug={activeListSlug}
              forgottenGems={snapshot?.resurface.forgottenGems ?? []}
              highlightCaptureId={highlightCaptureId}
              onSelectListSlug={(slug) => setActiveListSlug(slug)}
              onClearListFilter={() => setActiveListSlug(null)}
              onSelectItem={(it) => void selectItemSafely(it.id)}
              onQuickTriage={async (cap, horizon, kind) => {
                try {
                  const res = await api.triageCapture(cap.id, {
                    markState: 'triaged',
                    items: [
                      {
                        kind,
                        title: cap.rawText.split('\n')[0]!.slice(0, 140),
                        bodyMd: cap.rawText,
                        horizon,
                        listSlug:
                          cap.visibility === 'private'
                            ? 'private'
                            : kind === 'reference'
                              ? 'reading'
                              : kind === 'idea'
                                ? 'concepts'
                                : 'inbox',
                        visibility: cap.visibility,
                        sourceQuote: cap.rawText.slice(0, 240),
                      },
                    ],
                  });
                  pushReceipt(
                    `已将 #${String(cap.receiptNo).padStart(3, '0')} 移至${HORIZON_LABELS[horizon]}`,
                    undefined,
                    '撤销',
                    () => {
                      void api.rollbackRun(res.runId).then(refreshSnapshot).catch(handleApiError);
                    }
                  );
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onParkCapture={async (cap) => {
                try {
                  const res = await api.triageCapture(cap.id, { markState: 'parked', items: [] });
                  pushReceipt(`#${String(cap.receiptNo).padStart(3, '0')} 已归档`, undefined, '撤销', () => {
                    void api.rollbackRun(res.runId).then(refreshSnapshot).catch(handleApiError);
                  });
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onPromoteItem={async (it, horizon) => {
                const updated = await handleUpdateItem(it.id, { horizon }, it.etag);
                if (updated) {
                  pushReceipt(`已将「${it.title.slice(0, 18)}」移至${HORIZON_LABELS[horizon]}`);
                }
              }}
              onListsChanged={async () => {
                await refreshSnapshot();
              }}
              onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
              onError={handleApiError}
            />
          )}

          {tab === 'agent' && (
            <AgentView
              proposals={snapshot?.pendingProposals ?? []}
              runs={snapshot?.runs ?? []}
              agentWritesEnabled={Boolean(snapshot?.settings.agentWritesEnabled ?? true)}
              onApproveProposal={async (id) => {
                try {
                  await api.approveProposal(id);
                  pushReceipt('已确认应用修改');
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onRejectProposal={async (id) => {
                try {
                  await api.rejectProposal(id);
                  pushReceipt('已拒绝该修改');
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onRollbackRun={async (runId) => {
                try {
                  const res = await api.rollbackRun(runId);
                  pushReceipt(
                    '已撤销该批次',
                    `恢复 ${res.revertedCount} 项${res.skippedConflicts.length > 0 ? `，保留 ${res.skippedConflicts.length} 项手动编辑` : ''}`
                  );
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onToggleKillSwitch={async (enabled) => {
                try {
                  await api.updateSettings({ agentWritesEnabled: enabled });
                  pushReceipt(enabled ? '已恢复 Agent 写入' : '已暂停 Agent 写入');
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onJumpToSecurity={() => setTab('security')}
            />
          )}

          {tab === 'security' && snapshot && (
            <SecurityView
              settings={snapshot.settings}
              lists={snapshot.lists}
              onToggleKillSwitch={async (enabled) => {
                try {
                  await api.updateSettings({ agentWritesEnabled: enabled });
                  pushReceipt(enabled ? '已恢复 Agent 写入' : '已暂停 Agent 写入');
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onUpdateCapacity={async (limit) => {
                try {
                  await api.updateSettings({ todayCapacityLimit: limit });
                  pushReceipt(`今日上限已设为 ${limit} 项`);
                  await refreshSnapshot();
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
              onError={handleApiError}
              notificationsEnabled={notificationsEnabled}
              onToggleNotifications={(next) => {
                setNotificationsEnabled(next);
                writeNotificationsEnabled(next);
                pushReceipt(next ? '已开启桌面提醒通知' : '已关闭桌面提醒通知');
              }}
              pushStatus={pushStatus}
              onRefreshPushStatus={refreshReminderMeta}
            />
          )}
        </div>
      </main>

      {/* 5a. Desktop Floating Liquid Glass Bottom Capture Pill. Today already has the inline composer. */}
      {tab !== 'focus' && (
        <div className="floating-bottom-dock desktop-only" data-inspector-open={selectedItem ? 'true' : undefined}>
          <button
            type="button"
            className="liquid-surface floating-capture-pill"
            data-variant="capsule"
            onPointerMove={handleOpticalSheenMove}
            onPointerLeave={handleOpticalSheenLeave}
            onClick={() => openQuickCapture('inbox', true)}
            title="新建记录 (C)"
          >
            <GlassOptics />
            <Plus size={14} strokeWidth={2.1} />
            <span>记一笔</span>
            <span className="kbd-cap">C</span>
          </button>
        </div>
      )}

      {/* 5b. Mobile Floating Liquid Glass 4-Tab Dock + Detached Carbon-Ink FAB */}
      <div className="mobile-dock">
        <LiquidLensBar
          layout="dock"
          activeId={mobileDockKey}
          onSelect={handleSelectTab}
          ariaLabel="移动端主导航"
          items={mobileDockItems}
        />

        <button
          type="button"
          className="dock-fab"
          aria-label="新建记录"
          onClick={() => openQuickCapture(tab === 'focus' ? 'today' : 'inbox', true)}
        >
          <Plus size={22} strokeWidth={2.2} />
        </button>
      </div>

      {/* 6. Floating Liquid Glass Quick-Capture Modal / Mobile Bottom Sheet */}
      {composerSheetOpen && (
        <div className="composer-overlay" onClick={() => setComposerSheetOpen(false)}>
          <div className="glass-scrim" aria-hidden="true" />
          <LiquidSurface
            variant="sheet"
            className="composer-glass-card"
            role="dialog"
            aria-modal="true"
            aria-label="新建记录"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="composer-scroll">
            <div className="composer-sheet-handle" aria-hidden="true" />
            <div className="composer-head">
              <span className="composer-heading">快速记录</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setComposerSheetOpen(false)}
                aria-label="关闭"
              >
                <X size={14} strokeWidth={1.8} />
              </button>
            </div>
            <DropComposer
              mode="sheet"
              inputRef={sheetCaptureInputRef}
              encryptionEnabled={Boolean(snapshot?.settings.encryptionEnabled)}
              defaultTarget={composerDefaultTarget}
              alwaysExpanded
              autoFocus
              onCapture={handleCapture}
              onCancel={() => setComposerSheetOpen(false)}
            />
            </div>
          </LiquidSurface>
        </div>
      )}

      {/* 7a. Floating Liquid Glass Inspector Sheet */}
      {selectedItem && (
        <SideFolio
          item={selectedItem}
          sourceCapture={selectedSourceCapture}
          lists={snapshot?.lists ?? []}
          attachments={allAttachments.filter(
            (a) =>
              a.itemId === selectedItem.id ||
              (selectedItem.sourceCaptureId ? a.captureId === selectedItem.sourceCaptureId : false)
          )}
          reminderDelivery={reminderDeliveryMap.get(selectedItem.id) ?? null}
          pushStatus={pushStatus}
          flushRef={sideFolioFlushRef}
          onAttachmentsChanged={async () => {
            await refreshSnapshot();
          }}
          onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
          onError={handleApiError}
          onClose={() => {
            void selectItemSafely(null);
          }}
          onOutsideClick={switchItemAt}
          onUpdate={handleUpdateItem}
          onSnoozeReminder={handleSnoozeReminder}
          onAddStep={async (id, title, isStarter) => {
            try {
              await api.addStep(id, title, isStarter);
              await refreshSnapshot();
            } catch (err) {
              handleApiError(err);
            }
          }}
          onToggleStep={async (id, stepId, patch) => {
            try {
              await api.toggleStep(id, stepId, patch);
              await refreshSnapshot();
            } catch (err) {
              handleApiError(err);
            }
          }}
          onOpenCapture={(captureId) => {
            setSelectedItemId(null);
            setHighlightCaptureId(captureId);
            setTab('inbox');
          }}
        />
      )}

      {/* 7b. Command Palette (Cmd/Ctrl+K) */}
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        onNavigate={(nextTab) => {
          setTab(nextTab);
          if (nextTab !== 'vault') setActiveListSlug(null);
        }}
        onSetFocusMode={(m) => {
          setTab('focus');
          changeFocusMode(m);
        }}
        onToggleTheme={toggleTheme}
        onSelectItem={(it) => void selectItemSafely(it.id)}
        onSelectCapture={(captureId) => {
          setHighlightCaptureId(captureId);
          setTab('inbox');
        }}
        onFocusCapture={() => openQuickCapture(tab === 'focus' ? 'today' : 'inbox', true)}
        onQuickCreate={async (text, horizon) => {
          await handleCapture({
            rawText: text,
            cleanText: text,
            kind: 'text',
            visibility: 'standard',
            directTaskHorizon: horizon,
          });
        }}
      />

      {/* 7c. Liquid Glass Receipt Toast Stack */}
      <div className="receipt-stack" aria-live="polite" aria-atomic="true">
        {receipts.map((r) => (
          <LiquidSurface
            key={r.id}
            variant="panel"
            className="receipt-ticket"
            data-tone={r.tone ?? 'sage'}
            role={r.tone === 'danger' ? 'alert' : 'status'}
          >
            <span className="receipt-dot" aria-hidden="true" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="receipt-label">{r.label}</div>
              {r.sub && <div className="receipt-sub">{r.sub}</div>}
            </div>
            {r.actionLabel && r.onAction && (
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  dismissReceipt(r.id);
                  r.onAction?.();
                }}
              >
                {r.actionLabel}
              </button>
            )}
          </LiquidSurface>
        ))}
      </div>
    </div>
  );
}
