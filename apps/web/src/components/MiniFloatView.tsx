import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlarmClock, ArrowUpRight, Bell, BellOff, ChevronDown, ChevronUp, Lock, Plus, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatClock, isPastInstant } from '../lib/format';
import type { FolioItem, WorkspaceSnapshot } from '../lib/types';
import { CLOSED_STATUSES } from '../lib/workspace';
import { InkCheck } from './InkCheck';

const THEME_KEY = 'folio-theme';

async function desktopAction(path: string, body?: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.ok;
  } catch {
    return false;
  }
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `float_${crypto.randomUUID()}`;
  }
  return `float_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function applyMiniTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    const dark =
      saved === 'dark' ||
      (saved !== 'light' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch {
    // ignore
  }
}

interface MiniNotice {
  text: string;
  tone: 'ok' | 'error' | 'muted';
}

export function MiniFloatView() {
  const [snap, setSnap] = useState<WorkspaceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [collapsed, setCollapsed] = useState(
    () => new URLSearchParams(window.location.search).get('collapsed') === '1'
  );
  const [completingIds, setCompletingIds] = useState<Set<string>>(() => new Set());
  const [captureOpen, setCaptureOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<MiniNotice | null>(null);
  const etagRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const pendingCaptureRef = useRef<{ text: string; key: string } | null>(null);

  const showNotice = useCallback((text: string, tone: MiniNotice['tone'], autoClearMs?: number) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice({ text, tone });
    if (autoClearMs && autoClearMs > 0) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice(null);
      }, autoClearMs);
    }
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    },
    []
  );

  const loadSnapshot = useCallback(async (force = false): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    try {
      const res = await api.getSnapshotConditional(force ? null : etagRef.current);
      if (seq !== loadSeqRef.current) return true;
      if (res.status === 'fresh') {
        etagRef.current = res.etag;
        setSnap(res.data);
      }
      setLoadError(false);
      setLoading(false);
      return true;
    } catch {
      if (seq !== loadSeqRef.current) return false;
      setLoadError(true);
      setLoading(false);
      return false;
    }
  }, []);

  useEffect(() => {
    applyMiniTheme();
    document.documentElement.dataset.miniFloat = 'true';
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onTheme = () => applyMiniTheme();
    mq.addEventListener('change', onTheme);
    window.addEventListener('storage', onTheme);
    void loadSnapshot(true);
    return () => {
      mq.removeEventListener('change', onTheme);
      window.removeEventListener('storage', onTheme);
      delete document.documentElement.dataset.miniFloat;
    };
  }, [loadSnapshot]);

  // Live WS sync with real stability-gated backoff and reconnect catch-up
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let stableTimer: number | null = null;
    let attempt = 0;
    let hadDisconnected = false;

    const clearStable = () => {
      if (stableTimer !== null) {
        window.clearTimeout(stableTimer);
        stableTimer = null;
      }
    };

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/api/v1/ws`);
      ws.onopen = () => {
        clearStable();
        // Local desktop bridge upgrades before dialing upstream (15s cap). Probe upstream with ping/pong
        // and only fall back to a >15s stability timer if the server never responds to ping.
        try {
          ws?.send('ping');
        } catch {
          // ignore
        }
        stableTimer = window.setTimeout(() => {
          stableTimer = null;
          attempt = 0;
          if (hadDisconnected) {
            hadDisconnected = false;
            void loadSnapshot(false);
          }
        }, 18_000);
      };
      ws.onmessage = (ev) => {
        clearStable();
        attempt = 0;
        const missed = hadDisconnected;
        hadDisconnected = false;
        const isPong = ev.data === 'pong' || (typeof ev.data === 'string' && ev.data.includes('"type":"pong"'));
        if (isPong) {
          if (missed) void loadSnapshot(true);
          return;
        }
        void loadSnapshot(missed);
      };
      ws.onclose = () => {
        clearStable();
        if (closed) return;
        hadDisconnected = true;
        const delay = Math.min(30_000, 1500 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        retryTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    const poll = window.setInterval(() => void loadSnapshot(false), 60_000);
    return () => {
      closed = true;
      clearStable();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      window.clearInterval(poll);
      ws?.close();
    };
  }, [loadSnapshot]);

  useEffect(() => {
    if (captureOpen && !collapsed) {
      inputRef.current?.focus();
    }
  }, [captureOpen, collapsed]);

  const items = useMemo<FolioItem[]>(() => {
    if (!snap) return [];
    const seen = new Set<string>();
    const combined = [...(snap.todayItems ?? []), ...(snap.dueTodayItems ?? [])].filter((it) => {
      if (CLOSED_STATUSES.has(it.status) || seen.has(it.id)) return false;
      seen.add(it.id);
      return true;
    });
    combined.sort((a, b) => {
      const rank = (x: FolioItem) => (x.horizon === 'now' ? 0 : x.remindTier === 'alarm' ? 1 : 2);
      return rank(a) - rank(b);
    });
    return combined;
  }, [snap]);

  const zone = snap?.settings.timezone ?? '';
  const visibleItems = items.slice(0, 5);
  const topItem = visibleItems[0] ?? null;
  const pillItem = visibleItems.find((x) => x.visibility !== 'private') ?? topItem;

  const toggleCollapse = async () => {
    const next = !collapsed;
    setCollapsed(next);
    if (next) setCaptureOpen(false);
    const ok = await desktopAction('/_desktop/float/collapse', { collapsed: next });
    if (!ok) {
      setCollapsed(!next);
      showNotice('窗口折叠同步失败', 'error', 3000);
      return;
    }
    try {
      window.history.replaceState(null, '', next ? '/?mini=1&collapsed=1' : '/?mini=1');
    } catch {
      // ignore
    }
  };

  const handleComplete = async (item: FolioItem) => {
    if (completingIds.has(item.id)) return;
    const wasInToday = snap?.todayItems.some((x) => x.id === item.id) ?? false;
    const wasInDue = snap?.dueTodayItems.some((x) => x.id === item.id) ?? false;
    setCompletingIds((prev) => new Set(prev).add(item.id));
    setSnap((curr) =>
      curr
        ? {
            ...curr,
            todayItems: curr.todayItems.filter((x) => x.id !== item.id),
            dueTodayItems: curr.dueTodayItems.filter((x) => x.id !== item.id),
          }
        : curr
    );
    try {
      await api.updateItem(item.id, { status: 'done' }, item.etag);
      etagRef.current = null;
      void loadSnapshot(true);
    } catch {
      // Always bust ETag and restore locally so an offline check-off never hides an unfinished task.
      etagRef.current = null;
      setSnap((curr) => {
        if (!curr) return curr;
        const todayItems =
          wasInToday && !curr.todayItems.some((x) => x.id === item.id)
            ? [item, ...curr.todayItems]
            : curr.todayItems;
        const dueTodayItems =
          wasInDue && !curr.dueTodayItems.some((x) => x.id === item.id)
            ? [item, ...curr.dueTodayItems]
            : curr.dueTodayItems;
        return { ...curr, todayItems, dueTodayItems };
      });
      showNotice('保存失败，已还原', 'error', 3500);
      void loadSnapshot(true);
    } finally {
      setCompletingIds((prev) => {
        const copy = new Set(prev);
        copy.delete(item.id);
        return copy;
      });
    }
  };

  const handleCaptureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawText = draft.trim();
    if (!rawText || capturing) return;
    const idempotencyKey =
      pendingCaptureRef.current?.text === rawText
        ? pendingCaptureRef.current.key
        : makeIdempotencyKey();
    pendingCaptureRef.current = { text: rawText, key: idempotencyKey };
    setCapturing(true);
    showNotice('正在保存…', 'muted');
    try {
      await api.appendCapture({
        rawText,
        kind: 'text',
        sourceChannel: 'desktop_float',
        idempotencyKey,
      });
      pendingCaptureRef.current = null;
      setDraft((curr) => (curr.trim() === rawText ? '' : curr));
      showNotice('已记入收件箱', 'ok', 1800);
      etagRef.current = null;
      void loadSnapshot(true);
    } catch {
      showNotice('保存失败，回车可重试', 'error', 4000);
    } finally {
      setCapturing(false);
    }
  };

  const handleBarMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input')) return;
    void desktopAction('/_desktop/float/drag');
  };

  return (
    <div className="mini-float-shell" data-collapsed={collapsed ? 'true' : undefined}>
      <header className="mini-float-head" onMouseDown={handleBarMouseDown}>
        <div className="mini-float-brand">
          <span className="mini-float-dot" data-active={topItem?.horizon === 'now' ? 'true' : undefined} aria-hidden="true" />
          {collapsed && notice?.tone === 'error' ? (
            <span className="mini-float-pill-title mini-float-pill-error" role="status">
              <span className="mini-float-pill-text">{notice.text}</span>
            </span>
          ) : collapsed && pillItem ? (
            <span className="mini-float-pill-title">
              {pillItem.visibility === 'private' ? (
                <>
                  <Lock size={11} strokeWidth={2} className="mini-float-lock" aria-hidden="true" />
                  <span className="mini-float-pill-text">私密事项</span>
                </>
              ) : (
                <span className="mini-float-pill-text">{pillItem.title}</span>
              )}
            </span>
          ) : (
            <span className="mini-float-label">今日</span>
          )}
          <span className="mini-float-count mono">
            {items.length}/{snap?.settings.todayCapacityLimit ?? 5}
          </span>
        </div>

        <div className="mini-float-actions">
          {!collapsed && (
            <button
              type="button"
              className="mini-icon-btn"
              aria-label="快速记一条"
              title="快速记一条"
              data-active={captureOpen ? 'true' : undefined}
              onClick={() => setCaptureOpen((v) => !v)}
            >
              <Plus size={13} strokeWidth={2} />
            </button>
          )}
          <button
            type="button"
            className="mini-icon-btn"
            aria-label={collapsed ? '展开浮窗' : '折叠浮窗'}
            title={collapsed ? '展开' : '折叠'}
            onClick={() => void toggleCollapse()}
          >
            {collapsed ? <ChevronDown size={13} strokeWidth={2} /> : <ChevronUp size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            className="mini-icon-btn"
            aria-label="打开主窗口"
            title="打开主窗口"
            onClick={() => void desktopAction('/_desktop/float/open-main')}
          >
            <ArrowUpRight size={13} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="mini-icon-btn"
            aria-label="隐藏浮窗"
            title="隐藏浮窗"
            onClick={() => void desktopAction('/_desktop/float/hide')}
          >
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      </header>

      {!collapsed && (
        <>
          <div className="mini-float-list" role="list">
            {loading && !snap ? (
              <div className="mini-float-empty">加载中…</div>
            ) : loadError && !snap ? (
              <div className="mini-float-empty">
                <span>无法连接服务器</span>
                <button
                  type="button"
                  className="mini-float-retry-btn"
                  onClick={() => void loadSnapshot(true)}
                >
                  重试
                </button>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="mini-float-empty">今天没有待处理事项</div>
            ) : (
              visibleItems.map((it) => {
                const remClock = it.remindAt ? formatClock(it.remindAt, zone) : '';
                const past = isPastInstant(it.remindAt);
                const isAlarm = it.remindTier === 'alarm';
                const isPassive = it.remindTier === 'passive';
                const isPrivate = it.visibility === 'private';
                return (
                  <div key={it.id} className="mini-float-row" role="listitem">
                    <InkCheck
                      checked={completingIds.has(it.id)}
                      horizon={it.horizon}
                      label={`完成 ${it.title}`}
                      onToggle={(e) => {
                        e.stopPropagation();
                        void handleComplete(it);
                      }}
                    />
                    <button
                      type="button"
                      className="mini-float-row-btn"
                      onClick={() => void desktopAction('/_desktop/float/open-main')}
                    >
                      <span className="mini-float-row-title-wrap">
                        {isPrivate && (
                          <Lock
                            size={11}
                            strokeWidth={2}
                            className="mini-float-lock"
                            aria-label="私密事项"
                          />
                        )}
                        <span className="mini-float-row-title">{it.title}</span>
                      </span>
                      {it.firstStep && it.horizon === 'now' && (
                        <span className="mini-float-row-step">{it.firstStep}</span>
                      )}
                    </button>
                    {remClock && (
                      <span
                        className="mini-float-time mono"
                        data-past={past ? 'true' : undefined}
                        data-alarm={isAlarm ? 'true' : undefined}
                        data-passive={isPassive ? 'true' : undefined}
                      >
                        {isAlarm ? (
                          <AlarmClock size={10.5} strokeWidth={2} />
                        ) : isPassive ? (
                          <BellOff size={10.5} strokeWidth={1.9} />
                        ) : (
                          <Bell size={10.5} strokeWidth={1.9} />
                        )}
                        <span>{remClock}</span>
                      </span>
                    )}
                  </div>
                );
              })
            )}
            {items.length > visibleItems.length && (
              <button
                type="button"
                className="mini-float-more"
                onClick={() => void desktopAction('/_desktop/float/open-main')}
              >
                还有 {items.length - visibleItems.length} 项
              </button>
            )}
          </div>

          {notice && !captureOpen && (
            <div className="mini-float-notice" data-tone={notice.tone} role="status">
              {notice.text}
            </div>
          )}

          {captureOpen && (
            <form className="mini-float-capture" onSubmit={(e) => void handleCaptureSubmit(e)}>
              <input
                ref={inputRef}
                type="text"
                className="mini-float-input"
                value={draft}
                disabled={capturing}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Escape') setCaptureOpen(false);
                }}
                placeholder="记进收件箱，回车保存…"
              />
              {notice && (
                <span className="mini-float-status" data-tone={notice.tone} role="status">
                  {notice.text}
                </span>
              )}
            </form>
          )}
        </>
      )}
    </div>
  );
}
