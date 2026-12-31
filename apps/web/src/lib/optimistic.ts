import { deadlineDay, tryDateInZone } from './dates';
import type { FolioItem, Horizon, ItemBilling, ItemSchedule, ItemStatus, WorkspaceSnapshot } from './types';
import { CLOSED_STATUSES } from './workspace';

function isForecastOnly(item: FolioItem): boolean {
  return item.schedule?.surfaceMode === 'forecast_only' || item.billing?.mode === 'forecast_only';
}

function isActiveOpen(item: FolioItem): boolean {
  return !CLOSED_STATUSES.has(item.status);
}

function upsertById(list: FolioItem[], item: FolioItem, prepend = false): FolioItem[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    const copy = list.slice();
    copy[idx] = item;
    return copy;
  }
  return prepend ? [item, ...list] : [...list, item];
}

function replaceIfPresent(list: FolioItem[], item: FolioItem): FolioItem[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx < 0) return list;
  const copy = list.slice();
  copy[idx] = item;
  return copy;
}

function removeById(list: FolioItem[], id: string): FolioItem[] {
  if (!list.some((x) => x.id === id)) return list;
  return list.filter((x) => x.id !== id);
}

function shouldStayInDueToday(item: FolioItem, workspaceDate: string, zone: string): boolean {
  if (!isActiveOpen(item) || isForecastOnly(item)) return false;
  if (item.horizon === 'now' || item.horizon === 'today') return false;
  const due = deadlineDay(item.hardDeadlineAt, zone);
  if (due && due <= workspaceDate) return true;
  const rem = tryDateInZone(item.remindAt, item.schedule?.timeZone || zone);
  if (rem && rem <= workspaceDate) return true;
  return false;
}

/**
 * Reconciles a single item update (optimistic or authoritative from PATCH/POST)
 * into a WorkspaceSnapshot in O(N) with zero network wait.
 */
export function reconcileSnapshotItem(
  snap: WorkspaceSnapshot,
  nextItem: FolioItem,
  prevItemFallback: FolioItem | null,
  workspaceDate: string,
  zone: string
): WorkspaceSnapshot {
  const existing =
    (snap.allItems ?? []).find((x) => x.id === nextItem.id) ??
    (snap.todayItems ?? []).find((x) => x.id === nextItem.id) ??
    (snap.eveningItems ?? []).find((x) => x.id === nextItem.id) ??
    (snap.dueTodayItems ?? []).find((x) => x.id === nextItem.id) ??
    prevItemFallback;
  const active = isActiveOpen(nextItem);
  const silent = isForecastOnly(nextItem);
  const wasActive = existing ? isActiveOpen(existing) : false;

  const allItems = upsertById(snap.allItems ?? [], nextItem, !existing);

  const inToday = active && !silent && (nextItem.horizon === 'now' || nextItem.horizon === 'today');
  let todayItems = inToday
    ? upsertById(snap.todayItems ?? [], nextItem, nextItem.horizon === 'now')
    : removeById(snap.todayItems ?? [], nextItem.id);
  if (inToday && nextItem.horizon === 'now') {
    todayItems = [nextItem, ...todayItems.filter((x) => x.id !== nextItem.id)];
  }

  const wasDue = (snap.dueTodayItems ?? []).some((x) => x.id === nextItem.id);
  const stayDue = shouldStayInDueToday(nextItem, workspaceDate, zone);
  const dueTodayItems = stayDue
    ? wasDue
      ? replaceIfPresent(snap.dueTodayItems ?? [], nextItem)
      : upsertById(snap.dueTodayItems ?? [], nextItem)
    : removeById(snap.dueTodayItems ?? [], nextItem.id);

  let todayReasonsById = snap.todayReasonsById ?? {};
  if (!stayDue && nextItem.id in todayReasonsById) {
    const copy = { ...todayReasonsById };
    delete copy[nextItem.id];
    todayReasonsById = copy;
  }

  const inEvening = active && !silent && nextItem.horizon === 'evening' && !stayDue;
  const eveningItems = inEvening
    ? upsertById(snap.eveningItems ?? [], nextItem)
    : removeById(snap.eveningItems ?? [], nextItem.id);

  // Keep per-list open counts coherent and idempotent across optimistic -> authoritative -> rollback.
  let lists = snap.lists ?? [];
  const oldSlug = existing?.listSlug ?? null;
  const newSlug = nextItem.listSlug;
  if (wasActive !== active || (active && oldSlug !== newSlug)) {
    lists = lists.map((list) => {
      let delta = 0;
      if (wasActive && oldSlug === list.slug) delta -= 1;
      if (active && newSlug === list.slug) delta += 1;
      if (delta === 0) return list;
      return { ...list, itemCount: Math.max(0, (list.itemCount ?? 0) + delta) };
    });
  }

  // Keep resurface sections coherent when an item closes or moves.
  const resurface = snap.resurface
    ? {
        ...snap.resurface,
        todayCount: todayItems.length,
        morningCarryover: active
          ? replaceIfPresent(snap.resurface.morningCarryover ?? [], nextItem)
          : removeById(snap.resurface.morningCarryover ?? [], nextItem.id),
        staleNudges: active
          ? (snap.resurface.staleNudges ?? []).map((n) => (n.id === nextItem.id ? { ...n, ...nextItem } : n))
          : (snap.resurface.staleNudges ?? []).filter((n) => n.id !== nextItem.id),
        forgottenGems: active
          ? (snap.resurface.forgottenGems ?? []).map((g) => (g.id === nextItem.id ? { ...g, ...nextItem } : g))
          : (snap.resurface.forgottenGems ?? []).filter((g) => g.id !== nextItem.id),
      }
    : snap.resurface;

  return {
    ...snap,
    allItems,
    todayItems,
    eveningItems,
    dueTodayItems,
    todayReasonsById,
    lists,
    resurface,
  };
}

