import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Inbox,
  Moon,
  Plus,
  Search,
  Shield,
  Sun,
  SunMedium,
  X,
} from 'lucide-react';
import { api, ApiError, enqueueOfflineCapture, flushOfflineOutbox, readOfflineOutbox } from './lib/api';
import { dateInZone, deadlineDay, tryDateInZone, weekdayOf } from './lib/dates';
import {
  appendOptimisticStep,
  applyOptimisticCarryover,
  applyOptimisticItemPatch,
  applyOptimisticStepToggle,
  isOptimisticId,
  makeOptimisticCapture,
  makeOptimisticItem,
  nextOptimisticReceiptNo,
  patchFolioItem,
  reconcileRenewedItems,
  reconcileSnapshotItem,
  removeCaptureFromSnapshot,
  removeItemFromSnapshot,
  removeOptimisticStep,
  replaceCaptureInSnapshot,
  replaceOptimisticItem,
  setCaptureTriageStateInSnapshot,
  upsertCaptureInSnapshot,
} from './lib/optimistic';
import { displayListName, formatDay, formatRemindBadge, formatUserError, HORIZON_LABELS } from './lib/format';
import { CLOSED_STATUSES, useCollapsedKeys, WorkspaceContext } from './lib/workspace';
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
  LibraryView,
  ListBucket,
  PushStatusResponse,
  ReceiptToast,
  ReminderDeliverySummary,
  RenewChoice,
  ViewTab,
  WorkspaceSnapshot,
} from './lib/types';
import { DropComposer, type CaptureSubmitPayload } from './components/DropComposer';
import { SideFolio } from './components/SideFolio';
import { CommandPalette } from './components/CommandPalette';
import { AgentView } from './components/AgentView';
import { DueBand } from './components/DueBand';
import { InboxView } from './components/InboxView';
import { LedgerRow } from './components/LedgerRow';
import { RenewSheet } from './components/RenewSheet';
import { VaultView } from './components/VaultView';
import { SecurityView } from './components/SecurityView';
import { OrbitalClock, MeridianHairline } from './components/OrbitalClock';
import { ChronographDial } from './components/ChronographDial';
import { FolioBrandRoute, FolioGlyph } from './components/FolioMark';
import { GlassOptics, LiquidSurface, ScrollVeil } from './components/LiquidSurface';
import { LiquidLensBar, type LiquidLensItem } from './components/LiquidLensBar';
import { ListGlyph } from './components/ListGlyph';

const FOCUS_MODES: ReadonlyArray<{ id: FocusMode; label: string }> = [
  { id: 'standard', label: '标准' },
  { id: 'floor', label: '精简' },
  { id: 'rescue', label: '专注' },
];

