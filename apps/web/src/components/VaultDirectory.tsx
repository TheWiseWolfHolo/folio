import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  GripVertical,
  Library,
  Pencil,
  Plus,
  ReceiptText,
  RotateCcw,
} from 'lucide-react';
import { api } from '../lib/api';
import { displayListName } from '../lib/format';
import type { LibraryView, ListBucket, ListGroup } from '../lib/types';
import { useCollapsedKeys } from '../lib/workspace';
import { ListGlyph } from './ListGlyph';

const isSystemList = (l: ListBucket) => l.kind === 'system' || l.slug === 'inbox' || l.slug === 'private';

type Dragged = { type: 'list'; slug: string } | { type: 'group'; id: string };

/** Moves `key` to sit before or after `target`, ignoring its old place. */
function placeBeside<T>(order: T[], key: T, target: T, after: boolean): T[] {
  const rest = order.filter((x) => x !== key);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, key);
  return rest;
}

interface VaultDirectoryProps {
  view: LibraryView;
  activeListSlug: string | null;
  /** In server order, archived ones included. */
  lists: ListBucket[];
  groups: ListGroup[];
  onOpenView: (view: LibraryView) => void;
  onOpenList: (slug: string | null) => void;
  onCreateList: () => void;
  onEditList: (list: ListBucket) => void;
  onChanged: () => Promise<void>;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
}

