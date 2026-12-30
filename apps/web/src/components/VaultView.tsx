import React, { useEffect, useMemo, useState } from 'react';
import { Archive, ArrowUpRight, Bell, CheckSquare, ChevronUp, Lock, Pencil, Pin, Plus, Repeat, RotateCcw, SlidersHorizontal, Square, X } from 'lucide-react';
import { api } from '../lib/api';
import {
  CAPTURE_KIND_LABELS,
  displayListName,
  formatLocalDateTime,
  formatRecurrenceRule,
  formatRemindBadge,
  HORIZON_LABELS,
  KIND_LABELS,
  LIST_KIND_LABELS,
  TRIAGE_STATE_LABELS,
} from '../lib/format';
import { AttachmentStrip } from './AttachmentStrip';
import { LiquidSurface } from './LiquidSurface';
import { LIST_ICON_OPTIONS, LIST_KIND_OPTIONS, LIST_TONE_OPTIONS, ListGlyph } from './ListGlyph';
import type { AttachmentRecord, FolioItem, Horizon, ListBucket, ListIcon, ListKind, ListTone, RawCapture } from '../lib/types';

interface VaultViewProps {
  mode: 'inbox' | 'vault';
  captures: RawCapture[];
  items: FolioItem[];
  lists: ListBucket[];
  attachments?: AttachmentRecord[];
  activeListSlug: string | null;
  forgottenGems: FolioItem[];
  highlightCaptureId?: string | null;
  onSelectListSlug?: (slug: string | null) => void;
  onClearListFilter: () => void;
  onSelectItem: (item: FolioItem) => void;
  onQuickTriage: (capture: RawCapture, horizon: Horizon, kind: 'task' | 'idea' | 'reference') => Promise<void>;
  onParkCapture: (capture: RawCapture) => Promise<void>;
  onPromoteItem: (item: FolioItem, horizon: Horizon) => Promise<void>;
  onListsChanged?: () => Promise<void>;
  onNotify?: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError?: (err: unknown) => void;
}

const CLOSED_STATUSES = new Set(['done', 'wont_do', 'archived']);

