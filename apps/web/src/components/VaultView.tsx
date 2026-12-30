import React, { useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Pencil } from 'lucide-react';
import { api } from '../lib/api';
import { deadlineDay, shiftDays, soonestDay } from '../lib/dates';
import { displayListName, KIND_LABELS } from '../lib/format';
import type { FolioItem, Horizon, LibraryView, ListBucket, ListGroup } from '../lib/types';
import { CLOSED_STATUSES, useWorkspace } from '../lib/workspace';
import { AgendaView } from './AgendaView';
import { BillingLedger } from './BillingLedger';
import { LedgerRow } from './LedgerRow';
import { ListStudio } from './ListStudio';
import { VaultDirectory } from './VaultDirectory';

const FAR_DAYS = 30;
const TAG_LIMIT = 8;

const FILTERS = [
  ['all', '全部'],
  ['active', '今日'],
  ['ideas', '灵感'],
  ['refs', '资料'],
  ['private', '私密'],
  ['closed', '已结束'],
] as const;
type VaultFilter = (typeof FILTERS)[number][0];

interface VaultViewProps {
  view: LibraryView;
  rev: number;
  items: FolioItem[];
  itemsById: Map<string, FolioItem>;
  lists: ListBucket[];
  groups: ListGroup[];
  activeListSlug: string | null;
  forgottenGems: FolioItem[];
  selectedItemId: string | null;
  completingIds: Record<string, boolean>;
  onOpenView: (view: LibraryView) => void;
  onOpenList: (slug: string | null) => void;
  onOpenItem: (itemId: string) => void;
  onComplete: (item: FolioItem) => void;
  onRenew: (itemId: string) => void;
  onPromoteItem: (item: FolioItem, horizon: Horizon) => Promise<void>;
  onMergeList: (source: ListBucket, target: ListBucket) => Promise<boolean>;
  onGoToday: () => void;
  onChanged: () => Promise<void>;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
}