const DUE_LIMIT = 3;
const isLightItem = (i: FolioItem) => (i.effortMin !== null && i.effortMin <= 15) || i.energyLevel === 'low';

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
  /** A due item brought into focus mode without being planned for today. */
  const [rescuePinnedId, setRescuePinnedId] = useState<string | null>(null);
  const [libraryView, setLibraryView] = useState<LibraryView>('items');
  const [renewItemId, setRenewItemId] = useState<string | null>(null);
  /** An opened item the snapshot does not carry, such as an old search hit. */
  const [detachedItem, setDetachedItem] = useState<FolioItem | null>(null);
  const [autoChargeIds, setAutoChargeIds] = useState<string[]>([]);
  const { collapsed: collapsedLists, toggle: toggleListCollapsed } = useCollapsedKeys('folio-today-collapsed-lists');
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
  const latestDateRef = useRef('');
  const snapshotEtagRef = useRef<string | null>(null);
  const mutationEpochRef = useRef(0);
  const inFlightMutationsRef = useRef(0);
  const refreshPromiseRef = useRef<Promise<'ok' | 'locked' | 'offline'> | null>(null);
  const wantsRefreshRef = useRef(false);
  const forceRefreshRef = useRef(false);
  const bgSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
      tone: 'sage' | 'signal' | 'danger' = 'sage',
      replaceId?: string
    ): string => {
      const id = replaceId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      if (replaceId) {
        const prevTimer = toastTimersRef.current.get(replaceId);
        if (prevTimer) {
          clearTimeout(prevTimer);
          toastTimersRef.current.delete(replaceId);
        }
      }
      const ttl = actionLabel || tone === 'danger' ? 4500 : 2600;
      const ticket: ReceiptToast = { id, label, sub, tone, actionLabel, onAction };
      setReceipts((prev) => {
        if (replaceId && prev.some((r) => r.id === replaceId)) {
          return prev.map((r) => (r.id === replaceId ? ticket : r));
        }
        return [ticket, ...prev.filter((r) => r.id !== id)].slice(0, 2);
      });
      const t = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setReceipts((prev) => prev.filter((r) => r.id !== id));
      }, ttl);
      toastTimersRef.current.set(id, t);
      return id;
    },
    []
  );

  useEffect(() => {
    return () => {
      if (bgSyncTimerRef.current) clearTimeout(bgSyncTimerRef.current);
      for (const t of toastTimersRef.current.values()) clearTimeout(t);
      toastTimersRef.current.clear();
    };
  }, []);

  const refreshSnapshot = useCallback(
    async (opts?: { force?: boolean }): Promise<'ok' | 'locked' | 'offline'> => {
      if (opts?.force) forceRefreshRef.current = true;
      wantsRefreshRef.current = true;
      if (refreshPromiseRef.current) return refreshPromiseRef.current;

      const runner = (async (): Promise<'ok' | 'locked' | 'offline'> => {
        let lastResult: 'ok' | 'locked' | 'offline' = 'ok';
        try {
          while (wantsRefreshRef.current) {
            wantsRefreshRef.current = false;
            const force = forceRefreshRef.current;
            forceRefreshRef.current = false;
            const epochBefore = mutationEpochRef.current;
            try {
              const res = await api.getSnapshotConditional(force ? null : snapshotEtagRef.current);
              if (res.status === 'not_modified') {
                setTransportState('live');
                lastResult = 'ok';
                continue;
              }
              const data = res.data;
              setTransportState('live');
              lastResult = 'ok';
              // Never clobber an active local optimistic edit with an older snapshot.
              if (inFlightMutationsRef.current > 0 || mutationEpochRef.current !== epochBefore) {
                continue;
              }
              if (
                !force &&
                data.rev < latestRevRef.current &&
                data.workspaceDate === latestDateRef.current
              ) {
                continue;
              }
              latestRevRef.current = data.rev;
              latestDateRef.current = data.workspaceDate ?? '';
              snapshotEtagRef.current = res.etag;
              setSnapshot(data);
              setFocusMode(data.settings.focusMode);
            } catch (err) {
              if (err instanceof ApiError && err.status === 401) {
                snapshotEtagRef.current = null;
                setAuthState('locked');
                return 'locked';
              }
              setTransportState('offline');
              return 'offline';
            }
          }
          return lastResult;
        } finally {
          refreshPromiseRef.current = null;
        }
      })();

      refreshPromiseRef.current = runner;
      return runner;
    },
    []
  );

  const scheduleBackgroundSync = useCallback(
    (delayMs = 260, force = false) => {
      if (force) forceRefreshRef.current = true;
      if (bgSyncTimerRef.current) clearTimeout(bgSyncTimerRef.current);
      bgSyncTimerRef.current = setTimeout(() => {
        bgSyncTimerRef.current = null;
        if (inFlightMutationsRef.current > 0) {
          scheduleBackgroundSync(200);
          return;
        }
        void refreshSnapshot();
      }, delayMs);
    },
    [refreshSnapshot]
  );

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
          void refreshSnapshot({ force: true });
          return;
        }
        if (err.status === 423 || err.status === 403) {
          pushReceipt('操作未获允许', formatUserError(err), undefined, undefined, 'danger');
          void refreshSnapshot({ force: true });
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

    // Silent real-time sync: never spam self-echo toasts (e.g. "PC 已同步") or race in-flight writes.
    const handleSyncSignal = (payload: { rev?: number; actor?: string; summary?: string }) => {
      if (typeof payload.rev === 'number' && payload.rev <= latestRevRef.current) return;
      if (inFlightMutationsRef.current > 0) {
        scheduleBackgroundSync(250);
        return;
      }
      scheduleBackgroundSync(160);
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
  }, [authState, realtimeMode, pushReceipt, refreshSnapshot, scheduleBackgroundSync]);

  // The workspace day turns over at its own midnight, wherever the browser is.
  const nextDayAt = snapshot?.nextDayAt;
  useEffect(() => {
    if (authState !== 'ready' || !nextDayAt) return;
    const targetMs = Date.parse(nextDayAt);
    if (!Number.isFinite(targetMs)) return;
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const turnPage = async () => {
      if ((await refreshSnapshot({ force: true })) === 'offline' && !cancelled) timer = setTimeout(turnPage, 60_000);
    };
    timer = setTimeout(turnPage, Math.max(1000, targetMs - Date.now() + 1000));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [authState, nextDayAt, refreshSnapshot]);

  // A quiet extra line. Without encryption or billing access Today simply goes without it.
  // Debounced so rapid clicks never trigger a cascade of summary fetches.
  const rev = snapshot?.rev ?? 0;
  const zone = snapshot?.settings.timezone ?? '';
  const workspaceDate =
    snapshot?.workspaceDate && /^\d{4}-\d{2}-\d{2}$/.test(snapshot.workspaceDate)
      ? snapshot.workspaceDate
      : dateInZone(snapshot?.serverTime ?? new Date().toISOString(), zone);
  useEffect(() => {
    if (authState !== 'ready') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api
        .getBillingSummary(30, controller.signal)
        .then((summary) => {
          if (controller.signal.aborted) return;
          setAutoChargeIds(
            summary.todayAutoCount > 0
              ? (summary.byCard ?? [])
                  .flatMap((card) => card.items)
                  .filter((entry) => entry.settle === 'auto' && entry.date === summary.workspaceDate)
                  .map((entry) => entry.itemId)
              : []
          );
        })
        .catch(() => {
          if (!controller.signal.aborted) setAutoChargeIds([]);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [authState, rev, workspaceDate]);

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

  const changeFocusMode = useCallback((nextMode: FocusMode, pinnedId: string | null = null) => {
    const apply = () => {
      setFocusMode(nextMode);
      setRescueOffset(0);
      setRescuePinnedId(pinnedId);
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

  const goToTab = useCallback((nextTab: ViewTab) => {
    setTab(nextTab);
    // Leaving the library, or asking for it by name, starts it from the top again.
    setActiveListSlug(null);
    setLibraryView('items');
  }, []);

  const openLibrary = useCallback((view: LibraryView) => {
    setTab('vault');
    setLibraryView(view);
    setActiveListSlug(null);
    window.scrollTo({ top: 0 });
  }, []);

  const handleSelectTab = useCallback(
    (nextId: string) => {
      const nextTab = nextId as ViewTab;
      if (nextTab === 'focus' && tab === 'focus' && focusMode === 'rescue') {
        changeFocusMode('standard');
        return;
      }
      goToTab(nextTab);
    },
    [tab, focusMode, changeFocusMode, goToTab]
  );

  const allItems = snapshot?.allItems ?? [];
  const allCaptures = snapshot?.allCaptures ?? [];
  const allAttachments = useMemo(() => snapshot?.attachments ?? [], [snapshot?.attachments]);
  // `allItems` is capped, and surfaced items can sit past that cap. Every lookup goes through this index.
  const snapshotItemsById = useMemo(() => {
    const index = new Map<string, FolioItem>();
    if (snapshot) {
      for (const source of [
        snapshot.allItems ?? [],
        snapshot.eveningItems ?? [],
        snapshot.dueTodayItems ?? [],
        snapshot.todayItems ?? [],
      ]) {
        for (const item of source) index.set(item.id, item);
      }
    }
    return index;
  }, [snapshot]);
  const itemsById = useMemo(() => {
    const index = new Map(snapshotItemsById);
    if (detachedItem && !index.has(detachedItem.id)) index.set(detachedItem.id, detachedItem);
    return index;
  }, [snapshotItemsById, detachedItem]);
  const liveItems = useMemo(() => [...itemsById.values()], [itemsById]);
  const listsMap = useMemo(
    () => new Map<string, ListBucket>((snapshot?.lists ?? []).map((l) => [l.slug, l])),
    [snapshot?.lists]
  );

  const workspace = useMemo(() => {
    const attachmentCounts = new Map<string, number>();
    for (const a of allAttachments) {
      if (a.itemId) attachmentCounts.set(a.itemId, (attachmentCounts.get(a.itemId) ?? 0) + 1);
    }
    return { today: workspaceDate, zone, listsMap, attachmentCounts };
  }, [allAttachments, workspaceDate, zone, listsMap]);

  const refreshPushStatus = useCallback(async () => {
    try {
      const ps = await api.getPushStatus();
      setPushStatus(ps);
    } catch {
      // non-fatal metadata refresh
    }
  }, []);

  const refreshUpcomingReminders = useCallback(async () => {
    try {
      const up = await api.getUpcomingReminders(64);
      const map = new Map<string, ReminderDeliverySummary>();
      for (const r of up.items) {
        map.set(r.id, r.deliverySummary);
      }
      setReminderDeliveryMap(map);
    } catch {
      // non-fatal metadata refresh
    }
  }, []);

  const refreshReminderMeta = useCallback(async () => {
    await Promise.all([refreshUpcomingReminders(), refreshPushStatus()]);
  }, [refreshUpcomingReminders, refreshPushStatus]);

  useEffect(() => {
    if (authState !== 'ready') return;
    void refreshPushStatus();
  }, [authState, refreshPushStatus]);

  useEffect(() => {
    if (authState !== 'ready' || tab !== 'security') return;
    void refreshPushStatus();
  }, [authState, tab, refreshPushStatus]);

  useEffect(() => {
    if (authState !== 'ready') return;
    const timer = setTimeout(() => {
      void refreshUpcomingReminders();
    }, 350);
    return () => clearTimeout(timer);
  }, [authState, rev, refreshUpcomingReminders]);

  const notifyReminderToast = useCallback(
    (label: string, sub?: string) => pushReceipt(label, sub, undefined, undefined, 'signal'),
    [pushReceipt]
  );
  useReminderNotifications({
    items: liveItems,
    enabled: notificationsEnabled,
    onToast: notifyReminderToast,
  });

  const selectedItem = useMemo(
    () => (selectedItemId ? itemsById.get(selectedItemId) ?? null : null),
    [itemsById, selectedItemId]
  );
  const renewItem = renewItemId ? itemsById.get(renewItemId) ?? null : null;
  const targetLookupId =
    renewItemId && snapshot && !snapshotItemsById.has(renewItemId)
      ? renewItemId
      : selectedItemId && snapshot && !snapshotItemsById.has(selectedItemId)
        ? selectedItemId
        : null;
  useEffect(() => {
    if (!targetLookupId) return;
    let cancelled = false;
    api
      .getItem(targetLookupId)
      .then((res) => {
        if (!cancelled) setDetachedItem(res.item);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSelectedItemId((cur) => (cur === targetLookupId ? null : cur));
        setRenewItemId((cur) => (cur === targetLookupId ? null : cur));
        handleApiError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [targetLookupId, rev, handleApiError]);
  const selectedSourceCapture = useMemo(
    () =>
      selectedItem?.sourceCaptureId
        ? allCaptures.find((c) => c.id === selectedItem.sourceCaptureId) ?? null
        : null,
    [selectedItem, allCaptures]
  );

  // The server already orders these and leaves out bills that only live in the ledger.
  const activeTodayPool = useMemo(() => snapshot?.todayItems ?? [], [snapshot]);
  const dueItems = useMemo(() => snapshot?.dueTodayItems ?? [], [snapshot]);
  const pinnedRescueItem = rescuePinnedId ? itemsById.get(rescuePinnedId) ?? null : null;
  const rescuePinned = pinnedRescueItem && !CLOSED_STATUSES.has(pinnedRescueItem.status) ? pinnedRescueItem : null;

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
      if (rescuePinned) return [rescuePinned];
      if (activeTodayPool.length === 0) return [];
      const pick = activeTodayPool[rescueOffset % activeTodayPool.length]!;
      return [pick];
    }
    if (quickFilter15m) {
      return activeTodayPool.filter(isLightItem);
    }
    return activeTodayPool;
  }, [activeTodayPool, focusMode, rescueOffset, rescuePinned, quickFilter15m]);

  const eveningItems = useMemo(
    () => {
      const surfaced = new Set(dueItems.map((i) => i.id));
      return liveItems.filter(
        (i) =>
          !CLOSED_STATUSES.has(i.status) &&
          i.horizon === 'evening' &&
          i.billing?.mode !== 'forecast_only' &&
          !surfaced.has(i.id) &&
          (!quickFilter15m || isLightItem(i))
      );
    },
    [liveItems, dueItems, quickFilter15m]
  );

  const doneTodayItems = useMemo(
    () =>
      liveItems.filter(
        (i) => i.status === 'done' && tryDateInZone(i.completedAt, zone) === workspaceDate
      ),
    [liveItems, zone, workspaceDate]
  );

  const paymentAliases = useMemo(
    () => [...new Set(liveItems.flatMap((i) => (i.billing ? [i.billing.paymentAlias] : [])))],
    [liveItems]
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
      if (isOptimisticId(itemId)) return null;
      const prevItem = itemsById.get(itemId) ?? null;
      const nowIso = new Date().toISOString();
      mutationEpochRef.current += 1;
      inFlightMutationsRef.current += 1;

      // 0ms optimistic UI transition so status/horizon/list/field edits feel native and instant.
      if (prevItem) {
        setSnapshot((curr) => {
          if (!curr) return curr;
          const applied = applyOptimisticItemPatch(curr, itemId, patch, nowIso, workspaceDate, zone, prevItem);
          return applied ? applied.snapshot : curr;
        });
        setDetachedItem((prev) => (prev && prev.id === itemId ? patchFolioItem(prev, patch, nowIso) : prev));
      }

      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        }
      };

      try {
        const res = await api.updateItem(itemId, patch, etag);
        release();
        const saved = res.item;
        if (saved) {
          setDetachedItem((prev) => (prev?.id === itemId ? saved : prev));
          setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, saved, prevItem, workspaceDate, zone) : curr));
        }
        if (patch.status === 'done' && res.nextOccurrenceItemId) {
          pushReceipt('已完成', '下一期已经排好');
        } else if (patch.status === 'wont_do') {
          pushReceipt('已标记为不做', undefined, '撤销', () => {
            void handleUpdateItem(itemId, { status: 'open' }, saved?.etag ?? '');
          });
        }
        scheduleBackgroundSync(res.nextOccurrenceItemId ? 0 : 280);
        return saved ?? null;
      } catch (err) {
        release();
        // Restore only this item on failure and force-reconcile from server.
        if (prevItem) {
          setDetachedItem((prev) => (prev?.id === itemId ? prevItem : prev));
          setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, prevItem, null, workspaceDate, zone) : curr));
        }
        handleApiError(err);
        void refreshSnapshot({ force: true });
        return null;
      } finally {
        release();
      }
    },
    [handleApiError, itemsById, pushReceipt, refreshSnapshot, scheduleBackgroundSync, workspaceDate, zone]
  );

  const handleSnoozeReminder = useCallback(
    async (
      itemId: string,
      body: { preset: '15m' | '1h' | 'tonight' | 'next_start' | 'tomorrow_9am' } | { remindAt: string }
    ): Promise<FolioItem | null> => {
      const prevItem = itemsById.get(itemId) ?? null;
      mutationEpochRef.current += 1;
      inFlightMutationsRef.current += 1;
      if (prevItem && 'remindAt' in body) {
        const nowIso = new Date().toISOString();
        setSnapshot((curr) => {
          if (!curr) return curr;
          const applied = applyOptimisticItemPatch(curr, itemId, { remindAt: body.remindAt }, nowIso, workspaceDate, zone, prevItem);
          return applied ? applied.snapshot : curr;
        });
      }
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        }
      };
      try {
        const res = await api.snoozeReminder(itemId, body);
        release();
        setDetachedItem((prev) => (prev?.id === itemId ? res.item : prev));
        setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, res.item, prevItem, workspaceDate, zone) : curr));
        const label = formatRemindBadge(res.item.remindAt, zone, workspaceDate);
        pushReceipt(label ? `提醒已设为 ${label}` : '提醒时间已更新');
        scheduleBackgroundSync(260);
        void refreshUpcomingReminders();
        return res.item;
      } catch (err) {
        release();
        if (prevItem) {
          setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, prevItem, null, workspaceDate, zone) : curr));
        }
        handleApiError(err);
        void refreshSnapshot({ force: true });
        return null;
      } finally {
        release();
      }
    },
    [handleApiError, itemsById, pushReceipt, refreshSnapshot, refreshUpcomingReminders, scheduleBackgroundSync, workspaceDate, zone]
  );

  // Unsaved drawer edits go first, so the renewal starts from the version on screen.
  const openRenew = useCallback(async (itemId: string) => {
    if (sideFolioFlushRef.current && !(await sideFolioFlushRef.current())) return;
    setRenewItemId(itemId);
  }, []);

  const handleRenew = useCallback(
    async (item: FolioItem, choice: RenewChoice) => {
      mutationEpochRef.current += 1;
      inFlightMutationsRef.current += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        }
      };
      try {
        const { completedItem, nextItem } = await api.renewItem(item.id, item.etag, choice);
        release();
        playCompleteChime();
        setSnapshot((curr) =>
          curr ? reconcileRenewedItems(curr, completedItem, nextItem, item, workspaceDate, zone) : curr
        );
        setDetachedItem((prev) => (prev?.id === item.id ? completedItem : prev));
        setRenewItemId((cur) => (cur === item.id ? null : cur));
        setSelectedItemId((open) => (open === item.id ? nextItem?.id ?? null : open));
        const nextDay =
          nextItem &&
          deadlineDay(
            nextItem.hardDeadlineAt ?? nextItem.remindAt ?? nextItem.snoozedUntil,
            nextItem.schedule?.timeZone || zone
          );
        const receiptLabel = !nextItem
          ? '已完成，不再续'
          : nextDay
            ? `已续费，下一期 ${formatDay(nextDay, workspaceDate)}`
            : '已续费，下一期已排好';
        pushReceipt(
          receiptLabel,
          item.title.slice(0, 28),
          '撤销',
          () => {
            // Stopping cleared the series, so its undo has to hand the rule back.
            const restore =
              'stopRenewing' in choice ? { recurrenceRule: item.recurrenceRule ?? null, schedule: item.schedule } : {};
            void api
              .updateItem(item.id, { status: 'open', ...restore })
              .then(() => refreshSnapshot({ force: true }))
              .catch(handleApiError);
          }
        );
        scheduleBackgroundSync(260);
      } catch (err) {
        release();
        if (err instanceof ApiError && err.status === 409) {
          setRenewItemId((cur) => (cur === item.id ? null : cur));
          pushReceipt('这一期已经处理过', '列表已刷新', undefined, undefined, 'signal');
          await refreshSnapshot({ force: true });
        } else if (err instanceof ApiError && err.status === 412) {
          // The sheet stays open on the fresh version. One more tap finishes it.
          const refreshed = await refreshSnapshot({ force: true });
          if (refreshed === 'ok') {
            pushReceipt('这一项刚被改过，已换成最新内容', '核对日期后再点一次', undefined, undefined, 'signal');
          } else {
            pushReceipt('这一项刚被改过，但刷新失败', '请稍后再试', undefined, undefined, 'danger');
          }
        } else {
          handleApiError(err);
        }
      } finally {
        release();
      }
    },
    [handleApiError, pushReceipt, refreshSnapshot, scheduleBackgroundSync, workspaceDate, zone]
  );

  const handleMergeList = useCallback(
    async (source: ListBucket, target: ListBucket): Promise<boolean> => {
      try {
        const res = await api.mergeList(source.slug, target.slug);
        await refreshSnapshot({ force: true });
        pushReceipt(
          `已并入「${displayListName(target)}」`,
          `移过去 ${res.movedCount} 项，「${displayListName(source)}」已隐藏`,
          '撤销',
          () => {
            void api.rollbackRun(res.runId).then(() => refreshSnapshot({ force: true })).catch(handleApiError);
          }
        );
        return true;
      } catch (err) {
        handleApiError(err);
        return false;
      }
    },
    [handleApiError, pushReceipt, refreshSnapshot]
  );

  const handleResolveCarryover = useCallback(
    async (action: 'keep_today' | 'defer_soon' | 'defer_someday', itemIds?: string[]) => {
      const prevSnap = snapshot;
      setCarryoverBusy(true);
      mutationEpochRef.current += 1;
      inFlightMutationsRef.current += 1;
      setSnapshot((curr) => (curr ? applyOptimisticCarryover(curr, action, itemIds, workspaceDate, zone) : curr));
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        }
      };
      try {
        const res = await api.resolveCarryover(action, itemIds);
        release();
        if (res.count > 0) {
          pushReceipt(
            action === 'keep_today'
              ? `已确认 ${res.count} 项留在今日`
              : action === 'defer_soon'
                ? `已将 ${res.count} 项移至近期`
                : `已将 ${res.count} 项移至以后`
          );
        }
        scheduleBackgroundSync(220);
      } catch (err) {
        release();
        if (prevSnap) setSnapshot(prevSnap);
        handleApiError(err);
        void refreshSnapshot({ force: true });
      } finally {
        release();
        setCarryoverBusy(false);
      }
    },
    [handleApiError, pushReceipt, refreshSnapshot, scheduleBackgroundSync, snapshot, workspaceDate, zone]
  );

  const selectionSeqRef = useRef(0);

  const selectItemSafely = useCallback(
    async (nextId: string | null) => {
      if (isOptimisticId(nextId)) return;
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
        if (renewItemId) {
          setRenewItemId(null);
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

      if (editable || renewItemId || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();

      if (chordPrefixRef.current && Date.now() - chordPrefixRef.current.at < 900 && chordPrefixRef.current.key === 'g') {
        chordPrefixRef.current = null;
        const target = ({ f: 'focus', i: 'inbox', v: 'vault', a: 'agent', s: 'security' } as const)[k];
        if (target) {
          goToTab(target);
          return;
        }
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
      } else if (
        (tab === 'focus' || tab === 'vault') &&
        (k === 'j' || k === 'k' || e.key === 'ArrowDown' || e.key === 'ArrowUp')
      ) {
        // Walk the rows as they stand on the page, whichever sections are open.
        const rows = new Map<string, HTMLElement>();
        for (const row of document.querySelectorAll<HTMLElement>('.editorial-main [data-item-id]')) {
          if (!rows.has(row.dataset.itemId!)) rows.set(row.dataset.itemId!, row);
        }
        const ids = [...rows.keys()];
        if (ids.length === 0) return;
        e.preventDefault();
        const step = k === 'j' || e.key === 'ArrowDown' ? 1 : -1;
        const cur = selectedItemId ? ids.indexOf(selectedItemId) : -1;
        const nextId = ids[Math.min(ids.length - 1, Math.max(0, cur + step))]!;
        void selectItemSafely(nextId);
        rows.get(nextId)!.scrollIntoView({ block: 'nearest' });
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
    renewItemId,
    tab,
    goToTab,
    changeFocusMode,
    toggleTheme,
    handleUpdateItem,
    openQuickCapture,
    selectItemSafely,
  ]);

  async function handleCapture(payload: CaptureSubmitPayload): Promise<boolean> {
    const idempotencyKey = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const sourceChannel = payload.kind === 'voice' ? 'web_voice' : 'web_drop';
    const hasAttachments = Boolean(payload.pendingAttachments && payload.pendingAttachments.length > 0);
    const titleSource = payload.cleanText || payload.rawText;
    const itemTitle = titleSource.split('\n')[0]!.slice(0, 140);
    const itemBody = payload.rawText.includes('\n') ? payload.rawText : '';
    const itemListSlug = payload.visibility === 'private' ? 'private' : 'inbox';

    // Fast path (text / voice without binary uploads): 0ms optimistic capture + background sync.
    if (!hasAttachments) {
      const nowIso = new Date().toISOString();
      const tempCapId = `opt_cap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const tempItemId = payload.directTaskHorizon
        ? `opt_itm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        : null;

      mutationEpochRef.current += 1;
      inFlightMutationsRef.current += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        }
      };

      setSnapshot((curr) => {
        if (!curr) return curr;
        const optCapture = makeOptimisticCapture({
          id: tempCapId,
          receiptNo: nextOptimisticReceiptNo(curr),
          rawText: payload.rawText,
          kind: payload.kind,
          sourceChannel,
          visibility: payload.visibility,
          triageState: payload.directTaskHorizon ? 'triaged' : 'raw',
          nowIso,
        });
        let next = upsertCaptureInSnapshot(curr, optCapture);
        if (tempItemId && payload.directTaskHorizon) {
          const optItem = makeOptimisticItem({
            id: tempItemId,
            title: itemTitle,
            bodyMd: itemBody,
            kind: 'task',
            horizon: payload.directTaskHorizon,
            listSlug: itemListSlug,
            visibility: payload.visibility,
            effortMin: payload.effortMin ?? null,
            remindAt: payload.remindAt ?? null,
            tags: payload.tags ?? [],
            sourceCaptureId: tempCapId,
            sourceQuote: payload.rawText.slice(0, 240),
            nowIso,
          });
          next = reconcileSnapshotItem(next, optItem, null, workspaceDate, zone);
        }
        return next;
      });

      const initialReceiptLabel = payload.directTaskHorizon
        ? payload.directTaskHorizon === 'now'
          ? '已设为现在做'
          : `已加入${HORIZON_LABELS[payload.directTaskHorizon]}`
        : '已存入收件箱';
      const receiptId = pushReceipt(
        initialReceiptLabel,
        !payload.directTaskHorizon && payload.visibility === 'private' ? '已加密，对 Agent 不可见' : undefined
      );

      setComposerSheetOpen(false);

      void (async () => {
        let capRes;
        try {
          capRes = await api.appendCapture({
            rawText: payload.rawText,
            kind: payload.kind,
            sourceChannel,
            visibility: payload.visibility,
            idempotencyKey,
          });
        } catch (err) {
          release();
          setSnapshot((curr) => {
            if (!curr) return curr;
            let rolled = removeCaptureFromSnapshot(curr, tempCapId);
            if (tempItemId) rolled = removeItemFromSnapshot(rolled, tempItemId);
            return rolled;
          });
          if (err instanceof ApiError && err.status < 500) {
            dismissReceipt(receiptId);
            handleApiError(err);
            return;
          }
          const saved = enqueueOfflineCapture({
            idempotencyKey,
            rawText: payload.rawText,
            kind: payload.kind,
            sourceChannel: 'pwa_offline',
            visibility: payload.visibility,
            capturedAt: nowIso,
          });
          setOutboxCount(readOfflineOutbox().length);
          if (saved) {
            pushReceipt('已离线暂存', '联网后自动补传', undefined, undefined, 'signal', receiptId);
          } else {
            pushReceipt('暂存失败，请保留内容重试', undefined, undefined, undefined, 'danger', receiptId);
          }
          return;
        }

        const receiptNo = String(capRes.capture.receiptNo).padStart(3, '0');
        setSnapshot((curr) =>
          curr
            ? replaceCaptureInSnapshot(
                curr,
                tempCapId,
                payload.directTaskHorizon ? { ...capRes.capture, triageState: 'triaged' } : capRes.capture
              )
            : curr
        );

        if (payload.directTaskHorizon && tempItemId) {
          try {
            const triaged = await api.triageCapture(capRes.capture.id, {
              markState: 'triaged',
              items: [
                {
                  kind: 'task',
                  title: itemTitle,
                  bodyMd: itemBody,
                  horizon: payload.directTaskHorizon,
                  listSlug: itemListSlug,
                  visibility: payload.visibility,
                  effortMin: payload.effortMin ?? null,
                  ...(payload.remindAt ? { remindAt: payload.remindAt } : {}),
                  tags: payload.tags ?? [],
                  sourceQuote: payload.rawText.slice(0, 240),
                },
              ],
            });
            setSnapshot((curr) => {
              if (!curr) return curr;
              let next = setCaptureTriageStateInSnapshot(curr, capRes.capture.id, 'triaged');
              const created = triaged.createdItems[0];
              if (created) {
                next = replaceOptimisticItem(next, tempItemId, created, workspaceDate, zone);
              } else {
                next = removeItemFromSnapshot(next, tempItemId);
              }
              return next;
            });
            const receiptLabel =
              payload.directTaskHorizon === 'now'
                ? `已设为现在做 #${receiptNo}`
                : `已加入${HORIZON_LABELS[payload.directTaskHorizon]} #${receiptNo}`;
            pushReceipt(
              receiptLabel,
              undefined,
              '撤销',
              () => {
                void api.rollbackRun(triaged.runId).then(() => refreshSnapshot({ force: true })).catch(handleApiError);
              },
              'sage',
              receiptId
            );
          } catch {
            setSnapshot((curr) => {
              if (!curr) return curr;
              let next = setCaptureTriageStateInSnapshot(curr, capRes.capture.id, 'raw');
              next = removeItemFromSnapshot(next, tempItemId);
              return next;
            });
            pushReceipt(
              `已存入收件箱 #${receiptNo}`,
              '转为待办失败，可在收件箱重试',
              '查看',
              () => {
                setHighlightCaptureId(capRes.capture.id);
                setTab('inbox');
              },
              'signal',
              receiptId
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
            },
            'sage',
            receiptId
          );
        }

        release();
        scheduleBackgroundSync(260);
      })();

      return true;
    }

    // Attachment path: persist capture, upload attachments in parallel, reconcile immediately without blocking refresh.
    let capRes;
    try {
      capRes = await api.appendCapture({
        rawText: payload.rawText,
        kind: payload.kind,
        sourceChannel,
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
    let createdItem: FolioItem | undefined;

    if (payload.directTaskHorizon) {
      try {
        const triaged = await api.triageCapture(capRes.capture.id, {
          markState: 'triaged',
          items: [
            {
              kind: 'task',
              title: itemTitle,
              bodyMd: itemBody,
              horizon: payload.directTaskHorizon,
              listSlug: itemListSlug,
              visibility: payload.visibility,
              effortMin: payload.effortMin ?? null,
              ...(payload.remindAt ? { remindAt: payload.remindAt } : {}),
              tags: payload.tags ?? [],
              sourceQuote: payload.rawText.slice(0, 240),
            },
          ],
        });
        createdItem = triaged.createdItems[0];
        const receiptLabel =
          payload.directTaskHorizon === 'now'
            ? `已设为现在做 #${receiptNo}`
            : `已加入${HORIZON_LABELS[payload.directTaskHorizon]} #${receiptNo}`;
        pushReceipt(receiptLabel, undefined, '撤销', () => {
          void api.rollbackRun(triaged.runId).then(() => refreshSnapshot({ force: true })).catch(handleApiError);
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

    setSnapshot((curr) => {
      if (!curr) return curr;
      let next = upsertCaptureInSnapshot(
        curr,
        createdItem ? { ...capRes.capture, triageState: 'triaged' } : capRes.capture
      );
      if (createdItem) next = reconcileSnapshotItem(next, createdItem, null, workspaceDate, zone);
      return next;
    });

    if (payload.pendingAttachments && payload.pendingAttachments.length > 0) {
      await Promise.all(
        payload.pendingAttachments.map(async (att) => {
          try {
            await api.uploadAttachment({
              file: att.blob,
              filename: att.filename,
              captureId: capRes.capture.id,
              itemId: createdItem?.id,
              visibility: payload.visibility,
              durationMs: att.durationMs,
              transcript: att.kind === 'audio' ? payload.rawText : undefined,
            });
          } catch (err) {
            handleApiError(err);
          }
        })
      );
    }

    setComposerSheetOpen(false);
    scheduleBackgroundSync(180);
    return true;
  }

  async function handleCalmComplete(item: FolioItem) {
    if (isOptimisticId(item.id) || completingIds[item.id]) return;
    const nextStatus = item.status === 'done' ? 'open' : 'done';
    const nowIso = new Date().toISOString();
    setCompletingIds((prev) => ({ ...prev, [item.id]: true }));
    if (nextStatus === 'done') playCompleteChime();

    // 0ms optimistic completion — no artificial 280ms wait or serial snapshot block.
    mutationEpochRef.current += 1;
    inFlightMutationsRef.current += 1;
    setSnapshot((curr) => {
      if (!curr) return curr;
      const applied = applyOptimisticItemPatch(curr, item.id, { status: nextStatus }, nowIso, workspaceDate, zone, item);
      return applied ? applied.snapshot : curr;
    });

    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      }
    };

    try {
      const res = await api.updateItem(item.id, { status: nextStatus }, item.etag);
      release();
      const saved = res.item;
      if (saved) {
        setDetachedItem((prev) => (prev?.id === item.id ? saved : prev));
        setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, saved, item, workspaceDate, zone) : curr));
      }
      if (nextStatus === 'done') {
        pushReceipt(
          `已完成 · ${item.title.slice(0, 22)}`,
          res.nextOccurrenceItemId ? '下一期已经排好' : undefined,
          '撤销',
          () => {
            void handleUpdateItem(item.id, { status: 'open' }, saved?.etag ?? '');
          }
        );
      }
      scheduleBackgroundSync(res.nextOccurrenceItemId ? 0 : 280);
    } catch (err) {
      release();
      setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, item, null, workspaceDate, zone) : curr));
      handleApiError(err);
      void refreshSnapshot({ force: true });
    } finally {
      release();
      setCompletingIds((prev) => {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      });
    }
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

  const carryoverCount =
    snapshot?.resurface.morningCarryoverCount ?? snapshot?.resurface.morningCarryover.length ?? 0;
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
          ? libraryView === 'agenda'
            ? '接下来'
            : libraryView === 'billing'
              ? '续费账页'
              : activeListSlug
                ? displayListName(activeListSlug, listsMap)
                : '资料库'
          : tab === 'agent'
            ? 'Agent'
            : '安全';

  const mobileDockKey = tab === 'security' ? null : tab;
  const isRescue = tab === 'focus' && focusMode === 'rescue';

  const renderLedgerRow = (it: FolioItem) => (
    <LedgerRow
      key={it.id}
      item={it}
      selected={selectedItemId === it.id}
      completing={Boolean(completingIds[it.id])}
      action={
        CLOSED_STATUSES.has(it.status)
          ? undefined
          : {
              label: it.horizon === 'evening' ? '移至今日' : it.horizon === 'now' ? '取消进行中' : '现在做',
              onRun: () =>
                void handleUpdateItem(it.id, { horizon: it.horizon === 'today' ? 'now' : 'today' }, it.etag),
            }
      }
      onSelect={(target) => void selectItemSafely(target.id)}
      onComplete={(target) => void handleCalmComplete(target)}
    />
  );

  const renderDueBand = (limit: number) => (
    <DueBand
      items={dueItems.filter((i) => i.id !== rescuePinned?.id)}
      reasonsById={snapshot?.todayReasonsById ?? {}}
      limit={limit}
      selectedItemId={selectedItemId}
      completingIds={completingIds}
      onSelect={(it) => void selectItemSafely(it.id)}
      onComplete={(it) => void handleCalmComplete(it)}
      onFocusItem={(it) => {
        if (selectedItemId) void selectItemSafely(null);
        if (focusMode !== 'rescue') changeFocusMode('rescue', it.id);
        else setRescuePinnedId(it.id);
      }}
      onRenew={(it) => void openRenew(it.id)}
      onSnooze={(id, preset) => handleSnoozeReminder(id, { preset })}
    />
  );

  // Charges already listed above are not "other" ones.
  const quietChargeCount = autoChargeIds.filter((id) => !dueItems.some((i) => i.id === id)).length;
  const whispers: Array<{ text: string; action: string; run: () => void; signal?: boolean }> = [];
  if (proposalCount > 0) {
    whispers.push({ text: `Agent 提交了 ${proposalCount} 项待确认修改`, action: '去确认', run: () => goToTab('agent'), signal: true });
  }
  if (rawCount > 0) whispers.push({ text: `收件箱有 ${rawCount} 条待整理`, action: '去整理', run: () => goToTab('inbox') });
  if (focusMode === 'standard' && activeTodayPool.length > capacityLimit) {
    whispers.push({ text: `今日排了 ${activeTodayPool.length} 项，超过 ${capacityLimit} 项`, action: '切到精简', run: () => changeFocusMode('floor') });
  }

  return (
    <WorkspaceContext.Provider value={workspace}>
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
              goToTab('focus');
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
              onClick={() => goToTab(tab === 'security' ? 'focus' : 'security')}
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
        <div
          className={
            tab === 'vault'
              ? 'editorial-measure-library'
              : tab === 'agent' || tab === 'security'
                ? 'editorial-measure-wide'
                : 'editorial-measure'
          }
        >
          {tab === 'focus' && (
            <>
              {focusMode !== 'rescue' ? (
                <>
                  {/* Editorial Masthead: Huge Instrument Serif Day + Carter Telemetry + PDA Bare Mode Switcher */}
                  <header className="masthead">
                    <div className="masthead-date-row">
                      <h1 className="masthead-day">{Number(workspaceDate.slice(8, 10))}</h1>
                      <div className="masthead-date-meta">
                        <div className="masthead-month-row">
                          <span className="masthead-month">{Number(workspaceDate.slice(5, 7))}月</span>
                          <span className="masthead-weekday">{weekdayOf(workspaceDate)}</span>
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

                  {/* Everything that wants an answer shares one quiet strip */}
                  {whispers.length > 0 && (
                    <div className="whisper-bar">
                      {whispers.map((w) => (
                        <div key={w.action} className="whisper-item">
                          <span className="whisper-dot" data-signal={w.signal ? 'true' : undefined} aria-hidden="true" />
                          <span className="whisper-text">{w.text}</span>
                          <button type="button" className="whisper-link" onClick={w.run}>
                            {w.action}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {renderDueBand(DUE_LIMIT)}
                  {quietChargeCount > 0 && (
                    <button type="button" className="charge-line" onClick={() => openLibrary('billing')}>
                      今日另有 {quietChargeCount} 项自动扣费参考
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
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
                                  昨天留下 {carryoverCount} 件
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
                                {carryoverCount > snapshot.resurface.morningCarryover.length && (
                                  <p className="section-note carryover-note">
                                    这里列出最早的 {snapshot.resurface.morningCarryover.length} 件，另有{' '}
                                    {carryoverCount - snapshot.resurface.morningCarryover.length} 件。上面的按钮会一次处理全部{' '}
                                    {carryoverCount} 件。
                                  </p>
                                )}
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
                                title="只看低精力或 15 分钟内能做完的事，今晚的也一起筛"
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
                                  onClick={() => goToTab('vault')}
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
                        {(snapshot?.lists ?? []).map((bucket) => {
                          const groupItems = activeFocusItems.filter((it) => it.listSlug === bucket.slug);
                          if (groupItems.length === 0) return null;
                          const open = !collapsedLists.has(bucket.slug);
                          return (
                            <div key={bucket.slug} className="today-group-block">
                              <div className="today-group-head">
                                <button
                                  type="button"
                                  className="today-group-title"
                                  aria-expanded={open}
                                  onClick={() => toggleListCollapsed(bucket.slug)}
                                >
                                  {open ? (
                                    <ChevronDown size={13} aria-hidden="true" />
                                  ) : (
                                    <ChevronRight size={13} aria-hidden="true" />
                                  )}
                                  <ListGlyph list={bucket} size={13} />
                                  <span>{displayListName(bucket)}</span>
                                  <span className="mono list-index-count">{groupItems.length}</span>
                                </button>
                                {bucket.description && <span className="today-group-desc">{bucket.description}</span>}
                              </div>
                              {open && (
                                <div className="ledger-list" role="list">
                                  {groupItems.map(renderLedgerRow)}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="ledger-list" role="list">
                        {activeFocusItems.map(renderLedgerRow)}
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
                          {eveningItems.map(renderLedgerRow)}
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
                          {doneTodayItems.map(renderLedgerRow)}
                        </div>
                      )}
                    </section>
                  )}
                </>
              ) : (
                <>
              {rescueItem ? (
                /* Pure Full-Screen Sanctuary Instrument */
                <ChronographDial
                  item={rescueItem}
                  index={rescuePinned ? 0 : rescueOffset % activeTodayPool.length}
                  total={rescuePinned ? 1 : activeTodayPool.length}
                  listsMap={listsMap}
                  onComplete={() => void handleCalmComplete(rescueItem)}
                  onNext={() => {
                    if (rescuePinned) setRescuePinnedId(null);
                    else setRescueOffset((n) => (n + 1) % activeTodayPool.length);
                  }}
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
              {renderDueBand(1)}
                </>
              )}
            </>
          )}

          {tab !== 'focus' && (
            <header className="masthead room-masthead">
              <h1 className="masthead-title">{routeLabel}</h1>
            </header>
          )}

          {tab === 'inbox' && (
            <InboxView
              captures={allCaptures}
              attachments={allAttachments}
              highlightCaptureId={highlightCaptureId}
              onQuickTriage={async (cap, horizon, kind) => {
                if (isOptimisticId(cap.id)) return;
                const nowIso = new Date().toISOString();
                const tempItemId = `opt_itm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const listSlug =
                  cap.visibility === 'private'
                    ? 'private'
                    : kind === 'reference'
                      ? 'reading'
                      : kind === 'idea'
                        ? 'concepts'
                        : 'inbox';
                const title = cap.rawText.split('\n')[0]!.slice(0, 140);
                mutationEpochRef.current += 1;
                inFlightMutationsRef.current += 1;
                let released = false;
                const release = () => {
                  if (!released) {
                    released = true;
                    inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
                  }
                };
                setSnapshot((curr) => {
                  if (!curr) return curr;
                  let next = setCaptureTriageStateInSnapshot(curr, cap.id, 'triaged');
                  const optItem = makeOptimisticItem({
                    id: tempItemId,
                    title,
                    bodyMd: cap.rawText,
                    kind,
                    horizon,
                    listSlug,
                    visibility: cap.visibility,
                    sourceCaptureId: cap.id,
                    sourceQuote: cap.rawText.slice(0, 240),
                    nowIso,
                  });
                  next = reconcileSnapshotItem(next, optItem, null, workspaceDate, zone);
                  return next;
                });
                const receiptId = pushReceipt(
                  `已将 #${String(cap.receiptNo).padStart(3, '0')} 移至${HORIZON_LABELS[horizon]}`
                );
                try {
                  const res = await api.triageCapture(cap.id, {
                    markState: 'triaged',
                    items: [
                      {
                        kind,
                        title,
                        bodyMd: cap.rawText,
                        horizon,
                        listSlug,
                        visibility: cap.visibility,
                        sourceQuote: cap.rawText.slice(0, 240),
                      },
                    ],
                  });
                  release();
                  setSnapshot((curr) => {
                    if (!curr) return curr;
                    let next = setCaptureTriageStateInSnapshot(curr, cap.id, 'triaged');
                    const created = res.createdItems?.[0];
                    if (created) {
                      next = replaceOptimisticItem(next, tempItemId, created, workspaceDate, zone);
                    } else {
                      next = removeItemFromSnapshot(next, tempItemId);
                    }
                    return next;
                  });
                  pushReceipt(
                    `已将 #${String(cap.receiptNo).padStart(3, '0')} 移至${HORIZON_LABELS[horizon]}`,
                    undefined,
                    '撤销',
                    () => {
                      void api.rollbackRun(res.runId).then(() => refreshSnapshot({ force: true })).catch(handleApiError);
                    },
                    'sage',
                    receiptId
                  );
                  scheduleBackgroundSync(240);
                } catch (err) {
                  release();
                  dismissReceipt(receiptId);
                  setSnapshot((curr) => {
                    if (!curr) return curr;
                    let rolled = setCaptureTriageStateInSnapshot(curr, cap.id, cap.triageState);
                    rolled = removeItemFromSnapshot(rolled, tempItemId);
                    return rolled;
                  });
                  handleApiError(err);
                }
              }}
              onParkCapture={async (cap) => {
                if (isOptimisticId(cap.id)) return;
                mutationEpochRef.current += 1;
                inFlightMutationsRef.current += 1;
                let released = false;
                const release = () => {
                  if (!released) {
                    released = true;
                    inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
                  }
                };
                setSnapshot((curr) => (curr ? setCaptureTriageStateInSnapshot(curr, cap.id, 'parked') : curr));
                const receiptId = pushReceipt(`#${String(cap.receiptNo).padStart(3, '0')} 已归档`);
                try {
                  const res = await api.triageCapture(cap.id, { markState: 'parked', items: [] });
                  release();
                  pushReceipt(
                    `#${String(cap.receiptNo).padStart(3, '0')} 已归档`,
                    undefined,
                    '撤销',
                    () => {
                      void api.rollbackRun(res.runId).then(() => refreshSnapshot({ force: true })).catch(handleApiError);
                    },
                    'sage',
                    receiptId
                  );
                  scheduleBackgroundSync(240);
                } catch (err) {
                  release();
                  dismissReceipt(receiptId);
                  setSnapshot((curr) => (curr ? setCaptureTriageStateInSnapshot(curr, cap.id, cap.triageState) : curr));
                  handleApiError(err);
                }
              }}
              onChanged={async () => {
                void refreshSnapshot({ force: true });
              }}
              onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
              onError={handleApiError}
            />
          )}

          {tab === 'vault' && (
            <VaultView
              view={libraryView}
              rev={rev}
              items={liveItems}
              itemsById={itemsById}
              lists={snapshot?.lists ?? []}
              groups={snapshot?.listGroups ?? []}
              activeListSlug={activeListSlug}
              forgottenGems={snapshot?.resurface.forgottenGems ?? []}
              selectedItemId={selectedItemId}
              completingIds={completingIds}
              onOpenView={openLibrary}
              onOpenList={(slug) => {
                setLibraryView('items');
                setActiveListSlug(slug);
              }}
              onOpenItem={(id) => void selectItemSafely(id)}
              onComplete={(it) => void handleCalmComplete(it)}
              onRenew={(id) => void openRenew(id)}
              onMergeList={handleMergeList}
              onGoToday={() => goToTab('focus')}
              onPromoteItem={async (it, horizon) => {
                const updated = await handleUpdateItem(it.id, { horizon }, it.etag);
                if (updated) {
                  pushReceipt(`已将「${it.title.slice(0, 18)}」移至${HORIZON_LABELS[horizon]}`);
                }
              }}
              onChanged={async () => {
                void refreshSnapshot({ force: true });
              }}
              onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
              onError={handleApiError}
            />
          )}

          {tab === 'agent' && (
            <AgentView
              proposals={snapshot?.pendingProposals ?? []}
              runs={snapshot?.runs ?? []}
              items={allItems}
              lists={snapshot?.lists ?? []}
              agentWritesEnabled={Boolean(snapshot?.settings.agentWritesEnabled ?? true)}
              onApproveProposal={async (id) => {
                try {
                  const res = await api.approveProposal(id);
                  setSnapshot((prev) => {
                    if (!prev) return prev;
                    let next: WorkspaceSnapshot = {
                      ...prev,
                      pendingProposals: (prev.pendingProposals ?? []).filter((p) => p.id !== id),
                    };
                    for (const applied of res.appliedItems ?? []) {
                      next = reconcileSnapshotItem(next, applied, null, workspaceDate, zone);
                    }
                    return next;
                  });
                  pushReceipt('已确认应用修改');
                  void refreshSnapshot({ force: true });
                } catch (err) {
                  if (err instanceof ApiError && (err.status === 409 || err.status === 412)) {
                    setSnapshot((prev) =>
                      prev ? { ...prev, pendingProposals: (prev.pendingProposals ?? []).filter((p) => p.id !== id) } : prev
                    );
                    void refreshSnapshot({ force: true });
                  }
                  handleApiError(err);
                }
              }}
              onRejectProposal={async (id) => {
                try {
                  await api.rejectProposal(id);
                  setSnapshot((prev) =>
                    prev ? { ...prev, pendingProposals: (prev.pendingProposals ?? []).filter((p) => p.id !== id) } : prev
                  );
                  pushReceipt('已拒绝该修改');
                  void refreshSnapshot({ force: true });
                } catch (err) {
                  if (err instanceof ApiError && (err.status === 409 || err.status === 412)) {
                    setSnapshot((prev) =>
                      prev ? { ...prev, pendingProposals: (prev.pendingProposals ?? []).filter((p) => p.id !== id) } : prev
                    );
                    void refreshSnapshot({ force: true });
                  }
                  handleApiError(err);
                }
              }}
              onRollbackRun={async (runId) => {
                try {
                  const res = await api.rollbackRun(runId);
                  setSnapshot((prev) =>
                    prev
                      ? { ...prev, runs: (prev.runs ?? []).map((r) => (r.runId === runId ? { ...r, reverted: true } : r)) }
                      : prev
                  );
                  pushReceipt(
                    '已撤销该批次',
                    `恢复 ${res.revertedCount} 项${res.skippedConflicts.length > 0 ? `，保留 ${res.skippedConflicts.length} 项手动编辑` : ''}`
                  );
                  void refreshSnapshot({ force: true });
                } catch (err) {
                  handleApiError(err);
                }
              }}
              onToggleKillSwitch={async (enabled) => {
                setSnapshot((prev) =>
                  prev ? { ...prev, settings: { ...prev.settings, agentWritesEnabled: enabled } } : prev
                );
                try {
                  await api.updateSettings({ agentWritesEnabled: enabled });
                  pushReceipt(enabled ? '已恢复 Agent 写入' : '已暂停 Agent 写入');
                  scheduleBackgroundSync(240);
                } catch (err) {
                  setSnapshot((prev) =>
                    prev ? { ...prev, settings: { ...prev.settings, agentWritesEnabled: !enabled } } : prev
                  );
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
                setSnapshot((prev) =>
                  prev ? { ...prev, settings: { ...prev.settings, agentWritesEnabled: enabled } } : prev
                );
                try {
                  await api.updateSettings({ agentWritesEnabled: enabled });
                  pushReceipt(enabled ? '已恢复 Agent 写入' : '已暂停 Agent 写入');
                  scheduleBackgroundSync(240);
                } catch (err) {
                  setSnapshot((prev) =>
                    prev ? { ...prev, settings: { ...prev.settings, agentWritesEnabled: !enabled } } : prev
                  );
                  handleApiError(err);
                }
              }}
              onUpdateCapacity={async (limit) => {
                const prevLimit = snapshot.settings.todayCapacityLimit;
                setSnapshot((prev) =>
                  prev ? { ...prev, settings: { ...prev.settings, todayCapacityLimit: limit } } : prev
                );
                try {
                  await api.updateSettings({ todayCapacityLimit: limit });
                  pushReceipt(`今日上限已设为 ${limit} 项`);
                  scheduleBackgroundSync(240);
                } catch (err) {
                  setSnapshot((prev) =>
                    prev ? { ...prev, settings: { ...prev.settings, todayCapacityLimit: prevLimit } } : prev
                  );
                  handleApiError(err);
                }
              }}
              onUpdateRhythm={async (patch) => {
                const prevPatch: Partial<typeof snapshot.settings> = {};
                for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
                  (prevPatch as Record<string, unknown>)[key] = snapshot.settings[key];
                }
                setSnapshot((prev) => (prev ? { ...prev, settings: { ...prev.settings, ...patch } } : prev));
                try {
                  const res = await api.updateSettings(patch);
                  setSnapshot((prev) => (prev ? { ...prev, settings: res.settings } : prev));
                  pushReceipt('作息与简报设置已更新');
                  scheduleBackgroundSync(240);
                  void refreshReminderMeta();
                } catch (err) {
                  setSnapshot((prev) =>
                    prev ? { ...prev, settings: { ...prev.settings, ...prevPatch } } : prev
                  );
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
          dayStartTime={snapshot?.settings.dayStartTime ?? '11:00'}
          eveningTime={snapshot?.settings.eveningTime ?? '21:00'}
          flushRef={sideFolioFlushRef}
          onAttachmentsChanged={async () => {
            void refreshSnapshot({ force: true });
          }}
          onNotify={(label, sub, tone) => pushReceipt(label, sub, undefined, undefined, tone)}
          onError={handleApiError}
          onClose={() => {
            void selectItemSafely(null);
          }}
          onOutsideClick={switchItemAt}
          onUpdate={handleUpdateItem}
          onSnoozeReminder={handleSnoozeReminder}
          onRenew={() => void openRenew(selectedItem.id)}
          paymentAliases={paymentAliases}
          onAddStep={async (id, title, isStarter) => {
            const tempStepId = `opt_stp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const optStep = {
              id: tempStepId,
              itemId: id,
              title,
              isDone: false,
              isStarter: Boolean(isStarter),
              effortMin: null,
              acceptanceState: 'accepted' as const,
              authoredBy: 'human' as const,
            };
            mutationEpochRef.current += 1;
            inFlightMutationsRef.current += 1;
            let released = false;
            const release = () => {
              if (!released) {
                released = true;
                inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
              }
            };
            setSnapshot((curr) => (curr ? appendOptimisticStep(curr, id, optStep) : curr));
            setDetachedItem((prev) =>
              prev && prev.id === id ? { ...prev, steps: [...(prev.steps ?? []), optStep] } : prev
            );
            try {
              const res = await api.addStep(id, title, isStarter);
              release();
              if (res.item) {
                setDetachedItem((prev) => (prev?.id === id ? res.item : prev));
                setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, res.item, null, workspaceDate, zone) : curr));
              }
              scheduleBackgroundSync(240);
            } catch (err) {
              release();
              setSnapshot((curr) => (curr ? removeOptimisticStep(curr, id, tempStepId) : curr));
              setDetachedItem((prev) =>
                prev && prev.id === id
                  ? { ...prev, steps: (prev.steps ?? []).filter((s) => s.id !== tempStepId) }
                  : prev
              );
              handleApiError(err);
            }
          }}
          onToggleStep={async (id, stepId, patch) => {
            const prevItem = itemsById.get(id) ?? null;
            mutationEpochRef.current += 1;
            inFlightMutationsRef.current += 1;
            let released = false;
            const release = () => {
              if (!released) {
                released = true;
                inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
              }
            };
            setSnapshot((curr) => (curr ? applyOptimisticStepToggle(curr, id, stepId, patch) : curr));
            try {
              const res = await api.toggleStep(id, stepId, patch);
              release();
              if (res.item) {
                setDetachedItem((prev) => (prev?.id === id ? res.item : prev));
                setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, res.item, null, workspaceDate, zone) : curr));
              }
              scheduleBackgroundSync(240);
            } catch (err) {
              release();
              if (prevItem) {
                setSnapshot((curr) => (curr ? reconcileSnapshotItem(curr, prevItem, null, workspaceDate, zone) : curr));
              }
              handleApiError(err);
              void refreshSnapshot({ force: true });
            } finally {
              release();
            }
          }}
          onOpenCapture={(captureId) => {
            setSelectedItemId(null);
            setHighlightCaptureId(captureId);
            setTab('inbox');
          }}
        />
      )}

      {renewItem && (
        <RenewSheet
          key={renewItem.id}
          item={renewItem}
          onClose={() => setRenewItemId(null)}
          onRenew={(choice) => handleRenew(renewItem, choice)}
        />
      )}

      {/* 7b. Command Palette (Cmd/Ctrl+K) */}
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        localItems={liveItems}
        localCaptures={allCaptures}
        onNavigate={goToTab}
        onOpenLibrary={openLibrary}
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
    </WorkspaceContext.Provider>
  );
}