/**
 * Applies a PATCH body optimistically onto an existing FolioItem in the snapshot.
 * Returns null if the item isn't found in the snapshot.
 */
export function patchFolioItem(
  prevItem: FolioItem,
  patch: Record<string, unknown>,
  nowIso: string
): FolioItem {
  const nextItem: FolioItem = { ...prevItem, updatedAt: nowIso };
  if (typeof patch.title === 'string') nextItem.title = patch.title;
  if (typeof patch.bodyMd === 'string') nextItem.bodyMd = patch.bodyMd;
  if (patch.firstStep === null || typeof patch.firstStep === 'string') nextItem.firstStep = patch.firstStep;
  if (typeof patch.status === 'string') {
    nextItem.status = patch.status as ItemStatus;
    if (patch.status === 'done') nextItem.completedAt = nowIso;
    else if (patch.status === 'open' || patch.status === 'active' || patch.status === 'inbox') {
      nextItem.completedAt = null;
    }
  }
  if (typeof patch.horizon === 'string') nextItem.horizon = patch.horizon as Horizon;
  if (typeof patch.listSlug === 'string') {
    nextItem.listSlug = patch.listSlug;
    if (patch.listSlug === 'private') nextItem.visibility = 'private';
  }
  if (patch.visibility === 'standard' || patch.visibility === 'private') {
    nextItem.visibility = patch.visibility;
    if (patch.visibility === 'private' && patch.listSlug === undefined && nextItem.listSlug === 'inbox') {
      nextItem.listSlug = 'private';
    }
  }
  if (patch.energyLevel === null || typeof patch.energyLevel === 'string') {
    nextItem.energyLevel = patch.energyLevel as FolioItem['energyLevel'];
  }
  if (patch.effortMin === null || typeof patch.effortMin === 'number') {
    nextItem.effortMin = patch.effortMin;
  }
  if (patch.hardDeadlineAt === null || typeof patch.hardDeadlineAt === 'string') {
    nextItem.hardDeadlineAt = patch.hardDeadlineAt;
  }
  if (patch.remindAt === null || typeof patch.remindAt === 'string') {
    nextItem.remindAt = patch.remindAt;
    if (patch.remindAt !== null) nextItem.remindOrigin = 'human';
  }
  if (patch.recurrenceRule === null || typeof patch.recurrenceRule === 'string') {
    nextItem.recurrenceRule = patch.recurrenceRule;
  }
  if (patch.schedule === null || (typeof patch.schedule === 'object' && patch.schedule !== undefined)) {
    nextItem.schedule = patch.schedule as ItemSchedule | null;
  }
  if (patch.billing === null) {
    nextItem.billing = undefined;
  } else if (typeof patch.billing === 'object' && patch.billing !== undefined) {
    nextItem.billing = patch.billing as ItemBilling;
  }
  if (Array.isArray(patch.tags)) {
    nextItem.tags = patch.tags as string[];
  }
  if (patch.waitingOn === null || typeof patch.waitingOn === 'string') {
    nextItem.waitingOn = patch.waitingOn;
  }
  return nextItem;
}

