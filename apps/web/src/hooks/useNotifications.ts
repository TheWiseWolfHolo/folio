import { useEffect, useRef } from 'react';
import type { FolioItem } from '../lib/types';

const CLOSED = new Set(['done', 'wont_do', 'archived']);
const NOTIFIED_KEY = 'folio-notified-ids-v1';
const NOTIF_PREF_KEY = 'folio-desktop-notifs-v1';

export function readNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(NOTIF_PREF_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeNotificationsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(NOTIF_PREF_KEY, enabled ? '1' : '0');
  } catch {}
}

function readNotifiedMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(NOTIFIED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const cutoff = Date.now() - 24 * 60 * 60_000;
    const clean: Record<string, number> = {};
    for (const [k, ts] of Object.entries(parsed)) {
      if (typeof ts === 'number' && ts > cutoff) clean[k] = ts;
    }
    return clean;
  } catch {
    return {};
  }
}

function writeNotifiedMap(map: Record<string, number>) {
  try {
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(map));
  } catch {}
}

export function fireDesktopNotification(title: string, body: string): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    new Notification(title, {
      body,
      icon: '/icon-192.png',
      silent: false,
    });
  } catch {
    // ignore browser restriction
  }
}

/**
 * Fires browser notifications ONLY for explicit `remindAt` timestamps at exact due time
 * (never triggers premature 10-min spoofs or UTC-midnight date-only `hardDeadlineAt` false alarms).
 */
export function useReminderNotifications(opts: {
  items: FolioItem[];
  enabled: boolean;
  onToast: (label: string, sub?: string) => void;
}) {
  const { items, enabled, onToast } = opts;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    const check = () => {
      if (!enabledRef.current) return;
      const now = Date.now();
      const seen = readNotifiedMap();
      let changed = false;

      for (const it of itemsRef.current) {
        if (CLOSED.has(it.status)) continue;
        if (!it.remindAt) continue;
        if (it.remindTier === 'passive') continue;
        const ts = Date.parse(it.remindAt);
        if (!Number.isFinite(ts)) continue;
        const diff = ts - now;
        // Fire only when actually due (within 15s ahead .. 5 min past)
        if (diff <= 15_000 && diff >= -5 * 60_000) {
          const key = `${it.id}:${it.remindAt}`;
          if (seen[key]) continue;
          seen[key] = now;
          changed = true;

          const isAlarm = it.remindTier === 'alarm';
          const safeTitle =
            it.visibility === 'private'
              ? isAlarm
                ? '有一项私密强提醒到了时间'
                : '有一项私密提醒到了时间'
              : it.title;
          onToast(isAlarm ? '闹钟提醒' : '提醒到了', safeTitle);
          fireDesktopNotification(isAlarm ? 'Folio · 闹钟提醒' : 'Folio · 提醒到了', safeTitle);
        }
      }
      if (changed) writeNotifiedMap(seen);
    };

    check();
    const id = setInterval(check, 15_000);
    return () => clearInterval(id);
  }, [onToast]);
}
