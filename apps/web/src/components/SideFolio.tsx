import React, { useEffect, useRef, useState } from 'react';
import { Archive, Calendar, Check, ChevronDown, Lock, Plus, Quote, RotateCcw, Tag, X } from 'lucide-react';
import { displayListName, formatLocalDate, KIND_LABELS } from '../lib/format';
import { AttachmentStrip } from './AttachmentStrip';
import { InkCheck } from './InkCheck';
import { LiquidSurface } from './LiquidSurface';
import { ListGlyph } from './ListGlyph';
import type { AttachmentRecord, EnergyLevel, FolioItem, Horizon, ListBucket, RawCapture } from '../lib/types';

interface SideFolioProps {
  item: FolioItem;
  sourceCapture: RawCapture | null;
  lists: ListBucket[];
  attachments?: AttachmentRecord[];
  flushRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  onClose: () => void;
  /** Offered a click that landed outside the panel. Returns true when it switched to another item. */
  onOutsideClick?: (x: number, y: number) => boolean;
  onUpdate: (itemId: string, patch: Record<string, unknown>, etag: string) => Promise<FolioItem | null>;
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
  flushRef,
  onClose,
  onOutsideClick,
  onUpdate,
  onAddStep,
  onToggleStep,
  onOpenCapture,
  onAttachmentsChanged,
  onNotify,
  onError,
}: SideFolioProps) {
  const [title, setTitle] = useState(item.title);
  const [bodyMd, setBodyMd] = useState(item.bodyMd);
  const [firstStep, setFirstStep] = useState(item.firstStep ?? '');
  const [effortInput, setEffortInput] = useState(item.effortMin != null ? String(item.effortMin) : '');
  const [newStep, setNewStep] = useState('');
  const [newTag, setNewTag] = useState('');
  const [wontDoInput, setWontDoInput] = useState('');
  const [showWontDo, setShowWontDo] = useState(false);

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
            <button
              type="button"
              className={isClosed ? 'btn-secondary btn-xs' : 'btn-ink btn-xs'}
              onClick={() => void enqueuePatch({ status: isClosed ? 'open' : 'done' })}
            >
              {isClosed ? <RotateCcw size={12} strokeWidth={1.9} /> : <Check size={12} strokeWidth={2} />}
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
              <span className="prop-key">分组</span>
              <div className="prop-select-wrap" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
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
              <span className="prop-key">截止日期</span>
              <div className="prop-date-wrap">
                <div className="prop-date-trigger" data-empty={!item.hardDeadlineAt ? 'true' : undefined}>
                  <span className={item.hardDeadlineAt ? 'mono' : undefined}>
                    {item.hardDeadlineAt ? item.hardDeadlineAt.slice(0, 10) : '未设置'}
                  </span>
                  <Calendar size={13} strokeWidth={1.75} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                </div>
                <input
                  type="date"
                  aria-label="截止日期"
                  className="prop-date-native"
                  value={item.hardDeadlineAt ? item.hardDeadlineAt.slice(0, 10) : ''}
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

          {/* Notes */}
          <div className="folio-section">
            <div className="folio-section-label">
              <span>备注</span>
            </div>
            <textarea
              className="folio-notes"
              value={bodyMd}
              onFocus={() => {
                focusedFieldRef.current = 'bodyMd';
              }}
              onChange={(e) => {
                markFieldDirty('bodyMd');
                setBodyMd(e.target.value);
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
              placeholder="补充细节或链接…"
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
