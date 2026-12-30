import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Lock } from 'lucide-react';
import {
  CAPTURE_KIND_LABELS,
  displayListName,
  formatLocalDateTime,
  HORIZON_LABELS,
  KIND_LABELS,
  TRIAGE_STATE_LABELS,
} from '../lib/format';
import type { FolioItem, Horizon, ListBucket, RawCapture } from '../lib/types';

interface VaultViewProps {
  mode: 'inbox' | 'vault';
  captures: RawCapture[];
  items: FolioItem[];
  lists: ListBucket[];
  activeListSlug: string | null;
  forgottenGems: FolioItem[];
  highlightCaptureId?: string | null;
  onSelectListSlug?: (slug: string | null) => void;
  onClearListFilter: () => void;
  onSelectItem: (item: FolioItem) => void;
  onQuickTriage: (capture: RawCapture, horizon: Horizon, kind: 'task' | 'idea' | 'reference') => Promise<void>;
  onParkCapture: (capture: RawCapture) => Promise<void>;
  onPromoteItem: (item: FolioItem, horizon: Horizon) => Promise<void>;
}

const CLOSED_STATUSES = new Set(['done', 'wont_do', 'archived']);

export function VaultView({
  mode,
  captures,
  items,
  lists,
  activeListSlug,
  forgottenGems,
  highlightCaptureId,
  onSelectListSlug,
  onClearListFilter,
  onSelectItem,
  onQuickTriage,
  onParkCapture,
  onPromoteItem,
}: VaultViewProps) {
  const [vaultFilter, setVaultFilter] = useState<'all' | 'ideas' | 'refs' | 'private' | 'closed'>('all');
  const [captureFilter, setCaptureFilter] = useState<'raw' | 'all'>('raw');
  const [busyId, setBusyId] = useState<string | null>(null);

  const listMap = useMemo(() => new Map(lists.map((l) => [l.slug, l])), [lists]);

  const vaultScopedItems = useMemo(
    () =>
      items.filter((it) => {
        const isClosed = CLOSED_STATUSES.has(it.status);
        if (vaultFilter === 'closed') return isClosed;
        if (isClosed) return false;
        if (vaultFilter === 'private') return it.visibility === 'private';
        if (vaultFilter === 'ideas') return it.kind === 'idea' || it.horizon === 'someday';
        if (vaultFilter === 'refs') return it.kind === 'reference';
        return (
          it.horizon === 'vault' ||
          it.horizon === 'someday' ||
          it.horizon === 'soon' ||
          it.visibility === 'private'
        );
      }),
    [items, vaultFilter]
  );

  const listCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of vaultScopedItems) {
      counts.set(it.listSlug, (counts.get(it.listSlug) ?? 0) + 1);
    }
    return counts;
  }, [vaultScopedItems]);

  const indexLists = useMemo(
    () => lists.filter((l) => (listCounts.get(l.slug) ?? 0) > 0 || activeListSlug === l.slug),
    [lists, listCounts, activeListSlug]
  );

  const filteredVault = useMemo(
    () => (activeListSlug ? vaultScopedItems.filter((it) => it.listSlug === activeListSlug) : vaultScopedItems),
    [vaultScopedItems, activeListSlug]
  );

  useEffect(() => {
    if (mode !== 'inbox' || !highlightCaptureId) return;
    const target = captures.find((c) => c.id === highlightCaptureId);
    if (target && target.triageState !== 'raw') {
      setCaptureFilter('all');
    }
    const timer = setTimeout(() => {
      const el = document.getElementById(`capture-${highlightCaptureId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
    return () => clearTimeout(timer);
  }, [mode, highlightCaptureId, captures]);

  if (mode === 'inbox') {
    const rawCount = captures.filter((c) => c.triageState === 'raw').length;
    const shownCaptures = captureFilter === 'raw' ? captures.filter((c) => c.triageState === 'raw') : captures;

    return (
      <div>
        <div className="room-toolbar">
          <div className="room-meta">
            {rawCount} 条待整理，共 {captures.length} 条
          </div>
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
              onClick={() => setCaptureFilter('all')}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>全部 ({captures.length})</span>
            </button>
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
                  ? '按 C 记一条，或通过快捷指令和 Agent 发送进来'
                  : '历史记录可在「全部」中查看，或按 ⌘K 搜索'}
              </div>
            </div>
          ) : (
            shownCaptures.map((cap) => (
              <article
                key={cap.id}
                id={`capture-${cap.id}`}
                className="capture-row"
                data-highlighted={highlightCaptureId === cap.id ? 'true' : undefined}
              >
                <div className="capture-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="cite-chip mono">#{String(cap.receiptNo).padStart(3, '0')}</span>
                    <span>{CAPTURE_KIND_LABELS[cap.kind]}</span>
                    <span className="mono">{formatLocalDateTime(cap.capturedAt)}</span>
                    {cap.visibility === 'private' && (
                      <span className="private-badge">
                        <Lock size={11} strokeWidth={1.8} />
                        <span>私密</span>
                      </span>
                    )}
                  </div>
                  <span className="state-chip">{TRIAGE_STATE_LABELS[cap.triageState]}</span>
                </div>

                <div className="capture-text">{cap.rawText}</div>

                {cap.triageState === 'raw' && (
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
            ))
          )}
        </div>
      </div>
    );
  }

  // VAULT READING ROOM
  const agedGems = forgottenGems.filter((g) => g.dwellDays >= 3 && !CLOSED_STATUSES.has(g.status)).slice(0, 2);

  const handleSelectList = (slug: string | null) => {
    if (slug === null) {
      if (onSelectListSlug) onSelectListSlug(null);
      else onClearListFilter();
    } else if (onSelectListSlug) {
      onSelectListSlug(activeListSlug === slug ? null : slug);
    }
  };

  return (
    <div>
      <div className="room-toolbar">
        <div className="room-meta">共 {filteredVault.length} 项</div>
        <div className="bare-mode-switcher" role="tablist" aria-label="资料库筛选">
          {(
            [
              ['all', '全部'],
              ['ideas', '灵感'],
              ['refs', '资料'],
              ['private', '私密'],
              ['closed', '已结束'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="bare-mode-btn"
              aria-selected={vaultFilter === key}
              onClick={() => setVaultFilter(key)}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Quiet Horizontal List-Index Strip (replaces 228px left sidebar) */}
      <nav className="list-index-strip vault-list-index" aria-label="按清单筛选">
        <button
          type="button"
          className="vault-list-btn"
          aria-current={activeListSlug === null ? 'true' : undefined}
          onClick={() => handleSelectList(null)}
        >
          <span>全部清单</span>
        </button>
        {indexLists.map((l) => {
          const count = listCounts.get(l.slug) ?? 0;
          const selected = activeListSlug === l.slug;
          return (
            <React.Fragment key={l.slug}>
              <button
                type="button"
                className="vault-list-btn"
                aria-current={selected ? 'true' : undefined}
                onClick={() => handleSelectList(l.slug)}
              >
                {l.aiHidden && <Lock size={11} strokeWidth={1.8} aria-hidden="true" />}
                <span>{displayListName(l)}</span>
                {count > 0 && (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--faint)' }}>
                    {count}
                  </span>
                )}
              </button>
            </React.Fragment>
          );
        })}
      </nav>

      {vaultFilter === 'all' && !activeListSlug && agedGems.length > 0 && (
        <section className="ledger-section">
          <div className="section-header">
            <span className="section-title">旧项回顾</span>
          </div>
          {agedGems.map((gem) => (
            <div key={gem.id} className="gem-row" data-item-id={gem.id}>
              <div
                tabIndex={0}
                role="button"
                style={{ minWidth: 0, flex: 1, cursor: 'pointer' }}
                onClick={() => onSelectItem(gem)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectItem(gem);
                  }
                }}
              >
                <div className="row-title">{gem.title}</div>
                <div className="row-submeta">
                  <span>{KIND_LABELS[gem.kind]}</span>
                  <span>{displayListName(gem.listSlug, listMap)}</span>
                  <span className="mono">{gem.dwellDays} 天</span>
                </div>
              </div>
              <button type="button" className="ghost-btn" onClick={() => void onPromoteItem(gem, 'today')}>
                <ArrowUpRight size={13} strokeWidth={1.75} />
                <span>移至今日</span>
              </button>
            </div>
          ))}
        </section>
      )}

      <section className="ledger-section">
        <div className="section-header">
          <span className="section-title">
            {activeListSlug ? displayListName(activeListSlug, listMap) : '条目'}
          </span>
          <span className="section-note">{filteredVault.length} 项</span>
        </div>
        {filteredVault.length === 0 ? (
          <div className="editorial-empty">
            <div className="editorial-empty-title">暂无条目</div>
            <div className="editorial-empty-sub">整理后的灵感、资料和稍后处理的内容会存放在这里</div>
          </div>
        ) : (
          <div className="ledger-list" role="list">
            {filteredVault.map((it) => (
              <div
                key={it.id}
                role="listitem"
                tabIndex={0}
                className="ledger-row ledger-row-vault"
                data-item-id={it.id}
                onClick={() => onSelectItem(it)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectItem(it);
                  }
                }}
              >
                <div className="row-body">
                  <div className="row-title-line">
                    <span
                      className="row-title"
                      data-authored={it.authoredBy}
                      data-done={CLOSED_STATUSES.has(it.status) ? 'true' : undefined}
                    >
                      <span className="row-title-text">{it.title}</span>
                    </span>
                    {it.visibility === 'private' && (
                      <span className="private-icon" title="私密条目">
                        <Lock size={11} strokeWidth={1.8} />
                      </span>
                    )}
                    <span className="row-telemetry">
                      <span className="telemetry-num">{it.dwellDays > 0 ? `${it.dwellDays} 天` : '今天'}</span>
                    </span>
                  </div>
                  <div className="row-submeta">
                    <span>{KIND_LABELS[it.kind]}</span>
                    <span>{displayListName(it.listSlug, listMap)}</span>
                    <span>{HORIZON_LABELS[it.horizon]}</span>
                    {it.wontDoReason && <span>原因：{it.wontDoReason}</span>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
