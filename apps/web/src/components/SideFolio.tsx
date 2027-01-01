import React, { useEffect, useRef, useState } from 'react';
import { Archive, Bell, Calendar, Check, ChevronDown, Lock, Plus, Quote, Repeat, RotateCcw, Tag, X } from 'lucide-react';
import { daysInMonth, deadlineDay, isRenewable, periodDay } from '../lib/dates';
import {
  displayListName,
  formatLocalDate,
  formatRecurrenceRule,
  formatRemindBadge,
  isPastInstant,
  KIND_LABELS,
} from '../lib/format';
import { useWorkspace } from '../lib/workspace';
import { AttachmentStrip } from './AttachmentStrip';
import { BillingSection } from './BillingSection';
import { InkCheck } from './InkCheck';
import { LiquidSurface } from './LiquidSurface';
import { ListGlyph } from './ListGlyph';
import { SafeMarkdownNotes } from './SafeMarkdownNotes';
import type {
  AttachmentRecord,
  EnergyLevel,
  FolioItem,
  Horizon,
  ListBucket,
  PushStatusResponse,
  RawCapture,
  ReminderDeliverySummary,
  RemindTier,
} from '../lib/types';

interface SideFolioProps {
  item: FolioItem;
  sourceCapture: RawCapture | null;
  lists: ListBucket[];
  attachments?: AttachmentRecord[];
  reminderDelivery?: ReminderDeliverySummary | null;
  pushStatus?: PushStatusResponse | null;
  dayStartTime?: string;
  eveningTime?: string;
  flushRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  onClose: () => void;
  /** Offered a click that landed outside the panel. Returns true when it switched to another item. */
  onOutsideClick?: (x: number, y: number) => boolean;
  onUpdate: (itemId: string, patch: Record<string, unknown>, etag: string) => Promise<FolioItem | null>;
  onSnoozeReminder?: (
    itemId: string,
    body: { preset: '15m' | '1h' | 'tonight' | 'next_start' | 'tomorrow_9am' } | { remindAt: string }
  ) => Promise<FolioItem | null>;
  /** Opens the next-date sheet. Unsaved edits are flushed by the parent first. */
  onRenew: () => void;
  /** Card names already in use, offered as shortcuts. */
  paymentAliases: string[];
  onAddStep: (itemId: string, title: string, isStarter?: boolean) => Promise<void>;
  onToggleStep: (
    itemId: string,
    stepId: string,
    patch: { isDone?: boolean; acceptanceState?: 'accepted' | 'dismissed' }
  ) => Promise<void>;
  onOpenCapture?: (captureId: string) => void;
  onAttachmentsChanged?: () => Promise<void>;
  onNotify?: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError?: (err: unknown) => void;
}

type RecurrenceKind = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'every_months' | 'yearly' | 'after_done';

const HORIZON_OPTIONS: Array<{ value: Horizon; label: string }> = [
  { value: 'now', label: '现在' },
  { value: 'today', label: '今日' },
  { value: 'evening', label: '今晚' },
  { value: 'soon', label: '近期' },
  { value: 'someday', label: '以后' },
  { value: 'vault', label: '资料库' },
];