export function applyOptimisticItemPatch(
  snap: WorkspaceSnapshot,
  itemId: string,
  patch: Record<string, unknown>,
  nowIso: string,
  workspaceDate: string,
  zone: string,
  fallbackItem?: FolioItem | null
): { snapshot: WorkspaceSnapshot; nextItem: FolioItem; prevItem: FolioItem } | null {
  const prevItem =
    (snap.allItems ?? []).find((x) => x.id === itemId) ??
    (snap.todayItems ?? []).find((x) => x.id === itemId) ??
    (snap.eveningItems ?? []).find((x) => x.id === itemId) ??
    (snap.dueTodayItems ?? []).find((x) => x.id === itemId) ??
    fallbackItem ??
    null;
  if (!prevItem) return null;

  const nextItem = patchFolioItem(prevItem, patch, nowIso);
  return {
    snapshot: reconcileSnapshotItem(snap, nextItem, prevItem, workspaceDate, zone),
    nextItem,
    prevItem,
  };
}

export function reconcileRenewedItems(
  snap: WorkspaceSnapshot,
  completedItem: FolioItem,
  nextItem: FolioItem | null,
  prevItem: FolioItem | null,
  workspaceDate: string,
  zone: string
): WorkspaceSnapshot {
  let next = reconcileSnapshotItem(snap, completedItem, prevItem, workspaceDate, zone);
  if (nextItem) {
    next = reconcileSnapshotItem(next, nextItem, null, workspaceDate, zone);
  }
  return next;
}

export function applyOptimisticStepToggle(
  snap: WorkspaceSnapshot,
  itemId: string,
  stepId: string,
  patch: { isDone?: boolean; title?: string; acceptanceState?: string }
): WorkspaceSnapshot {
  const updateSteps = (item: FolioItem): FolioItem => {
    if (item.id !== itemId || !item.steps) return item;
    return {
      ...item,
      steps: item.steps.map((s) =>
        s.id === stepId
          ? {
              ...s,
              ...(patch.isDone !== undefined ? { isDone: patch.isDone } : {}),
              ...(patch.title !== undefined ? { title: patch.title } : {}),
              ...(patch.acceptanceState !== undefined
                ? { acceptanceState: patch.acceptanceState as typeof s.acceptanceState }
                : {}),
            }
          : s
      ),
    };
  };
  return {
    ...snap,
    allItems: (snap.allItems ?? []).map(updateSteps),
    todayItems: (snap.todayItems ?? []).map(updateSteps),
    eveningItems: (snap.eveningItems ?? []).map(updateSteps),
    dueTodayItems: (snap.dueTodayItems ?? []).map(updateSteps),
  };
}

export function applyOptimisticCarryover(
  snap: WorkspaceSnapshot,
  action: 'keep_today' | 'defer_soon' | 'defer_someday',
  itemIds: string[] | undefined,
  workspaceDate: string,
  zone: string
): WorkspaceSnapshot {
  const targets = new Set(itemIds ?? (snap.resurface?.morningCarryover ?? []).map((x) => x.id));
  if (targets.size === 0) return snap;
  const nextHorizon: Horizon = action === 'keep_today' ? 'today' : action === 'defer_soon' ? 'soon' : 'someday';
  let next: WorkspaceSnapshot = {
    ...snap,
    resurface: snap.resurface
      ? {
          ...snap.resurface,
          morningCarryover: (snap.resurface.morningCarryover ?? []).filter((x) => !targets.has(x.id)),
          morningCarryoverCount: Math.max(
            0,
            (snap.resurface.morningCarryoverCount ?? (snap.resurface.morningCarryover ?? []).length) - targets.size
          ),
        }
      : snap.resurface,
  };
  for (const id of targets) {
    const existing =
      (next.allItems ?? []).find((x) => x.id === id) ??
      (snap.resurface?.morningCarryover ?? []).find((x) => x.id === id);
    if (existing) {
      next = reconcileSnapshotItem(next, { ...existing, horizon: nextHorizon }, existing, workspaceDate, zone);
    }
  }
  return next;
}