export function VaultView({
  view,
  rev,
  items,
  itemsById,
  lists,
  groups,
  activeListSlug,
  forgottenGems,
  selectedItemId,
  completingIds,
  onOpenView,
  onOpenList,
  onOpenItem,
  onComplete,
  onRenew,
  onPromoteItem,
  onMergeList,
  onGoToday,
  onChanged,
  onNotify,
  onError,
}: VaultViewProps) {
  const { today, zone, listsMap } = useWorkspace();
  const [filter, setFilter] = useState<VaultFilter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [allTags, setAllTags] = useState(false);
  const [farOpen, setFarOpen] = useState(false);
  const [studio, setStudio] = useState<{ slug: string | null } | null>(null);

  const activeList = activeListSlug ? listsMap.get(activeListSlug) ?? null : null;
  const editing = studio?.slug ? lists.find((l) => l.slug === studio.slug) ?? null : null;

  const scoped = useMemo(
    () =>
      items.filter((it) => {
        if (activeListSlug && it.listSlug !== activeListSlug) return false;
        const closed = CLOSED_STATUSES.has(it.status);
        if (filter === 'closed') return closed;
        if (closed) return false;
        if (filter === 'private') return it.visibility === 'private';
        if (filter === 'ideas') return it.kind === 'idea' || it.horizon === 'someday';
        if (filter === 'refs') return it.kind === 'reference';
        if (filter === 'active') return it.horizon === 'now' || it.horizon === 'today' || it.horizon === 'evening';
        // One list shows everything still open in it. The full library leaves Today's plan to Today.
        return (
          activeListSlug !== null ||
          it.horizon === 'vault' ||
          it.horizon === 'someday' ||
          it.horizon === 'soon' ||
          it.visibility === 'private'
        );
      }),
    [items, filter, activeListSlug]
  );

  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of scoped) for (const t of it.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]);
  }, [scoped]);
  // A tag that left this scope stops filtering, so the page never looks empty for a hidden reason.
  const activeTag = tag && tags.some(([t]) => t === tag) ? tag : null;

  const { near, far } = useMemo(() => {
    const matching = activeTag ? scoped.filter((it) => it.tags.includes(activeTag)) : scoped;
    if (filter === 'closed') return { near: matching, far: [] };
    const edge = shiftDays(today, FAR_DAYS);
    const later = matching
      .map((item) => ({ item, day: soonestDay(item, zone) }))
      .filter((x): x is { item: FolioItem; day: string } => x.day !== null && x.day > edge)
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((x) => x.item);
    const laterSet = new Set(later);
    return { near: matching.filter((it) => !laterSet.has(it)), far: later };
  }, [scoped, activeTag, filter, today, zone]);

  const unsettled = useMemo(
    () =>
      items
        .filter((it) => it.billing?.mode === 'notify' && !CLOSED_STATUSES.has(it.status))
        .map((item) => ({ item, day: deadlineDay(item.hardDeadlineAt, zone) }))
        .filter((x): x is { item: FolioItem; day: string } => x.day !== null && x.day < today),
    [items, zone, today]
  );

  const agedGems = forgottenGems.filter((g) => g.dwellDays >= 3 && !CLOSED_STATUSES.has(g.status)).slice(0, 2);

  const renderRow = (it: FolioItem) => (
    <LedgerRow
      key={it.id}
      item={it}
      selected={selectedItemId === it.id}
      completing={Boolean(completingIds[it.id])}
      hideList={activeListSlug !== null}
      showKind
      onSelect={(target) => onOpenItem(target.id)}
      onComplete={onComplete}
    />
  );

  return (
    <div className="library">
      <VaultDirectory
        view={view}
        activeListSlug={activeListSlug}
        lists={lists}
        groups={groups}
        onOpenView={(next) => {
          setStudio(null);
          onOpenView(next);
        }}
        onOpenList={(slug) => {
          setStudio(null);
          setFarOpen(false);
          onOpenList(slug);
        }}
        onCreateList={() => setStudio({ slug: null })}
        onEditList={(list) => {
          setStudio({ slug: list.slug });
          onOpenList(list.slug);
        }}
        onChanged={onChanged}
        onNotify={onNotify}
        onError={onError}
      />

      <div className="library-body">
        {studio && (studio.slug === null || editing) && (
          <ListStudio
            key={studio.slug === null ? 'create' : `edit:${studio.slug}`}
            target={editing}
            lists={lists}
            groups={groups}
            onClose={() => setStudio(null)}
            onSaved={async (saved) => {
              await onChanged();
              setStudio(null);
              onOpenList(saved.slug);
            }}
            onHide={async (list) => {
              try {
                await api.updateList(list.slug, { archived: true, ifMatchVersion: list.version });
                setStudio(null);
                onOpenList(null);
                onNotify(`已隐藏「${displayListName(list)}」`, '条目都还在，目录的「整理」里可以恢复');
                await onChanged();
              } catch (err) {
                onError(err);
              }
            }}
            onMerge={async (source, target) => {
              const merged = await onMergeList(source, target);
              if (merged) {
                setStudio(null);
                onOpenList(target.slug);
              }
              return merged;
            }}
            onNotify={onNotify}
            onError={onError}
          />
        )}

        {view === 'agenda' ? (
          <AgendaView
            rev={rev}
            itemsById={itemsById}
            completingIds={completingIds}
            onOpenItem={onOpenItem}
            onComplete={onComplete}
            onRenew={onRenew}
            onGoToday={onGoToday}
          />
        ) : view === 'billing' ? (
          <BillingLedger rev={rev} unsettled={unsettled} onOpenItem={onOpenItem} onRenew={onRenew} />
        ) : (
          <>
            {activeList && !studio && (
              <div className="list-intro">
                <p>{activeList.description}</p>
                <button type="button" className="ghost-btn" onClick={() => setStudio({ slug: activeList.slug })}>
                  <Pencil size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>编辑清单</span>
                </button>
              </div>
            )}

            <div className="room-toolbar">
              <div className="bare-mode-switcher" role="tablist" aria-label="资料库筛选">
                {FILTERS.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    className="bare-mode-btn"
                    aria-selected={filter === key}
                    onClick={() => setFilter(key)}
                  >
                    <span className="bare-mode-dot" aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <div className="room-meta">{near.length + far.length} 项</div>
            </div>

            {tags.length > 0 && (
              <div className="tag-filter" role="group" aria-label="按标签筛选">
                {(allTags ? tags : tags.filter(([t], i) => i < TAG_LIMIT || t === activeTag)).map(([t, n]) => (
                  <button
                    key={t}
                    type="button"
                    className="tag-filter-btn"
                    aria-pressed={activeTag === t}
                    onClick={() => setTag(activeTag === t ? null : t)}
                  >
                    #{t}
                    <span className="dir-count">{n}</span>
                  </button>
                ))}
                {tags.length > TAG_LIMIT && (
                  <button type="button" className="tag-filter-btn" onClick={() => setAllTags((v) => !v)}>
                    {allTags ? '收起' : `全部 ${tags.length} 个标签`}
                  </button>
                )}
              </div>
            )}

            {filter === 'all' && !activeListSlug && !activeTag && agedGems.length > 0 && (
              <section className="ledger-section">
                <div className="section-header">
                  <span className="section-title">旧项回顾</span>
                </div>
                {agedGems.map((gem) => (
                  <div key={gem.id} className="gem-row" data-item-id={gem.id}>
                    <button type="button" className="gem-main" onClick={() => onOpenItem(gem.id)}>
                      <span className="row-title">{gem.title}</span>
                      <span className="row-submeta">
                        <span>{KIND_LABELS[gem.kind]}</span>
                        <span>{displayListName(gem.listSlug, listsMap)}</span>
                        <span>放了 {gem.dwellDays} 天</span>
                      </span>
                    </button>
                    <button type="button" className="ghost-btn" onClick={() => void onPromoteItem(gem, 'today')}>
                      <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden="true" />
                      <span>移至今日</span>
                    </button>
                  </div>
                ))}
              </section>
            )}

            <section className="ledger-section">
              {near.length > 0 ? (
                <div className="ledger-list" role="list">
                  {near.map(renderRow)}
                </div>
              ) : far.length > 0 ? (
                <p className="quiet-state">近 {FAR_DAYS} 天没有要处理的。</p>
              ) : (
                <div className="editorial-empty">
                  <div className="editorial-empty-title">暂无条目</div>
                  <div className="editorial-empty-sub">
                    {activeList ? '这个清单里还没有符合条件的条目' : '整理好的灵感、资料和以后再办的事会放在这里'}
                  </div>
                </div>
              )}

              {far.length > 0 && (
                <div className="far-block">
                  <button
                    type="button"
                    className="section-toggle-btn"
                    aria-expanded={farOpen}
                    onClick={() => setFarOpen((v) => !v)}
                  >
                    {farOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                    <span>
                      {FAR_DAYS} 天后还有 {far.length} 项
                    </span>
                  </button>
                  {farOpen && (
                    <div className="ledger-list" role="list">
                      {far.map(renderRow)}
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