export function VaultDirectory({
  view,
  activeListSlug,
  lists,
  groups,
  onOpenView,
  onOpenList,
  onCreateList,
  onEditList,
  onChanged,
  onNotify,
  onError,
}: VaultDirectoryProps) {
  const { collapsed, toggle } = useCollapsedKeys('folio-directory-collapsed');
  const [openOnNarrow, setOpenOnNarrow] = useState(false);
  const [arranging, setArranging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newGroupName, setNewGroupName] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string; version: number; confirmDissolve: boolean } | null>(null);
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const [dropMark, setDropMark] = useState<{ key: string; after: boolean } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const refocusRef = useRef<string | null>(null);

  // Moving a node in the DOM drops its focus. Hand it back so repeated key presses keep working.
  useEffect(() => {
    if (!refocusRef.current) return;
    railRef.current?.querySelector<HTMLElement>(`[data-move="${CSS.escape(refocusRef.current)}"]`)?.focus();
    refocusRef.current = null;
  }, [lists, groups]);

  const active = lists.filter((l) => !l.archivedAt);
  const archived = lists.filter((l) => l.archivedAt);
  const knownGroups = new Set(groups.map((g) => g.id));
  const containerOf = (l: ListBucket) => (l.groupId && knownGroups.has(l.groupId) ? l.groupId : null);
  const listsIn = (groupId: string | null) => active.filter((l) => !isSystemList(l) && containerOf(l) === groupId);
  const inbox = active.find((l) => l.slug === 'inbox');
  const otherSystem = active.filter((l) => isSystemList(l) && l.slug !== 'inbox');

  async function run(task: () => Promise<unknown>) {
    if (busy) return false;
    setBusy(true);
    try {
      await task();
      await onChanged();
      return true;
    } catch (err) {
      onError(err);
      await onChanged();
      return false;
    } finally {
      setBusy(false);
    }
  }

  const placeList = (slug: string, groupId: string | null, orderedSlugs: string[]) =>
    run(() =>
      api.reorderLists({
        orderedSlugs,
        ...(containerOf(lists.find((l) => l.slug === slug)!) === groupId ? {} : { moves: [{ slug, groupId }] }),
      })
    );

  function dropOnList(target: ListBucket, after: boolean) {
    if (dragged?.type !== 'list' || dragged.slug === target.slug) return;
    const groupId = containerOf(target);
    const order = placeBeside(listsIn(groupId).map((l) => l.slug), dragged.slug, target.slug, after);
    void placeList(dragged.slug, groupId, order);
  }

  function dropIntoContainer(groupId: string | null) {
    if (dragged?.type !== 'list') return;
    const slug = dragged.slug;
    void placeList(slug, groupId, [...listsIn(groupId).map((l) => l.slug).filter((s) => s !== slug), slug]);
  }

  /** Pinned lists always lead, so a step across that border would change nothing. */
  function neighbour(list: ListBucket, step: -1 | 1): ListBucket | null {
    const siblings = listsIn(containerOf(list));
    const next = siblings[siblings.indexOf(list) + step];
    return next && next.pinned === list.pinned ? next : null;
  }

  function stepList(list: ListBucket, step: -1 | 1) {
    const next = neighbour(list, step);
    if (!next) return;
    refocusRef.current = `${list.slug}:${step}`;
    const order = listsIn(containerOf(list)).map((l) => l.slug);
    void placeList(list.slug, containerOf(list), placeBeside(order, list.slug, next.slug, step === 1));
  }

  function stepGroup(group: ListGroup, step: -1 | 1) {
    const next = groups[groups.indexOf(group) + step];
    if (!next) return;
    refocusRef.current = `${group.id}:${step}`;
    const order = groups.map((g) => g.id);
    void run(() => api.reorderLists({ orderedGroupIds: placeBeside(order, group.id, next.id, step === 1) }));
  }

  const choose = (action: () => void) => {
    action();
    setOpenOnNarrow(false);
  };

  const endDrag = () => {
    setDragged(null);
    setDropMark(null);
  };

  const dragSource = (source: Dragged) =>
    arranging
      ? {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            e.stopPropagation();
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', source.type === 'list' ? source.slug : source.id);
            setDragged(source);
          },
          onDragEnd: endDrag,
        }
      : {};

  const dropTarget = (key: string, accepts: boolean, onDrop: (after: boolean) => void, whole = false) =>
    arranging && dragged && accepts
      ? {
          onDragOver: (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            const box = e.currentTarget.getBoundingClientRect();
            const after = whole || e.clientY > box.top + box.height / 2;
            if (dropMark?.key !== key || dropMark.after !== after) setDropMark({ key, after });
          },
          onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            const box = e.currentTarget.getBoundingClientRect();
            onDrop(whole || e.clientY > box.top + box.height / 2);
            endDrag();
          },
        }
      : {};

  const markOf = (key: string) => (dropMark?.key === key ? (dropMark.after ? 'after' : 'before') : undefined);

  const moveButtons = (key: string, name: string, canUp: boolean, canDown: boolean, onStep: (step: -1 | 1) => void) =>
    (
      [
        [-1, '上移', canUp, ArrowUp],
        [1, '下移', canDown, ArrowDown],
      ] as const
    ).map(([step, label, can, Icon]) => (
      <button
        key={step}
        type="button"
        className="dir-tool"
        data-move={`${key}:${step}`}
        aria-label={`${label} ${name}`}
        // Not `disabled`: reaching the end must not throw keyboard focus away.
        aria-disabled={!can || busy}
        onClick={() => can && onStep(step)}
      >
        <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    ));

  const renderList = (list: ListBucket) => {
    const name = displayListName(list);
    const current = view === 'items' && activeListSlug === list.slug;
    const movable = arranging && !isSystemList(list);
    const count = list.itemCount ?? 0;
    return (
      <div
        key={list.slug}
        className="dir-row"
        data-current={current ? 'true' : undefined}
        data-drop={markOf(`list:${list.slug}`)}
        data-dragging={dragged?.type === 'list' && dragged.slug === list.slug ? 'true' : undefined}
        {...(movable ? dragSource({ type: 'list', slug: list.slug }) : {})}
        {...(movable ? dropTarget(`list:${list.slug}`, dragged?.type === 'list', (after) => dropOnList(list, after)) : {})}
      >
        {movable && <GripVertical size={13} strokeWidth={1.7} className="dir-grip" aria-hidden="true" />}
        <button
          type="button"
          className="dir-link"
          aria-current={current ? 'page' : undefined}
          data-quiet={count === 0 && !current ? 'true' : undefined}
          title={list.description || undefined}
          onClick={() => choose(() => onOpenList(list.slug))}
        >
          <ListGlyph list={list} size={14} />
          <span className="dir-name">{name}</span>
          {!arranging && count > 0 && <span className="dir-count">{count}</span>}
        </button>
        {arranging && (
          <span className="dir-tools">
            {movable &&
              moveButtons(list.slug, name, Boolean(neighbour(list, -1)), Boolean(neighbour(list, 1)), (step) =>
                stepList(list, step)
              )}
            <button
              type="button"
              className="dir-tool"
              aria-label={`编辑清单 ${name}`}
              onClick={() => choose(() => onEditList(list))}
            >
              <Pencil size={12.5} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
    );
  };

  const renderGroup = (group: ListGroup, index: number) => {
    const members = listsIn(group.id);
    const open = !collapsed.has(group.id);
    const editing = renaming?.id === group.id ? renaming : null;
    const total = members.reduce((n, l) => n + (l.itemCount ?? 0), 0);
    return (
      <div key={group.id} className="dir-group">
        {editing ? (
          <form
            className="dir-rename"
            onSubmit={async (e) => {
              e.preventDefault();
              const name = editing.name.trim();
              if (!name) return;
              if (await run(() => api.updateListGroup(group.id, name, editing.version))) setRenaming(null);
            }}
          >
            <input
              className="meta-input"
              aria-label="分组名称"
              maxLength={80}
              autoFocus
              value={editing.name}
              onChange={(e) => setRenaming({ ...editing, name: e.target.value })}
            />
            {editing.confirmDissolve && members.length > 0 && (
              <p className="dir-hint">{members.length} 个清单会回到根目录，条目不受影响。</p>
            )}
            <span className="dir-rename-actions">
              <button type="submit" className="btn-secondary btn-xs" disabled={busy || !editing.name.trim()}>
                保存
              </button>
              <button
                type="button"
                className="ghost-btn"
                disabled={busy}
                onClick={async () => {
                  if (!editing.confirmDissolve) {
                    setRenaming({ ...editing, confirmDissolve: true });
                  } else if (await run(() => api.dissolveListGroup(group.id))) {
                    setRenaming(null);
                    onNotify(`已解散分组「${group.name}」`, members.length > 0 ? '里面的清单都在根目录' : undefined);
                  }
                }}
              >
                {editing.confirmDissolve ? '确认解散' : '解散'}
              </button>
              <button type="button" className="ghost-btn" onClick={() => setRenaming(null)}>
                取消
              </button>
            </span>
          </form>
        ) : (
          <div
            className="dir-row dir-group-head"
            data-drop={dragged?.type === 'list' && dropMark?.key === `group:${group.id}` ? 'into' : markOf(`group:${group.id}`)}
            data-dragging={dragged?.type === 'group' && dragged.id === group.id ? 'true' : undefined}
            {...dragSource({ type: 'group', id: group.id })}
            {...dropTarget(
              `group:${group.id}`,
              true,
              (after) => {
                if (dragged?.type === 'list') dropIntoContainer(group.id);
                else if (dragged && dragged.id !== group.id) {
                  const order = placeBeside(groups.map((g) => g.id), dragged.id, group.id, after);
                  void run(() => api.reorderLists({ orderedGroupIds: order }));
                }
              },
              dragged?.type === 'list'
            )}
          >
            {arranging && <GripVertical size={13} strokeWidth={1.7} className="dir-grip" aria-hidden="true" />}
            <button type="button" className="dir-link" aria-expanded={open} onClick={() => toggle(group.id)}>
              {open ? (
                <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span className="dir-name">{group.name}</span>
              {!arranging && !open && total > 0 && <span className="dir-count">{total}</span>}
            </button>
            {arranging && (
              <span className="dir-tools">
                {moveButtons(group.id, group.name, index > 0, index < groups.length - 1, (step) => stepGroup(group, step))}
                <button
                  type="button"
                  className="dir-tool"
                  aria-label={`编辑分组 ${group.name}`}
                  onClick={() => setRenaming({ id: group.id, name: group.name, version: group.version, confirmDissolve: false })}
                >
                  <Pencil size={12.5} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </span>
            )}
          </div>
        )}
        {open && (
          <div className="dir-members">
            {members.map(renderList)}
            {members.length === 0 && <p className="dir-hint">{arranging ? '把清单拖进来，或在清单编辑里选它' : '还没有清单'}</p>}
          </div>
        )}
      </div>
    );
  };

  const activeList = activeListSlug ? lists.find((l) => l.slug === activeListSlug) : null;
  const here =
    view === 'agenda' ? '接下来' : view === 'billing' ? '续费账页' : activeList ? displayListName(activeList) : '全部条目';

  const fixedEntry = (label: string, Icon: typeof Library, current: boolean, onOpen: () => void) => (
    <div className="dir-row" data-current={current ? 'true' : undefined}>
      <button type="button" className="dir-link" aria-current={current ? 'page' : undefined} onClick={() => choose(onOpen)}>
        <Icon size={14} strokeWidth={1.7} aria-hidden="true" />
        <span className="dir-name">{label}</span>
      </button>
    </div>
  );

  return (
    <nav ref={railRef} className="directory" aria-label="资料库目录" data-open={openOnNarrow ? 'true' : undefined}>
      <button
        type="button"
        className="directory-toggle"
        aria-expanded={openOnNarrow}
        onClick={() => setOpenOnNarrow((v) => !v)}
      >
        <span className="directory-toggle-label">目录</span>
        <span className="dir-name">{here}</span>
        <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>

      <div className="directory-body">
        <div className="directory-scroll">
        <div className="dir-block">
          {fixedEntry('接下来', CalendarRange, view === 'agenda', () => onOpenView('agenda'))}
          {fixedEntry('续费账页', ReceiptText, view === 'billing', () => onOpenView('billing'))}
        </div>

        <div className="dir-block">
          {fixedEntry('全部条目', Library, view === 'items' && !activeListSlug, () => onOpenList(null))}
          {inbox && renderList(inbox)}
        </div>

        {groups.map(renderGroup)}

        <div
          className="dir-block"
          data-drop={dropMark?.key === 'root' ? 'into' : undefined}
          {...dropTarget('root', dragged?.type === 'list', () => dropIntoContainer(null), true)}
        >
          {listsIn(null).map(renderList)}
          {arranging && groups.length > 0 && <p className="dir-hint">拖到这里，清单就回到根目录</p>}
        </div>

        {otherSystem.length > 0 && <div className="dir-block">{otherSystem.map(renderList)}</div>}

        {arranging && archived.length > 0 && (
          <div className="dir-block">
            <p className="dir-hint">已隐藏</p>
            {archived.map((list) => (
              <div key={list.slug} className="dir-row">
                <span className="dir-link" data-quiet="true">
                  <ListGlyph list={list} size={14} />
                  <span className="dir-name">{displayListName(list)}</span>
                </span>
                <button
                  type="button"
                  className="dir-tool"
                  aria-label={`恢复清单 ${displayListName(list)}`}
                  disabled={busy}
                  onClick={() =>
                    void run(() => api.updateList(list.slug, { archived: false, ifMatchVersion: list.version }))
                  }
                >
                  <RotateCcw size={12.5} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        </div>

        {newGroupName !== null && (
          <form
            className="dir-rename"
            onSubmit={async (e) => {
              e.preventDefault();
              const name = newGroupName.trim();
              if (name && (await run(() => api.createListGroup(name)))) {
                setNewGroupName(null);
                setArranging(true);
              }
            }}
          >
            <input
              className="meta-input"
              aria-label="新分组名称"
              placeholder="分组名称"
              maxLength={80}
              autoFocus
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
            />
            <span className="dir-rename-actions">
              <button type="submit" className="btn-secondary btn-xs" disabled={busy || !newGroupName.trim()}>
                建分组
              </button>
              <button type="button" className="ghost-btn" onClick={() => setNewGroupName(null)}>
                取消
              </button>
            </span>
          </form>
        )}

        <div className="dir-foot">
          <button type="button" className="dir-foot-btn" onClick={() => choose(onCreateList)}>
            <Plus size={13} strokeWidth={1.9} aria-hidden="true" />
            清单
          </button>
          <button type="button" className="dir-foot-btn" onClick={() => setNewGroupName((v) => (v === null ? '' : null))}>
            <Plus size={13} strokeWidth={1.9} aria-hidden="true" />
            分组
          </button>
          <button
            type="button"
            className="dir-foot-btn dir-foot-arrange"
            aria-pressed={arranging}
            onClick={() => {
              setArranging((v) => !v);
              setRenaming(null);
            }}
          >
            {arranging && <Check size={13} strokeWidth={1.9} aria-hidden="true" />}
            {arranging ? '完成' : '整理'}
          </button>
        </div>
      </div>
    </nav>
  );
}
