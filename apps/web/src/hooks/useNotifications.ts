import { useEffect, useRef } from 'react';
import { api } from '../lib/api';
import { speakWithBrowserSpeech } from '../lib/media';
import type { ExtensionsConfigView, FolioItem } from '../lib/types';

const CLOSED = new Set(['done', 'wont_do', 'archived']);
const NOTIFIED_KEY = 'folio-notified-ids-v1';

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

export async function speakShortNotice(text: string): Promise<void> {
  try {
    const res = await api.synthesizeSpeech({ mode: 'custom', text });
    if (res.kind === 'browser') {
      speakWithBrowserSpeech(res.text);
      return;
    }
    const url = URL.createObjectURL(res.blob);
    const audio = new Audio(url);
    audio.addEventListener('ended', () => URL.revokeObjectURL(url));
    audio.addEventListener('error', () => URL.revokeObjectURL(url));
    await audio.play();
  } catch {
    speakWithBrowserSpeech(text);
  }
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

export function useReminderNotifications(opts: {
  items: FolioItem[];
  extCfg: ExtensionsConfigView | null;
  onToast: (label: string, sub?: string) => void;
}) {
  const { items, extCfg, onToast } = opts;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const extRef = useRef(extCfg);
  extRef.current = extCfg;

  useEffect(() => {
    const check = () => {
      const cfg = extRef.current;
      if (cfg && !cfg.notificationsEnabled) return;
      const now = Date.now();
      const leadMs = Math.max(0, (cfg?.reminderLeadMin ?? 10) * 60_000);
      const seen = readNotifiedMap();
      let changed = false;

      for (const it of itemsRef.current) {
        if (CLOSED.has(it.status)) continue;
        const targetIso = it.remindAt || it.hardDeadlineAt;
        if (!targetIso) continue;
        const ts = Date.parse(targetIso);
        if (!Number.isFinite(ts)) continue;
        const diff = ts - now;
        // Fire within [leadMs ahead .. 5 min past]
        if (diff <= leadMs && diff >= -5 * 60_000) {
          const key = `${it.id}:${targetIso}`;
          if (seen[key]) continue;
          seen[key] = now;
          changed = true;

          const safeTitle = it.visibility === 'private' ? '有一项私密提醒到了时间' : it.title;
          const label = it.remindAt ? '提醒到了' : '临近截止';
          onToast(label, safeTitle);
          fireDesktopNotification(`Folio · ${label}`, safeTitle);

          if (cfg?.autoSpeakReminders && it.visibility !== 'private') {
            void speakShortNotice(`${label}：${it.title}`);
          }
        }
      }
      if (changed) writeNotifiedMap(seen);
    };

    check();
    const id = setInterval(check, 30_000);
    return () => clearInterval(id);
  }, [onToast]);
}