export function SideFolio({
  item,
  sourceCapture,
  lists,
  attachments = [],
  reminderDelivery = null,
  pushStatus = null,
  dayStartTime = '11:00',
  eveningTime = '21:00',
  flushRef,
  onClose,
  onOutsideClick,
  onUpdate,
  onSnoozeReminder,
  onRenew,
  paymentAliases,
  onAddStep,
  onToggleStep,
  onOpenCapture,
  onAttachmentsChanged,
  onNotify,
  onError,
}: SideFolioProps) {
  const { today, zone } = useWorkspace();
  const [title, setTitle] = useState(item.title);
  const [bodyMd, setBodyMd] = useState(item.bodyMd);
  const [firstStep, setFirstStep] = useState(item.firstStep ?? '');
  const [effortInput, setEffortInput] = useState(item.effortMin != null ? String(item.effortMin) : '');
  const [newStep, setNewStep] = useState('');
  const [newTag, setNewTag] = useState('');
  const [wontDoInput, setWontDoInput] = useState('');
  const [showWontDo, setShowWontDo] = useState(false);
  const [remindPickerOpen, setRemindPickerOpen] = useState(false);
  const [customRemindDate, setCustomRemindDate] = useState('');
  const [customRemindTime, setCustomRemindTime] = useState('09:00');
  const [remindBusy, setRemindBusy] = useState(false);
  const [recPickerOpen, setRecPickerOpen] = useState(false);
  const [recKind, setRecKind] = useState<RecurrenceKind>('none');
  const [recWeekdays, setRecWeekdays] = useState<number[]>([1]);
  const [recMonthDay, setRecMonthDay] = useState('1');
  const [recAfterDays, setRecAfterDays] = useState('3');
  const [recInterval, setRecInterval] = useState(3);
  const [recYearMonth, setRecYearMonth] = useState('1');

  const etagRef = useRef(item.etag);
  const focusedFieldRef = useRef<string | null>(null);
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const failedFieldsRef = useRef<Set<string>>(new Set());
  const inFlightFieldsRef = useRef<Map<string, { count: number; value: unknown }>>(new Map());
  const fieldEditSeqRef = useRef<Map<string, number>>(new Map());
  const pendingTasksRef = useRef<Set<Promise<boolean>>>(new Set());
  const prevItemIdRef = useRef(item.id);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const markFieldDirty = (field: string) => {
    dirtyFieldsRef.current.add(field);
    failedFieldsRef.current.delete(field);
    fieldEditSeqRef.current.set(field, (fieldEditSeqRef.current.get(field) ?? 0) + 1);
  };

  const isFieldInFlightWithValue = (field: string, desiredValue: unknown) => {
    const entry = inFlightFieldsRef.current.get(field);
    return Boolean(entry && entry.count > 0 && entry.value === desiredValue);
  };

  useEffect(() => {
    etagRef.current = item.etag;
    const switchedItem = prevItemIdRef.current !== item.id;
    prevItemIdRef.current = item.id;

    if (switchedItem) {
      dirtyFieldsRef.current.clear();
      failedFieldsRef.current.clear();
      inFlightFieldsRef.current.clear();
      fieldEditSeqRef.current.clear();
      focusedFieldRef.current = null;
      scrollRef.current?.scrollTo({ top: 0 });
      setTitle(item.title);
      setBodyMd(item.bodyMd);
      setFirstStep(item.firstStep ?? '');
      setEffortInput(item.effortMin != null ? String(item.effortMin) : '');
      setNewStep('');
      setNewTag('');
      setShowWontDo(false);
      setWontDoInput('');
      setRemindPickerOpen(false);
      setRecPickerOpen(false);
      return;
    }

    if (!dirtyFieldsRef.current.has('title') && focusedFieldRef.current !== 'title') setTitle(item.title);
    if (!dirtyFieldsRef.current.has('bodyMd') && focusedFieldRef.current !== 'bodyMd') setBodyMd(item.bodyMd);
    if (!dirtyFieldsRef.current.has('firstStep') && focusedFieldRef.current !== 'firstStep') {
      setFirstStep(item.firstStep ?? '');
    }
    if (!dirtyFieldsRef.current.has('effortMin') && focusedFieldRef.current !== 'effortMin') {
      setEffortInput(item.effortMin != null ? String(item.effortMin) : '');
    }
  }, [item.id, item.version, item.etag, item.title, item.bodyMd, item.firstStep, item.effortMin]);

  function enqueuePatch(patch: Record<string, unknown>, clearedFields: string[] = []): Promise<boolean> {
    const targetItemId = item.id;
    const capturedSeq = new Map<string, number>();
    for (const f of clearedFields) {
      capturedSeq.set(f, fieldEditSeqRef.current.get(f) ?? 0);
      const prev = inFlightFieldsRef.current.get(f);
      inFlightFieldsRef.current.set(f, { count: (prev?.count ?? 0) + 1, value: patch[f] });
    }
    const markFailed = () => {
      if (prevItemIdRef.current !== targetItemId) return;
      for (const f of clearedFields) {
        if ((fieldEditSeqRef.current.get(f) ?? 0) === capturedSeq.get(f)) {
          failedFieldsRef.current.add(f);
        }
      }
    };
    const task: Promise<boolean> = queueRef.current.then(async () => {
      try {
        const updated = await onUpdate(targetItemId, patch, etagRef.current);
        if (updated) {
          if (prevItemIdRef.current === targetItemId) {
            etagRef.current = updated.etag;
            for (const f of clearedFields) {
              if ((fieldEditSeqRef.current.get(f) ?? 0) === capturedSeq.get(f)) {
                dirtyFieldsRef.current.delete(f);
                failedFieldsRef.current.delete(f);
              }
            }
          }
          return true;
        }
        markFailed();
        return false;
      } catch {
        markFailed();
        return false;
      } finally {
        if (prevItemIdRef.current === targetItemId) {
          for (const f of clearedFields) {
            const cur = inFlightFieldsRef.current.get(f);
            if (!cur || cur.count <= 1) {
              inFlightFieldsRef.current.delete(f);
            } else {
              inFlightFieldsRef.current.set(f, { count: cur.count - 1, value: cur.value });
            }
          }
        }
        pendingTasksRef.current.delete(task);
      }
    });
    pendingTasksRef.current.add(task);
    queueRef.current = task.catch(() => false);
    return task;
  }

  async function flushAllDirty(): Promise<boolean> {
    const patch: Record<string, unknown> = {};
    const fields: string[] = [];
    let blockedByPriorFailure = false;

    const cleanTitle = title.trim();
    if (dirtyFieldsRef.current.has('title')) {
      if (cleanTitle && cleanTitle !== item.title) {
        if (failedFieldsRef.current.has('title')) {
          blockedByPriorFailure = true;
        } else if (!isFieldInFlightWithValue('title', cleanTitle)) {
          patch.title = cleanTitle;
          fields.push('title');
        }
      } else {
        dirtyFieldsRef.current.delete('title');
        failedFieldsRef.current.delete('title');
      }
    }

    if (dirtyFieldsRef.current.has('bodyMd')) {
      if (bodyMd !== item.bodyMd) {
        if (failedFieldsRef.current.has('bodyMd')) {
          blockedByPriorFailure = true;
        } else if (!isFieldInFlightWithValue('bodyMd', bodyMd)) {
          patch.bodyMd = bodyMd;
          fields.push('bodyMd');
        }
      } else {
        dirtyFieldsRef.current.delete('bodyMd');
        failedFieldsRef.current.delete('bodyMd');
      }
    }

    const cleanFirst = firstStep.trim() || null;
    if (dirtyFieldsRef.current.has('firstStep')) {
      if (cleanFirst !== (item.firstStep ?? null)) {
        if (failedFieldsRef.current.has('firstStep')) {
          blockedByPriorFailure = true;
        } else if (!isFieldInFlightWithValue('firstStep', cleanFirst)) {
          patch.firstStep = cleanFirst;
          fields.push('firstStep');
        }
      } else {
        dirtyFieldsRef.current.delete('firstStep');
        failedFieldsRef.current.delete('firstStep');
      }
    }

    if (dirtyFieldsRef.current.has('effortMin')) {
      const parsed = effortInput.trim() ? Number(effortInput.trim()) : null;
      const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 1 && parsed <= 600);
      if (valid && parsed !== item.effortMin) {
        if (failedFieldsRef.current.has('effortMin')) {
          blockedByPriorFailure = true;
        } else if (!isFieldInFlightWithValue('effortMin', parsed)) {
          patch.effortMin = parsed;
          fields.push('effortMin');
        }
      } else {
        dirtyFieldsRef.current.delete('effortMin');
        failedFieldsRef.current.delete('effortMin');
      }
    }

    if (!blockedByPriorFailure && Object.keys(patch).length > 0) {
      void enqueuePatch(patch, fields);
    }

    let allOk = !blockedByPriorFailure;
    while (pendingTasksRef.current.size > 0) {
      const batch = Array.from(pendingTasksRef.current);
      const results = await Promise.all(batch);
      if (!results.every(Boolean)) allOk = false;
    }
    return allOk && failedFieldsRef.current.size === 0;
  }

  const flushLatestRef = useRef<() => Promise<boolean>>(flushAllDirty);
  flushLatestRef.current = flushAllDirty;

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = () => flushLatestRef.current();
    return () => {
      flushRef.current = null;
    };
  }, [flushRef]);

  async function handleSafeClose() {
    if (flushRef) {
      onClose();
      return;
    }
    const ok = await flushAllDirty();
    if (ok) onClose();
  }

  async function submitNewStep(e: React.FormEvent) {
    e.preventDefault();
    const clean = newStep.trim();
    if (!clean) return;
    await onAddStep(item.id, clean, (item.steps ?? []).length === 0);
    setNewStep('');
  }

  async function handleAddTag(e: React.FormEvent) {
    e.preventDefault();
    const clean = newTag.trim().replace(/^#/, '');
    if (!clean) return;
    if (!item.tags.includes(clean)) {
      await enqueuePatch({ tags: [...item.tags, clean] });
    }
    setNewTag('');
  }

  async function handleRemoveTag(tagToRemove: string) {
    await enqueuePatch({ tags: item.tags.filter((t) => t !== tagToRemove) });
  }

  const isClosed = item.status === 'done' || item.status === 'wont_do' || item.status === 'archived';
  const activeSteps = (item.steps ?? []).filter((s) => s.acceptanceState !== 'dismissed');

  function openRemindPicker() {
    if (remindPickerOpen) {
      setRemindPickerOpen(false);
      return;
    }
    const base = item.remindAt ? new Date(item.remindAt) : new Date(Date.now() + 60 * 60_000);
    const valid = Number.isNaN(base.getTime()) ? new Date(Date.now() + 60 * 60_000) : base;
    const yyyy = valid.getFullYear();
    const mm = String(valid.getMonth() + 1).padStart(2, '0');
    const dd = String(valid.getDate()).padStart(2, '0');
    const hh = String(valid.getHours()).padStart(2, '0');
    const mi = String(valid.getMinutes()).padStart(2, '0');
    setCustomRemindDate(`${yyyy}-${mm}-${dd}`);
    setCustomRemindTime(`${hh}:${mi}`);
    setRemindPickerOpen(true);
  }

  async function applyRemindPreset(preset: '15m' | '1h' | 'tonight' | 'next_start' | 'tomorrow_9am') {
    if (!onSnoozeReminder) return;
    setRemindBusy(true);
    try {
      const updated = await onSnoozeReminder(item.id, { preset });
      if (updated) {
        etagRef.current = updated.etag;
        setRemindPickerOpen(false);
      }
    } finally {
      setRemindBusy(false);
    }
  }

  async function applyCustomRemind(e: React.FormEvent) {
    e.preventDefault();
    if (!customRemindDate || !customRemindTime) return;
    const parsed = new Date(`${customRemindDate}T${customRemindTime}:00`);
    if (Number.isNaN(parsed.getTime())) {
      onNotify?.('请选择有效的日期与时间', undefined, 'signal');
      return;
    }
    setRemindBusy(true);
    try {
      const iso = parsed.toISOString();
      if (onSnoozeReminder) {
        const updated = await onSnoozeReminder(item.id, { remindAt: iso });
        if (updated) {
          etagRef.current = updated.etag;
          setRemindPickerOpen(false);
        }
      } else {
        const ok = await enqueuePatch({ remindAt: iso });
        if (ok) setRemindPickerOpen(false);
      }
    } finally {
      setRemindBusy(false);
    }
  }

  function openRecPicker() {
    if (recPickerOpen) {
      setRecPickerOpen(false);
      return;
    }
    const r = item.recurrenceRule ?? '';
    // A fresh calendar rule starts from the day this item already points at.
    const start = periodDay(item, today, zone);
    setRecMonthDay(String(Number(start.slice(8, 10))));
    setRecYearMonth(String(Number(start.slice(5, 7))));
    if (!r) {
      setRecKind('none');
    } else if (r === 'daily') {
      setRecKind('daily');
    } else if (r === 'weekdays') {
      setRecKind('weekdays');
    } else if (r.startsWith('weekly:')) {
      setRecKind('weekly');
      const nums = r
        .slice(7)
        .split(',')
        .map(Number)
        .filter((n) => n >= 1 && n <= 7);
      setRecWeekdays(nums.length > 0 ? nums : [1]);
    } else if (r.startsWith('monthly:')) {
      setRecKind('monthly');
      setRecMonthDay(String(Math.min(31, Math.max(1, Number(r.slice(8)) || 1))));
    } else if (r.startsWith('every_months:')) {
      const [, interval, day] = r.split(':');
      setRecKind('every_months');
      setRecInterval(Number(interval));
      setRecMonthDay(day!);
    } else if (r.startsWith('yearly:')) {
      setRecKind('yearly');
      setRecYearMonth(String(Number(r.slice(7, 9))));
      setRecMonthDay(String(Number(r.slice(10))));
    } else if (r.startsWith('after_done:')) {
      setRecKind('after_done');
      setRecAfterDays(String(Math.min(365, Math.max(1, Number(r.slice(11)) || 3))));
    } else {
      setRecKind('none');
    }
    setRecPickerOpen(true);
  }

  async function saveRecurrence(nextRule: string | null) {
    const ok = await enqueuePatch({ recurrenceRule: nextRule });
    if (ok) setRecPickerOpen(false);
  }

  function saveYearly() {
    const month = Number(recYearMonth);
    const day = Number(recMonthDay);
    // February 29 is a valid yearly day. Common years fall back to the 28th.
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(2024, month)) {
      onNotify?.('这个日期不存在', '检查一下月份和日子', 'signal');
      return;
    }
    void saveRecurrence(`yearly:${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
  }

  const renewable = !isClosed && isRenewable(item);
  const deadline = deadlineDay(item.hardDeadlineAt, zone);
  const remindPast = !isClosed && isPastInstant(item.remindAt);
  const remindLabel = formatRemindBadge(item.remindAt, zone, today);
  const remindTier: RemindTier = item.remindTier ?? 'standard';
  const remindAssurance = (() => {
    if (!item.remindAt || isClosed) return null;
    if (remindTier === 'passive') {
      if (remindPast) return { text: '已到点', tone: 'muted' as const };
      return {
        text: reminderDelivery?.iosScheduled ? '静默 · 已排进手机通知中心' : '静默 · 仅在 iPhone 通知中心留记录',
        tone: 'muted' as const,
      };
    }
    const prefix = remindTier === 'alarm' ? '闹钟 · ' : '';
    if (reminderDelivery?.telegramState === 'failed') {
      return { text: `${prefix}${remindPast ? '已到点，' : ''}Telegram 发送失败`, tone: 'danger' as const };
    }
    if (reminderDelivery?.telegramState === 'sent') {
      return { text: `${prefix}${remindPast ? '已到点，' : ''}已通过 Telegram 提醒`, tone: 'sage' as const };
    }
    if (remindPast) return { text: `${prefix}已到点`, tone: 'due' as const };
    if (reminderDelivery?.iosScheduled) {
      const hasTg = Boolean(pushStatus?.telegramConfigured && pushStatus?.telegramChatBound);
      return {
        text: remindTier === 'alarm' && hasTg ? 'iPhone 闹钟已排好 · 15 分钟未处理再补推' : '手机已排好',
        tone: 'sage' as const,
      };
    }
    if (pushStatus?.telegramConfigured && pushStatus?.telegramChatBound) {
      return { text: `${prefix}Telegram 到点提醒`, tone: 'signal' as const };
    }
    return { text: `${prefix}仅网页打开时提醒`, tone: 'muted' as const };
  })();
  const recurrenceLabel = formatRecurrenceRule(item.recurrenceRule);

  return (
    <>
      <div
        className="inspector-backdrop"
        aria-hidden="true"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (!onOutsideClick?.(e.clientX, e.clientY)) void handleSafeClose();
        }}
      />
      <LiquidSurface
        variant="panel"
        className="side-folio"
        role="region"
        aria-label="条目详情"
        onKeyDown={(e: React.KeyboardEvent) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            void handleSafeClose();
          }
        }}
      >
        <div className="folio-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {renewable && (
              <button type="button" className="btn-ink btn-xs" onClick={onRenew}>
                <Check size={12} strokeWidth={2} />
                <span>已续费</span>
              </button>
            )}
            <button
              type="button"
              className={isClosed || renewable ? 'btn-secondary btn-xs' : 'btn-ink btn-xs'}
              onClick={() => void enqueuePatch({ status: isClosed ? 'open' : 'done' })}
            >
              {isClosed ? <RotateCcw size={12} strokeWidth={1.9} /> : !renewable && <Check size={12} strokeWidth={2} />}
              <span>{isClosed ? '重新打开' : '完成'}</span>
            </button>

            <button
              type="button"
              className="ghost-btn"
              data-active={item.horizon === 'now' ? 'true' : undefined}
              onClick={() => void enqueuePatch({ horizon: item.horizon === 'now' ? 'today' : 'now' })}
              title={item.horizon === 'now' ? '取消进行中 (N)' : '设为现在做 (N)'}
            >
              <span
                className="folio-now-dot signal-dot"
                style={{ opacity: item.horizon === 'now' ? 1 : 0.38 }}
                aria-hidden="true"
              />
              <span>{item.horizon === 'now' ? '进行中' : '现在做'}</span>
            </button>

            {item.visibility === 'private' && (
              <span className="private-badge" title="私密条目，对 Agent 不可见">
                <Lock size={11} strokeWidth={1.8} />
                <span>私密</span>
              </span>
            )}
          </div>

          <button
            type="button"
            className="icon-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleSafeClose()}
            aria-label="关闭详情"
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>

        <div className="folio-scroll" ref={scrollRef}>
          {item.authoredBy === 'agent' && (
            <div className="agent-origin-note" title="修改后将转为你的条目">
              Agent 创建
            </div>
          )}

          <textarea
            className="folio-title-input"
            rows={Math.max(1, Math.min(5, Math.ceil(Math.max(1, title.length) / 20)))}
            value={title}
            onFocus={() => {
              focusedFieldRef.current = 'title';
            }}
            onChange={(e) => {
              markFieldDirty('title');
              setTitle(e.target.value);
            }}
            onBlur={() => {
              focusedFieldRef.current = null;
              if (!dirtyFieldsRef.current.has('title') || failedFieldsRef.current.has('title')) return;
              const clean = title.trim();
              if (clean && clean !== item.title) {
                if (!isFieldInFlightWithValue('title', clean)) {
                  void enqueuePatch({ title: clean }, ['title']);
                }
              } else {
                dirtyFieldsRef.current.delete('title');
                failedFieldsRef.current.delete('title');
              }
            }}
            style={{ color: item.authoredBy === 'agent' ? 'var(--ink-agent)' : 'var(--ink)' }}
          />

          {/* Quiet 2px-Left-Bordered First Step */}
          <div className="folio-first-step-box">
            <span className="folio-first-step-tag">第一步</span>
            <input
              type="text"
              className="folio-inline-input"
              value={firstStep}
              onFocus={() => {
                focusedFieldRef.current = 'firstStep';
              }}
              onChange={(e) => {
                markFieldDirty('firstStep');
                setFirstStep(e.target.value);
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                if (!dirtyFieldsRef.current.has('firstStep') || failedFieldsRef.current.has('firstStep')) return;
                const val = firstStep.trim() || null;
                if (val !== (item.firstStep ?? null)) {
                  if (!isFieldInFlightWithValue('firstStep', val)) {
                    void enqueuePatch({ firstStep: val }, ['firstStep']);
                  }
                } else {
                  dirtyFieldsRef.current.delete('firstStep');
                  failedFieldsRef.current.delete('firstStep');
                }
              }}
              placeholder="写下最小的一步…"
            />
          </div>

          {/* Aligned Hairline Property Table */}
          <div className="prop-table">
            <div className="prop-row">
              <span className="prop-key">时间</span>
              <div className="prop-select-wrap">
                <select
                  className="prop-select"
                  value={item.horizon}
                  onChange={(e) => void enqueuePatch({ horizon: e.target.value as Horizon })}
                >
                  {HORIZON_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} strokeWidth={1.75} className="prop-select-chevron" aria-hidden="true" />
              </div>
            </div>

            <div className="prop-row">
              <span className="prop-key">清单</span>
              <div className="prop-select-wrap prop-select-with-glyph">
                <ListGlyph list={lists.find((l) => l.slug === item.listSlug)} size={13} />
                <select
                  className="prop-select"
                  value={item.listSlug}
                  onChange={(e) => void enqueuePatch({ listSlug: e.target.value })}
                >
                  {lists
                    .filter((l) => !l.archivedAt || l.slug === item.listSlug)
                    .map((l) => (
                      <option key={l.slug} value={l.slug}>
                        {displayListName(l)}
                        {l.aiHidden ? '（私密）' : l.archivedAt ? '（已隐藏）' : ''}
                      </option>
                    ))}
                </select>
                <ChevronDown size={13} strokeWidth={1.75} className="prop-select-chevron" aria-hidden="true" />
              </div>
            </div>

            <div className="prop-row">
              <span className="prop-key">精力</span>
              <div className="prop-pills" role="group" aria-label="精力需求">
                {(
                  [
                    ['low', '低'],
                    ['medium', '中'],
                    ['high', '高'],
                  ] as const
                ).map(([lvl, label]) => (
                  <button
                    key={lvl}
                    type="button"
                    className="prop-pill"
                    aria-pressed={item.energyLevel === lvl}
                    onClick={() =>
                      void enqueuePatch({ energyLevel: item.energyLevel === lvl ? null : (lvl as EnergyLevel) })
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="prop-row">
              <span className="prop-key">耗时</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="text"
                  inputMode="numeric"
                  className="prop-input mono"
                  style={{ width: 42, paddingRight: 2 }}
                  placeholder="15"
                  value={effortInput}
                  onFocus={() => {
                    focusedFieldRef.current = 'effortMin';
                  }}
                  onChange={(e) => {
                    markFieldDirty('effortMin');
                    const clean = e.target.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 3);
                    setEffortInput(clean === '0' ? '' : clean);
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null;
                    if (!dirtyFieldsRef.current.has('effortMin') || failedFieldsRef.current.has('effortMin')) return;
                    const n = effortInput.trim() ? Number(effortInput.trim()) : null;
                    if (n !== item.effortMin && (n === null || (Number.isFinite(n) && n >= 1 && n <= 600))) {
                      if (!isFieldInFlightWithValue('effortMin', n)) {
                        void enqueuePatch({ effortMin: n }, ['effortMin']);
                      }
                    } else {
                      dirtyFieldsRef.current.delete('effortMin');
                      failedFieldsRef.current.delete('effortMin');
                    }
                  }}
                />
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>分钟</span>
              </div>
            </div>

            <div className="prop-row">
              <span className="prop-key">提醒</span>
              <div className="prop-remind-cell">
                <div className="prop-remind-head">
                  <button
                    type="button"
                    className="prop-date-trigger"
                    data-empty={!remindLabel ? 'true' : undefined}
                    onClick={openRemindPicker}
                  >
                    <Bell size={12.5} strokeWidth={1.75} style={{ color: remindPast ? 'var(--tone-amber)' : remindLabel ? 'var(--ink-2)' : 'var(--muted)', flexShrink: 0 }} />
                    <span className={remindLabel ? 'mono' : undefined}>{remindLabel ?? '未设置'}</span>
                  </button>
                  {item.remindAt && (
                    <button
                      type="button"
                      className="prop-date-clear"
                      aria-label="清除提醒时间"
                      onClick={() => {
                        setRemindPickerOpen(false);
                        void enqueuePatch({ remindAt: null });
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                {remindAssurance && (
                  <div className="remind-assurance" data-tone={remindAssurance.tone}>
                    {remindAssurance.text}
                    {item.remindOrigin === 'agent' && ' · Agent 设的'}
                    {item.visibility === 'private' && ' · 私密脱敏'}
                  </div>
                )}
              </div>
            </div>

            {(item.remindAt || remindPickerOpen) && !isClosed && (
              <div className="prop-row">
                <span className="prop-key">级别</span>
                <div className="prop-tier-cell">
                  <div className="prop-pills" role="group" aria-label="提醒级别">
                    {(
                      [
                        ['passive', '静默'],
                        ['standard', '提醒'],
                        ['alarm', '闹钟'],
                      ] as const
                    ).map(([tier, label]) => (
                      <button
                        key={tier}
                        type="button"
                        className="prop-pill"
                        data-tier={tier}
                        aria-pressed={remindTier === tier}
                        onClick={() => {
                          if (remindTier !== tier) void enqueuePatch({ remindTier: tier });
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="prop-tier-note">
                    {remindTier === 'passive'
                      ? '仅在 iPhone 通知中心留记录，不响铃、不发 Telegram'
                      : remindTier === 'alarm'
                        ? 'iPhone 到点强提醒；已绑 Telegram 时未处理会补推两次'
                        : '到点发普通通知；已绑 Telegram 时手机未接管立即发，已接管 15 分钟未处理再补推'}
                  </div>
                </div>
              </div>
            )}

            {remindPickerOpen && (
              <div className="prop-popover-panel" role="region" aria-label="快捷设定提醒">
                <div className="prop-quick-chips">
                  <button
                    type="button"
                    className="prop-pill"
                    disabled={remindBusy}
                    onClick={() => void applyRemindPreset('15m')}
                  >
                    15 分钟后
                  </button>
                  <button
                    type="button"
                    className="prop-pill"
                    disabled={remindBusy}
                    onClick={() => void applyRemindPreset('1h')}
                  >
                    1 小时后
                  </button>
                  <button
                    type="button"
                    className="prop-pill"
                    disabled={remindBusy}
                    onClick={() => void applyRemindPreset('tonight')}
                  >
                    今晚 {eveningTime}
                  </button>
                  <button
                    type="button"
                    className="prop-pill"
                    disabled={remindBusy}
                    onClick={() => void applyRemindPreset('next_start')}
                  >
                    下次开盘 {dayStartTime}
                  </button>
                </div>
                <form className="prop-custom-remind" onSubmit={(e) => void applyCustomRemind(e)}>
                  <input
                    type="date"
                    aria-label="提醒日期"
                    className="meta-input mono"
                    value={customRemindDate}
                    onChange={(e) => setCustomRemindDate(e.target.value)}
                  />
                  <input
                    type="time"
                    aria-label="提醒时间"
                    className="meta-input mono"
                    value={customRemindTime}
                    onChange={(e) => setCustomRemindTime(e.target.value)}
                  />
                  <button type="submit" className="btn-ink btn-xs" disabled={remindBusy || !customRemindDate || !customRemindTime}>
                    设定
                  </button>
                </form>
              </div>
            )}

            <div className="prop-row">
              <span className="prop-key">重复</span>
              <div className="prop-remind-cell">
                <div className="prop-remind-head">
                  <button
                    type="button"
                    className="prop-date-trigger"
                    data-empty={!recurrenceLabel ? 'true' : undefined}
                    onClick={openRecPicker}
                  >
                    <Repeat size={12.5} strokeWidth={1.75} style={{ color: recurrenceLabel ? 'var(--ink-2)' : 'var(--muted)', flexShrink: 0 }} />
                    <span>{recurrenceLabel ?? '不重复'}</span>
                  </button>
                  {item.recurrenceRule && (
                    <button
                      type="button"
                      className="prop-date-clear"
                      aria-label="取消重复"
                      onClick={() => void saveRecurrence(null)}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {recPickerOpen && (
              <div className="prop-popover-panel" role="region" aria-label="重复规则设置">
                <div className="prop-quick-chips">
                  {(
                    [
                      ['none', '不重复'],
                      ['daily', '每天'],
                      ['weekdays', '工作日'],
                      ['weekly', '每周'],
                      ['monthly', '每月'],
                      ['every_months', '每 N 月'],
                      ['yearly', '每年'],
                      ['after_done', '完成后隔 N 天'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className="prop-pill"
                      aria-pressed={recKind === k}
                      onClick={() => {
                        setRecKind(k);
                        if (k === 'none') void saveRecurrence(null);
                        else if (k === 'daily') void saveRecurrence('daily');
                        else if (k === 'weekdays') void saveRecurrence('weekdays');
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                {recKind === 'weekly' && (
                  <div className="rec-detail-row">
                    <div className="prop-quick-chips">
                      {[
                        [1, '一'],
                        [2, '二'],
                        [3, '三'],
                        [4, '四'],
                        [5, '五'],
                        [6, '六'],
                        [7, '日'],
                      ].map(([d, label]) => {
                        const dayNum = d as number;
                        const active = recWeekdays.includes(dayNum);
                        return (
                          <button
                            key={dayNum}
                            type="button"
                            className="prop-pill"
                            aria-pressed={active}
                            onClick={() => {
                              const next = active
                                ? recWeekdays.filter((x) => x !== dayNum)
                                : [...recWeekdays, dayNum].sort((a, b) => a - b);
                              if (next.length > 0) setRecWeekdays(next);
                            }}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      className="btn-ink btn-xs"
                      onClick={() => void saveRecurrence(`weekly:${[...recWeekdays].sort((a, b) => a - b).join(',')}`)}
                    >
                      保存
                    </button>
                  </div>
                )}

                {recKind === 'monthly' && (
                  <div className="rec-detail-row">
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>每月第</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      className="meta-input mono"
                      style={{ width: 52 }}
                      value={recMonthDay}
                      onChange={(e) => {
                        const v = e.target.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 2);
                        setRecMonthDay(v === '0' ? '' : v);
                      }}
                    />
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>日</span>
                    <button
                      type="button"
                      className="btn-ink btn-xs"
                      onClick={() => {
                        const n = Math.min(31, Math.max(1, Number(recMonthDay) || 1));
                        void saveRecurrence(`monthly:${n}`);
                      }}
                    >
                      保存
                    </button>
                  </div>
                )}

                {recKind === 'every_months' && (
                  <div className="rec-detail-row">
                    <span className="rec-word">每</span>
                    <span className="folio-select-wrap rec-interval">
                      <select
                        className="meta-input mono"
                        aria-label="间隔月数"
                        value={recInterval}
                        onChange={(e) => setRecInterval(Number(e.target.value))}
                      >
                        {[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={12} className="folio-select-chevron" aria-hidden="true" />
                    </span>
                    <span className="rec-word">个月的</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="几号"
                      className="meta-input mono rec-num"
                      value={recMonthDay}
                      onChange={(e) => setRecMonthDay(e.target.value.replace(/\D/g, '').slice(0, 2))}
                    />
                    <span className="rec-word">日</span>
                    <button
                      type="button"
                      className="btn-ink btn-xs"
                      onClick={() => {
                        const n = Math.min(31, Math.max(1, Number(recMonthDay) || 1));
                        void saveRecurrence(`every_months:${recInterval}:${n}`);
                      }}
                    >
                      保存
                    </button>
                    <div className="prop-quick-chips">
                      {(
                        [
                          [3, '季付'],
                          [6, '半年付'],
                        ] as const
                      ).map(([n, label]) => (
                        <button
                          key={n}
                          type="button"
                          className="prop-pill"
                          aria-pressed={recInterval === n}
                          onClick={() => setRecInterval(n)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {recKind === 'yearly' && (
                  <div className="rec-detail-row">
                    <span className="rec-word">每年</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="月份"
                      className="meta-input mono rec-num"
                      value={recYearMonth}
                      onChange={(e) => setRecYearMonth(e.target.value.replace(/\D/g, '').slice(0, 2))}
                    />
                    <span className="rec-word">月</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="几号"
                      className="meta-input mono rec-num"
                      value={recMonthDay}
                      onChange={(e) => setRecMonthDay(e.target.value.replace(/\D/g, '').slice(0, 2))}
                    />
                    <span className="rec-word">日</span>
                    <button type="button" className="btn-ink btn-xs" onClick={saveYearly}>
                      保存
                    </button>
                  </div>
                )}

                {recKind === 'after_done' && (
                  <div className="rec-detail-row">
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>完成后隔</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      className="meta-input mono"
                      style={{ width: 58 }}
                      value={recAfterDays}
                      onChange={(e) => {
                        const v = e.target.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 3);
                        setRecAfterDays(v === '0' ? '' : v);
                      }}
                    />
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>天生成下一期</span>
                    <button
                      type="button"
                      className="btn-ink btn-xs"
                      onClick={() => {
                        const n = Math.min(365, Math.max(1, Number(recAfterDays) || 1));
                        void saveRecurrence(`after_done:${n}`);
                      }}
                    >
                      保存
                    </button>
                  </div>
                )}

                <div className="rec-hint">同一系列只保留 1 条未完成，漏做不会越堆越多</div>
              </div>
            )}

            <div className="prop-row">
              <span className="prop-key">截止日期</span>
              <div className="prop-date-wrap">
                <div className="prop-date-trigger" data-empty={!deadline ? 'true' : undefined}>
                  <span className={deadline ? 'mono' : undefined}>
                    {deadline ?? '未设置'}
                  </span>
                  <Calendar size={13} strokeWidth={1.75} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                </div>
                <input
                  type="date"
                  aria-label="截止日期"
                  className="prop-date-native"
                  value={deadline ?? ''}
                  onChange={(e) => void enqueuePatch({ hardDeadlineAt: e.target.value || null })}
                />
                {item.hardDeadlineAt && (
                  <button
                    type="button"
                    className="prop-date-clear"
                    aria-label="清除截止日期"
                    onClick={() => void enqueuePatch({ hardDeadlineAt: null })}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
          </div>

          <BillingSection
            key={`${item.id}:${JSON.stringify(item.billing ?? null)}`}
            item={item}
            aliases={paymentAliases}
            onSave={(billing) => enqueuePatch({ billing })}
          />

          {/* Sub-steps */}
          <div className="folio-section">
            <div className="folio-section-label">
              <span>子步骤{activeSteps.length > 0 ? ` (${activeSteps.length})` : ''}</span>
            </div>
            <div className="step-list">
              {activeSteps.map((s) => (
                <div key={s.id} className="step-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                    <InkCheck
                      size="sm"
                      checked={s.isDone}
                      label={`勾选步骤 ${s.title}`}
                      onToggle={() => void onToggleStep(item.id, s.id, { isDone: !s.isDone })}
                    />
                    <span
                      className="step-title"
                      data-done={s.isDone ? 'true' : undefined}
                      data-authored={s.authoredBy}
                    >
                      {s.title}
                    </span>
                  </div>
                  {s.acceptanceState === 'proposed' && (
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void onToggleStep(item.id, s.id, { acceptanceState: 'accepted' })}
                      >
                        采纳
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void onToggleStep(item.id, s.id, { acceptanceState: 'dismissed' })}
                      >
                        忽略
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <form onSubmit={(e) => void submitNewStep(e)} style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                type="text"
                className="meta-input"
                style={{ flex: 1 }}
                value={newStep}
                onChange={(e) => setNewStep(e.target.value)}
                placeholder="添加步骤…"
              />
              <button type="submit" className="icon-btn" aria-label="添加步骤">
                <Plus size={13} strokeWidth={1.75} />
              </button>
            </form>
          </div>

          {/* Notes (Click-to-Edit Safe Markdown) */}
          <div className="folio-section">
            <div className="folio-section-label">
              <span>备注</span>
              {bodyMd.trim().length > 0 && <span className="mono" style={{ fontSize: 10.5, color: 'var(--faint)' }}>点击编辑</span>}
            </div>
            <SafeMarkdownNotes
              value={bodyMd}
              onFocus={() => {
                focusedFieldRef.current = 'bodyMd';
              }}
              onChange={(next) => {
                markFieldDirty('bodyMd');
                setBodyMd(next);
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                if (!dirtyFieldsRef.current.has('bodyMd') || failedFieldsRef.current.has('bodyMd')) return;
                if (bodyMd !== item.bodyMd) {
                  if (!isFieldInFlightWithValue('bodyMd', bodyMd)) {
                    void enqueuePatch({ bodyMd }, ['bodyMd']);
                  }
                } else {
                  dirtyFieldsRef.current.delete('bodyMd');
                  failedFieldsRef.current.delete('bodyMd');
                }
              }}
              placeholder="补充细节、代码片段或链接…"
            />
          </div>

          {/* Tags */}
          <div className="folio-section">
            <div className="folio-section-label">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Tag size={11} strokeWidth={1.75} />
                标签
              </span>
            </div>
            <div className="tag-row">
              {item.tags.map((t) => (
                <span key={`h-${t}`} className="tag-pill">
                  <span>#{t}</span>
                  <button
                    type="button"
                    aria-label={`移除标签 ${t}`}
                    className="tag-remove-btn"
                    onClick={() => void handleRemoveTag(t)}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              {item.aiTags.map((t) => (
                <span key={`a-${t}`} className="tag-pill" data-source="agent" title="由 Agent 建议">
                  #{t}
                </span>
              ))}
            </div>
            <form onSubmit={(e) => void handleAddTag(e)} style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                type="text"
                className="meta-input"
                style={{ flex: 1 }}
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
                placeholder="添加标签…"
              />
              <button type="submit" className="icon-btn" aria-label="添加标签">
                <Plus size={12} strokeWidth={1.75} />
              </button>
            </form>
          </div>

          {/* Agent Sidecar Notes */}
          {(item.aiSummary || (item.annotations && item.annotations.length > 0)) && (
            <div className="folio-section">
              <div className="folio-section-label">
                <span>Agent 备注</span>
              </div>
              {item.aiSummary && <div className="agent-sidecar">{item.aiSummary}</div>}
              {item.annotations && item.annotations.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: item.aiSummary ? 8 : 0 }}>
                  {item.annotations.map((ann) => (
                    <div key={ann.id} className="agent-sidecar">
                      {ann.content}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* R2 Attachments (Images, Voice Notes & Files) */}
          <div className="folio-section">
            <div className="folio-section-label">
              <span>附件与语音条</span>
              {attachments.length > 0 && <span className="mono">{attachments.length} 个</span>}
            </div>
            <AttachmentStrip
              attachments={attachments}
              itemId={item.id}
              visibility={item.visibility}
              canUpload
              canDelete
              onChanged={onAttachmentsChanged}
              onNotify={onNotify}
              onError={onError}
            />
          </div>

          {/* Provenance Source Capture */}
          {(item.sourceQuote || sourceCapture) && (
            <div className="folio-section">
              <div className="folio-section-label">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Quote size={11} strokeWidth={1.75} />
                  原始记录
                </span>
                {sourceCapture && (
                  <span className="cite-chip mono">#{String(sourceCapture.receiptNo).padStart(3, '0')}</span>
                )}
              </div>
              <div className="provenance-box">
                {item.sourceQuote && <div>“{item.sourceQuote}”</div>}
                {sourceCapture && sourceCapture.rawText !== item.sourceQuote && (
                  <div style={{ marginTop: item.sourceQuote ? 8 : 0, color: 'var(--muted)', fontSize: 12.5 }}>
                    {sourceCapture.rawText}
                  </div>
                )}
                {sourceCapture && onOpenCapture && (
                  <div style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => {
                        void flushAllDirty().then((ok) => {
                          if (ok) onOpenCapture(sourceCapture.id);
                        });
                      }}
                    >
                      查看原记录
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Quiet Footer Actions */}
          <div className="folio-section">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() =>
                  void enqueuePatch({
                    visibility: item.visibility === 'private' ? 'standard' : 'private',
                    listSlug: item.visibility === 'private' ? 'inbox' : 'private',
                  })
                }
              >
                <Lock size={12} strokeWidth={1.75} />
                <span>{item.visibility === 'private' ? '取消私密' : '设为私密'}</span>
              </button>

              {!isClosed && (
                <button type="button" className="btn-secondary btn-xs" onClick={() => setShowWontDo((v) => !v)}>
                  <Archive size={12} strokeWidth={1.75} />
                  <span>不做了</span>
                </button>
              )}
            </div>

            {showWontDo && (
              <div style={{ marginTop: 10, display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  className="meta-input"
                  style={{ flex: 1 }}
                  value={wontDoInput}
                  onChange={(e) => setWontDoInput(e.target.value)}
                  placeholder="原因（可选）…"
                />
                <button
                  type="button"
                  className="btn-ink btn-xs"
                  onClick={() => {
                    void enqueuePatch({ status: 'wont_do', wontDoReason: wontDoInput.trim() || '暂不做' });
                    setShowWontDo(false);
                  }}
                >
                  确认
                </button>
              </div>
            )}

            <div
              className="mono"
              style={{ marginTop: 14, fontSize: 11, color: 'var(--faint)' }}
              title={`第 ${item.version} 版`}
            >
              {KIND_LABELS[item.kind]} · 创建于 {formatLocalDate(item.createdAt)} · {item.dwellDays} 天
            </div>
          </div>
        </div>
      </LiquidSurface>
    </>
  );
}