export function VaultView({
  mode,
  captures,
  items,
  lists,
  attachments = [],
  activeListSlug,
  forgottenGems,
  highlightCaptureId,
  onSelectListSlug,
  onClearListFilter,
  onSelectItem,
  onQuickTriage,
  onParkCapture,
  onPromoteItem,
  onListsChanged,
  onNotify,
  onError,
}: VaultViewProps) {
  const [vaultFilter, setVaultFilter] = useState<'all' | 'active' | 'ideas' | 'refs' | 'private' | 'closed'>('all');
  const [captureFilter, setCaptureFilter] = useState<'raw' | 'all'>('raw');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedCaptureIds, setSelectedCaptureIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  // Inline Group Studio state (create / edit / archive / restore)
  const [studioMode, setStudioMode] = useState<'closed' | 'create' | 'manage' | 'edit'>('closed');
  const [editingList, setEditingList] = useState<ListBucket | null>(null);
  const [formName, setFormName] = useState('');
  const [formIcon, setFormIcon] = useState<ListIcon>('folder');
  const [formTone, setFormTone] = useState<ListTone>('ink');
  const [formKind, setFormKind] = useState<Exclude<ListKind, 'system'>>('area');
  const [formDesc, setFormDesc] = useState('');
  const [formPinned, setFormPinned] = useState(false);
  const [studioBusy, setStudioBusy] = useState(false);

  const listMap = useMemo(() => new Map(lists.map((l) => [l.slug, l])), [lists]);
  const activeLists = useMemo(() => lists.filter((l) => !l.archivedAt), [lists]);
  const archivedLists = useMemo(() => lists.filter((l) => Boolean(l.archivedAt)), [lists]);

  const vaultScopedItems = useMemo(
    () =>
      items.filter((it) => {
        const isClosed = CLOSED_STATUSES.has(it.status);
        if (vaultFilter === 'closed') return isClosed;
        if (isClosed) return false;
        if (vaultFilter === 'private') return it.visibility === 'private';
        if (vaultFilter === 'ideas') return it.kind === 'idea' || it.horizon === 'someday';
        if (vaultFilter === 'refs') return it.kind === 'reference';
        if (vaultFilter === 'active') return it.horizon === 'now' || it.horizon === 'today' || it.horizon === 'evening';
        // When browsing a specific group, show every open item in that group (including Today/Now)
        if (activeListSlug) return true;
        return (
          it.horizon === 'vault' ||
          it.horizon === 'someday' ||
          it.horizon === 'soon' ||
          it.visibility === 'private'
        );
      }),
    [items, vaultFilter, activeListSlug]
  );

  // Per-list open item count across ALL non-closed items so group badges reflect true full scope
  const openListCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      if (CLOSED_STATUSES.has(it.status)) continue;
      counts.set(it.listSlug, (counts.get(it.listSlug) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  const stripLists = useMemo(
    () => activeLists.filter((l) => l.slug !== 'inbox'),
    [activeLists]
  );

  const filteredVault = useMemo(
    () => (activeListSlug ? vaultScopedItems.filter((it) => it.listSlug === activeListSlug) : vaultScopedItems),
    [vaultScopedItems, activeListSlug]
  );

  const activeListObj = activeListSlug ? listMap.get(activeListSlug) ?? null : null;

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

  function openCreateStudio() {
    setEditingList(null);
    setFormName('');
    setFormIcon('sparkles');
    setFormTone('cobalt');
    setFormKind('project');
    setFormDesc('');
    setFormPinned(false);
    setStudioMode((m) => (m === 'create' ? 'closed' : 'create'));
  }

  function openEditStudio(target: ListBucket) {
    setEditingList(target);
    setFormName(displayListName(target));
    setFormIcon(target.icon || 'folder');
    setFormTone(target.tone || 'ink');
    setFormKind(target.kind === 'system' ? 'area' : target.kind);
    setFormDesc(target.description || '');
    setFormPinned(target.pinned);
    setStudioMode('edit');
  }

  async function handleSubmitStudio(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = formName.trim();
    if (!cleanName) {
      onNotify?.('分组名称不能为空', undefined, 'signal');
      return;
    }
    setStudioBusy(true);
    try {
      if (studioMode === 'create') {
        const res = await api.createList({
          name: cleanName,
          icon: formIcon,
          tone: formTone,
          kind: formKind,
          description: formDesc.trim(),
          pinned: formPinned,
        });
        onNotify?.(`已创建分组「${res.list.name}」`, 'Agent 下次整理时会自动识别并使用它');
        await onListsChanged?.();
        onSelectListSlug?.(res.list.slug);
        setStudioMode('closed');
      } else if (studioMode === 'edit' && editingList) {
        const isSystem = editingList.slug === 'inbox' || editingList.slug === 'private' || editingList.kind === 'system';
        const res = await api.updateList(editingList.slug, {
          name: cleanName,
          icon: formIcon,
          tone: formTone,
          ...(isSystem ? {} : { kind: formKind }),
          description: formDesc.trim(),
          pinned: formPinned,
        });
        onNotify?.(`已更新分组「${displayListName(res.list)}」`);
        await onListsChanged?.();
        setStudioMode('closed');
        setEditingList(null);
      }
    } catch (err) {
      onError?.(err);
    } finally {
      setStudioBusy(false);
    }
  }

  async function handleToggleArchiveList(target: ListBucket, archived: boolean) {
    setStudioBusy(true);
    try {
      await api.updateList(target.slug, { archived });
      onNotify?.(
        archived ? `已隐藏分组「${displayListName(target)}」` : `已恢复分组「${displayListName(target)}」`,
        archived ? '里面的原有条目不会丢失，随时可恢复' : undefined
      );
      if (archived && activeListSlug === target.slug) {
        onSelectListSlug?.(null);
      }
      await onListsChanged?.();
    } catch (err) {
      onError?.(err);
    } finally {
      setStudioBusy(false);
    }
  }

  if (mode === 'inbox') {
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
      const targets = rawCaptures.filter((c) => selectedCaptureIds.has(c.id));
      if (targets.length === 0) return;
      setBatchBusy(true);
      try {
        let done = 0;
        for (const cap of targets) {
          if (kind === 'today') await onQuickTriage(cap, 'today', 'task');
          else await onParkCapture(cap);
          done += 1;
        }
        setSelectedCaptureIds(new Set());
        setBatchMode(false);
        onNotify?.(kind === 'today' ? `已将 ${done} 条加入今日` : `已归档 ${done} 条记录`);
      } catch (err) {
        onError?.(err);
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
                    <span className="cite-chip mono">#{String(cap.receiptNo).padStart(3, '0')}</span>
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
                  <span className="state-chip">{TRIAGE_STATE_LABELS[cap.triageState]}</span>
                </div>

                <div className="capture-text">{cap.rawText}</div>

                {attachments.some((a) => a.captureId === cap.id) && (
                  <div style={{ marginTop: 10 }}>
                    <AttachmentStrip
                      attachments={attachments.filter((a) => a.captureId === cap.id)}
                      captureId={cap.id}
                      visibility={cap.visibility}
                      canDelete
                      onChanged={onListsChanged}
                      onNotify={onNotify}
                      onError={onError}
                    />
                  </div>
                )}

                {cap.triageState === 'raw' && !batchMode && (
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
              ['active', '今日'],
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

      {/* Quiet Horizontal Semantic Group Index Strip with Optical Icons */}
      <nav className="list-index-strip vault-list-index" aria-label="按分组筛选">
        <button
          type="button"
          className="vault-list-btn"
          aria-current={activeListSlug === null ? 'true' : undefined}
          onClick={() => handleSelectList(null)}
        >
          <span>全部分组</span>
        </button>
        {stripLists.map((l) => {
          const count = openListCounts.get(l.slug) ?? 0;
          const selected = activeListSlug === l.slug;
          const isQuietStarter = l.isStarter && count === 0 && !selected;
          return (
            <button
              key={l.slug}
              type="button"
              className="vault-list-btn"
              data-quiet={isQuietStarter ? 'true' : undefined}
              aria-current={selected ? 'true' : undefined}
              title={l.description || displayListName(l)}
              onClick={() => handleSelectList(l.slug)}
            >
              <ListGlyph list={l} size={13} />
              <span>{displayListName(l)}</span>
              {count > 0 && (
                <span className="mono list-index-count">
                  {count}
                </span>
              )}
            </button>
          );
        })}

        <span className="vault-list-actions">
          <button
            type="button"
            className="vault-list-tool-btn"
            aria-expanded={studioMode === 'create'}
            onClick={openCreateStudio}
          >
            {studioMode === 'create' ? <ChevronUp size={12.5} strokeWidth={2} /> : <Plus size={12.5} strokeWidth={2} />}
            <span>新建分组</span>
          </button>
          <button
            type="button"
            className="vault-list-tool-btn"
            aria-expanded={studioMode === 'manage'}
            onClick={() => setStudioMode((m) => (m === 'manage' ? 'closed' : 'manage'))}
          >
            <SlidersHorizontal size={12} strokeWidth={1.8} />
            <span>管理</span>
          </button>
        </span>
      </nav>

      {/* Inline Group Studio: Create / Edit */}
      {(studioMode === 'create' || studioMode === 'edit') && (
        <form className="group-studio" onSubmit={(e) => void handleSubmitStudio(e)}>
          <div className="group-studio-head">
            <div className="group-studio-title">
              <ListGlyph icon={formIcon} tone={formTone} size={15} />
              <span>{studioMode === 'create' ? '新建语义分组' : `编辑「${editingList ? displayListName(editingList) : ''}」`}</span>
            </div>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => {
                setStudioMode('closed');
                setEditingList(null);
              }}
            >
              取消
            </button>
          </div>

          <div className="group-studio-fields">
            <label className="meta-field">
              <span className="meta-label">名称</span>
              <input
                type="text"
                className="meta-input"
                value={formName}
                maxLength={80}
                placeholder="例如：日常运维、播客灵感、硬件愿望单"
                onChange={(e) => setFormName(e.target.value)}
              />
            </label>

            {(!editingList || editingList.kind !== 'system') && (
              <div className="meta-field">
                <span className="meta-label">定位</span>
                <div className="bare-mode-switcher" role="radiogroup" aria-label="分组定位">
                  {LIST_KIND_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={formKind === opt.id}
                      className="bare-mode-btn"
                      title={opt.hint}
                      onClick={() => setFormKind(opt.id)}
                    >
                      <span className="bare-mode-dot" aria-hidden="true" />
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <label className="meta-field" style={{ marginTop: 12 }}>
            <span className="meta-label">一句话说明（同时作为 Agent 自动归类规则）</span>
            <input
              type="text"
              className="meta-input"
              value={formDesc}
              maxLength={240}
              placeholder="例如：平时想到的播客选题、视频脚本和值得深挖的参考链接"
              onChange={(e) => setFormDesc(e.target.value)}
            />
          </label>

          <div className="group-studio-visuals">
            <div className="meta-field">
              <span className="meta-label">图标</span>
              <div className="icon-picker-grid" role="radiogroup" aria-label="选择图标">
                {LIST_ICON_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={formIcon === opt.id}
                    aria-label={opt.label}
                    title={opt.label}
                    className="icon-pick-btn"
                    onClick={() => setFormIcon(opt.id)}
                  >
                    <ListGlyph icon={opt.id} tone={formIcon === opt.id ? formTone : 'ink'} size={14} />
                  </button>
                ))}
              </div>
            </div>

            <div className="meta-field">
              <span className="meta-label">墨色点缀</span>
              <div className="tone-dot-row" role="radiogroup" aria-label="选择颜色">
                {LIST_TONE_OPTIONS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={formTone === t.id}
                    className="tone-pick-btn"
                    data-tone={t.id}
                    onClick={() => setFormTone(t.id)}
                  >
                    <span className="tone-swatch" data-tone={t.id} aria-hidden="true" />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>

              <label className="group-pin-toggle">
                <input
                  type="checkbox"
                  className="custom-check"
                  checked={formPinned}
                  onChange={(e) => setFormPinned(e.target.checked)}
                />
                <Pin size={12} strokeWidth={1.8} />
                <span>置顶到分组条前排</span>
              </label>
            </div>
          </div>

          <div className="group-studio-foot">
            <span className="group-studio-hint">
              内置分组只是起步提示；给 Agent 开了「管理分组」权限后，也可以直接口述让它创建和整理
            </span>
            <button type="submit" className="btn-ink btn-xs" disabled={studioBusy}>
              {studioBusy ? '保存中…' : studioMode === 'create' ? '创建分组' : '保存修改'}
            </button>
          </div>
        </form>
      )}

      {/* Inline Group Directory Manager (Rename / Hide Starter / Restore Archived) */}
      {studioMode === 'manage' && (
        <section className="group-studio">
          <div className="group-studio-head">
            <div className="group-studio-title">
              <SlidersHorizontal size={14} strokeWidth={1.8} />
              <span>管理全部分组</span>
            </div>
            <button type="button" className="btn-secondary btn-xs" onClick={() => setStudioMode('closed')}>
              收起
            </button>
          </div>
          <p className="group-studio-hint" style={{ marginBottom: 12 }}>
            用不到的内置提示分组随时可以隐藏，原有条目安全保留。给 Agent 开启「管理分组」后，它也能按你的口述新建、改名和归并分组。
          </p>

          <div className="group-manage-list">
            {activeLists.map((l) => {
              const count = openListCounts.get(l.slug) ?? 0;
              const isSystem = l.slug === 'inbox' || l.slug === 'private' || l.kind === 'system';
              return (
                <div key={l.id} className="group-manage-row">
                  <div className="group-manage-main">
                    <ListGlyph list={l} size={14} />
                    <div className="group-manage-copy">
                      <div className="group-manage-name">
                        <span>{displayListName(l)}</span>
                        <span className="state-chip">{LIST_KIND_LABELS[l.kind]}</span>
                        {l.isStarter && <span className="group-tag-subtle">内置提示</span>}
                        {l.authoredBy === 'agent' && <span className="group-tag-subtle">Agent 创建</span>}
                        <span className="mono list-index-count">{count} 项</span>
                      </div>
                      {l.description && <div className="group-manage-desc">{l.description}</div>}
                    </div>
                  </div>
                  <div className="group-manage-actions">
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => openEditStudio(l)}
                    >
                      <Pencil size={12} strokeWidth={1.8} />
                      <span>编辑</span>
                    </button>
                    {!isSystem && (
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={studioBusy}
                        onClick={() => void handleToggleArchiveList(l, true)}
                      >
                        <Archive size={12} strokeWidth={1.8} />
                        <span>隐藏</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {archivedLists.length > 0 && (
            <div className="group-archived-block">
              <div className="meta-label" style={{ marginBottom: 8 }}>已隐藏分组（{archivedLists.length}）</div>
              <div className="group-archived-chips">
                {archivedLists.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    className="ghost-btn"
                    disabled={studioBusy}
                    onClick={() => void handleToggleArchiveList(l, false)}
                  >
                    <ListGlyph list={l} size={12} />
                    <span>{displayListName(l)}</span>
                    <RotateCcw size={11.5} strokeWidth={1.8} />
                    <span>恢复</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Selected Group Editorial Header Banner */}
      {activeListObj && studioMode === 'closed' && (
        <div className="group-banner">
          <div className="group-banner-main">
            <ListGlyph list={activeListObj} size={15} />
            <div>
              <div className="group-banner-title">
                <span>{displayListName(activeListObj)}</span>
                <span className="state-chip">{LIST_KIND_LABELS[activeListObj.kind]}</span>
                {activeListObj.isStarter && <span className="group-tag-subtle">起步提示</span>}
                {activeListObj.authoredBy === 'agent' && <span className="group-tag-subtle">由 Agent 建立</span>}
              </div>
              {activeListObj.description && (
                <div className="group-banner-desc">{activeListObj.description}</div>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button type="button" className="ghost-btn" onClick={() => openEditStudio(activeListObj)}>
              <Pencil size={12} strokeWidth={1.8} />
              <span>编辑</span>
            </button>
            {activeListObj.slug !== 'inbox' && activeListObj.slug !== 'private' && activeListObj.kind !== 'system' && (
              <button
                type="button"
                className="ghost-btn"
                disabled={studioBusy}
                onClick={() => void handleToggleArchiveList(activeListObj, true)}
              >
                <Archive size={12} strokeWidth={1.8} />
                <span>隐藏</span>
              </button>
            )}
          </div>
        </div>
      )}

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
                  <span className="row-list-chip">
                    <ListGlyph list={listMap.get(gem.listSlug)} size={11.5} />
                    <span>{displayListName(gem.listSlug, listMap)}</span>
                  </span>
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
          <span className="section-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            {activeListObj && <ListGlyph list={activeListObj} size={13.5} />}
            <span>{activeListSlug ? displayListName(activeListSlug, listMap) : '条目'}</span>
          </span>
          <span className="section-note">{filteredVault.length} 项</span>
        </div>
        {filteredVault.length === 0 ? (
          <div className="editorial-empty">
            <div className="editorial-empty-title">暂无条目</div>
            <div className="editorial-empty-sub">
              {activeListObj
                ? '这个分组下暂时没有进行中的条目，可以随时往收件箱丢想法让 Agent 自动归进来'
                : '整理后的灵感、资料和稍后处理的内容会存放在这里'}
            </div>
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
                    <span className="row-list-chip">
                      <ListGlyph list={listMap.get(it.listSlug)} size={11.5} />
                      <span>{displayListName(it.listSlug, listMap)}</span>
                    </span>
                    <span>{HORIZON_LABELS[it.horizon]}</span>
                    {!CLOSED_STATUSES.has(it.status) && it.remindAt && (
                      <span className="row-remind-chip mono">
                        <Bell size={10.5} strokeWidth={1.85} />
                        <span>{formatRemindBadge(it.remindAt)}</span>
                      </span>
                    )}
                    {it.recurrenceRule && (
                      <span className="row-rec-chip">
                        <Repeat size={10.5} strokeWidth={1.85} />
                        <span>{formatRecurrenceRule(it.recurrenceRule, true)}</span>
                      </span>
                    )}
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
