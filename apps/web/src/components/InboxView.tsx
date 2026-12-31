import React, { useEffect, useState } from 'react';
import { CheckSquare, Lock, Square, X } from 'lucide-react';
import { CAPTURE_KIND_LABELS, formatLocalDateTime, TRIAGE_STATE_LABELS } from '../lib/format';
import type { AttachmentRecord, Horizon, RawCapture } from '../lib/types';
import { AttachmentStrip } from './AttachmentStrip';
import { LiquidSurface } from './LiquidSurface';

interface InboxViewProps {
  captures: RawCapture[];
  attachments: AttachmentRecord[];
  highlightCaptureId: string | null;
  onQuickTriage: (capture: RawCapture, horizon: Horizon, kind: 'task' | 'idea' | 'reference') => Promise<void>;
  onParkCapture: (capture: RawCapture) => Promise<void>;
  onChanged: () => Promise<void>;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
}

export function InboxView({
  captures,
  attachments,
  highlightCaptureId,
  onQuickTriage,
  onParkCapture,
  onChanged,
  onNotify,
  onError,
}: InboxViewProps) {
  const [captureFilter, setCaptureFilter] = useState<'raw' | 'all'>('raw');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedCaptureIds, setSelectedCaptureIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  useEffect(() => {
    if (!highlightCaptureId) return;
    const target = captures.find((c) => c.id === highlightCaptureId);
    if (target && target.triageState !== 'raw') setCaptureFilter('all');
    const timer = setTimeout(() => {
      document
        .getElementById(`capture-${highlightCaptureId}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
    return () => clearTimeout(timer);
  }, [highlightCaptureId, captures]);

  const rawCaptures = captures.filter((c) => c.triageState === 'raw');
  const rawCount = rawCaptures.length;
  const shownCaptures = captureFilter === 'raw' ? rawCaptures : captures;

  const toggleCaptureSelect = (id: string) => {
    setSelectedCaptureIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runBatchAction = async (kind: 'today' | 'park') => {
    const targets = rawCaptures.filter((c) => selectedCaptureIds.has(c.id) && !c.id.startsWith('opt_cap_'));
    if (targets.length === 0) return;
    setBatchBusy(true);
    try {
      await Promise.all(
        targets.map((cap) => (kind === 'today' ? onQuickTriage(cap, 'today', 'task') : onParkCapture(cap)))
      );
      setSelectedCaptureIds(new Set());
      setBatchMode(false);
      onNotify(kind === 'today' ? `已将 ${targets.length} 条加入今日` : `已归档 ${targets.length} 条记录`);
    } catch (err) {
      onError(err);
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <div>
      <div className="room-toolbar">
        <div className="room-meta">
          {rawCount} 条待整理，共 {captures.length} 条
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {rawCount > 1 && captureFilter === 'raw' && (
            <button
              type="button"
              className="ghost-btn"
              data-active={batchMode ? 'true' : undefined}
              onClick={() => {
                setBatchMode((v) => {
                  if (v) setSelectedCaptureIds(new Set());
                  return !v;
                });
              }}
            >
              <CheckSquare size={12.5} strokeWidth={1.75} />
              <span>{batchMode ? '退出批量' : '批量整理'}</span>
            </button>
          )}
          <div className="bare-mode-switcher" role="tablist" aria-label="收件箱筛选">
            <button
              type="button"
              role="tab"
              className="bare-mode-btn"
              aria-selected={captureFilter === 'raw'}
              onClick={() => setCaptureFilter('raw')}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>待整理</span>
            </button>
            <button
              type="button"
              role="tab"
              className="bare-mode-btn"
              aria-selected={captureFilter === 'all'}
              onClick={() => {
                setCaptureFilter('all');
                setBatchMode(false);
                setSelectedCaptureIds(new Set());
              }}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>全部 ({captures.length})</span>
            </button>
          </div>
        </div>
      </div>

      <div>
        {shownCaptures.length === 0 ? (
          <div className="editorial-empty">
            <div className="editorial-empty-title">
              {captures.length === 0 ? '收件箱还没有记录' : '收件箱已清空'}
            </div>
            <div className="editorial-empty-sub">
              {captures.length === 0
                ? '按 C 记一条，或通过快捷指令、Telegram 机器人和 Agent 发送进来'
                : '历史记录可在「全部」中查看，或按 ⌘K 搜索'}
            </div>
          </div>
        ) : (
          shownCaptures.map((cap) => {
            const isSelected = selectedCaptureIds.has(cap.id);
            return (
            <article
              key={cap.id}
              id={`capture-${cap.id}`}
              className="capture-row"
              data-highlighted={highlightCaptureId === cap.id ? 'true' : undefined}
              data-selected={isSelected ? 'true' : undefined}
            >
              <div className="capture-top">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {batchMode && cap.triageState === 'raw' && (
                    <button
                      type="button"
                      className="batch-check-btn"
                      aria-label={isSelected ? '取消选中' : '选中此条'}
                      onClick={() => toggleCaptureSelect(cap.id)}
                    >
                      {isSelected ? <CheckSquare size={14} strokeWidth={1.9} /> : <Square size={14} strokeWidth={1.75} />}
                    </button>
                  )}
                  <span className="cite-chip mono">
                    {cap.id.startsWith('opt_cap_') ? '保存中' : `#${String(cap.receiptNo).padStart(3, '0')}`}
                  </span>
                  <span>{CAPTURE_KIND_LABELS[cap.kind]}</span>
                  {cap.sourceChannel === 'telegram' && <span className="state-chip">Telegram</span>}
                  <span className="mono">{formatLocalDateTime(cap.capturedAt)}</span>
                  {cap.visibility === 'private' && (
                    <span className="private-badge">
                      <Lock size={11} strokeWidth={1.8} />
                      <span>私密</span>
                    </span>
                  )}
                </div>
                <span className="state-chip">
                  {cap.id.startsWith('opt_cap_') ? '同步中…' : TRIAGE_STATE_LABELS[cap.triageState]}
                </span>
              </div>

              <div className="capture-text">{cap.rawText}</div>

              {attachments.some((a) => a.captureId === cap.id) && (
                <div style={{ marginTop: 10 }}>
                  <AttachmentStrip
                    attachments={attachments.filter((a) => a.captureId === cap.id)}
                    captureId={cap.id}
                    visibility={cap.visibility}
                    canDelete
                    onChanged={onChanged}
                    onNotify={onNotify}
                    onError={onError}
                  />
                </div>
              )}

              {cap.triageState === 'raw' && !batchMode && !cap.id.startsWith('opt_cap_') && (
                <div className="capture-actions">
                  <button
                    type="button"
                    className="bare-link"
                    disabled={busyId === cap.id}
                    onClick={async () => {
                      setBusyId(cap.id);
                      try {
                        await onQuickTriage(cap, 'today', 'task');
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    加入今日
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busyId === cap.id}
                    onClick={async () => {
                      setBusyId(cap.id);
                      try {
                        await onQuickTriage(cap, 'vault', 'idea');
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    存为灵感
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busyId === cap.id}
                    onClick={async () => {
                      setBusyId(cap.id);
                      try {
                        await onQuickTriage(cap, 'vault', 'reference');
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    存为资料
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busyId === cap.id}
                    onClick={async () => {
                      setBusyId(cap.id);
                      try {
                        await onParkCapture(cap);
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    归档
                  </button>
                </div>
              )}
            </article>
            );
          })
        )}
      </div>

      {batchMode && rawCount > 0 && (
        <div className="batch-dock-wrap">
          <LiquidSurface variant="pill" className="batch-capsule" role="region" aria-label="批量操作栏">
            <span className="mono" style={{ fontSize: 12, color: 'var(--ink)' }}>
              已选 {selectedCaptureIds.size}/{rawCount}
            </span>
            <button
              type="button"
              className="ghost-btn"
              disabled={batchBusy}
              onClick={() => {
                if (selectedCaptureIds.size === rawCount) setSelectedCaptureIds(new Set());
                else setSelectedCaptureIds(new Set(rawCaptures.map((c) => c.id)));
              }}
            >
              {selectedCaptureIds.size === rawCount ? '全不选' : '全选'}
            </button>
            <button
              type="button"
              className="btn-ink btn-xs"
              disabled={batchBusy || selectedCaptureIds.size === 0}
              onClick={() => void runBatchAction('today')}
            >
              加入今日
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              disabled={batchBusy || selectedCaptureIds.size === 0}
              onClick={() => void runBatchAction('park')}
            >
              归档
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="退出批量"
              onClick={() => {
                setBatchMode(false);
                setSelectedCaptureIds(new Set());
              }}
            >
              <X size={13} />
            </button>
          </LiquidSurface>
        </div>
      )}
    </div>
  );
}
