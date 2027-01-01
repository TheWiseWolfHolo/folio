import { atLocalTime, deadlineDate, localDate, nextOccurrence, seriesSchedule, shiftDate, validInstant } from './calendar.js';
import type { FolioItem, ItemBilling, TodayReason } from './types.js';

export function dateWindow(zone: string, days: number, now = Date.now()) {
  const workspaceDate = localDate(zone, now);
  return {
    workspaceDate, windowDays: days, windowEndDate: shiftDate(workspaceDate, days),
    startAt: atLocalTime(workspaceDate, zone), nextDayAt: atLocalTime(shiftDate(workspaceDate, 1), zone),
  };
}

type Window = ReturnType<typeof dateWindow>;

export function todaySections(items: FolioItem[], window: Window, zone: string, now: string) {
  const { workspaceDate, startAt, nextDayAt } = window;
  const todayReasonsById: Record<string, TodayReason[]> = {};
  const todayItems: FolioItem[] = [];
  const dueTodayItems: FolioItem[] = [];
  const times = new Map<string, string>();
  for (const item of items) {
    if (item.schedule?.surfaceMode === 'forecast_only' || (item.movedAt > item.updatedAt && item.movedAt > now)) continue;
    const reasons: TodayReason[] = [];
    const planned = item.horizon === 'today' || item.horizon === 'now';
    const due = deadlineDate(zone, item.hardDeadlineAt);
    const reminder = validInstant(item.remindAt);
    if (planned) reasons.push('planned');
    if (reminder && reminder >= startAt && reminder < nextDayAt) reasons.push('reminder_today');
    if (due === workspaceDate) reasons.push('due_today');
    if ((due && due < workspaceDate) || (reminder && reminder < startAt)) reasons.push('due_past');
    if (!reasons.length) continue;
    todayReasonsById[item.id] = reasons;
    if (planned) todayItems.push(item);
    else {
      dueTodayItems.push(item);
      times.set(item.id, [reminder, due && atLocalTime(due, zone)].filter(Boolean).sort()[0]!);
    }
  }
  dueTodayItems.sort((a, b) => times.get(a.id)!.localeCompare(times.get(b.id)!));
  return { workspaceDate, nextDayAt, todayItems, dueTodayItems, todayReasonsById };
}

export interface AgendaEntry {
  itemId: string;
  title: string;
  listSlug: string;
  recurrenceSeriesId: string | null;
  hardDeadlineAt: string | null;
  remindAt: string | null;
  date: string;
  projected: boolean;
}

function* occurrences(item: FolioItem, window: Window, zone: string) {
  const rule = item.recurrenceRule;
  let due = deadlineDate(zone, item.hardDeadlineAt);
  let reminder = validInstant(item.remindAt);
  let cursor = validInstant(item.snoozedUntil);
  const ref = due ?? (reminder ? localDate(zone, Date.parse(reminder)) : null);
  if (!ref && !rule) return;
  const base = { itemId: item.id, title: item.title, listSlug: item.listSlug, recurrenceSeriesId: item.recurrenceSeriesId };
  if (ref) yield { ...base, hardDeadlineAt: due, remindAt: reminder, date: ref, projected: false };
  if (!rule) return;

  // Jump to the window even for long overdue series. Each iteration simulates completion on its scheduled day.
  const schedule = seriesSchedule(rule, zone, item.schedule, reminder, due, cursor);
  const timeZone = schedule?.timeZone ?? zone;
  // Allow for clamped month ends and the difference between schedule and workspace zones.
  const lookback = schedule?.basis === 'reminder' ? (schedule.leadDays ?? 0) + 3 : 0;
  let from = shiftDate(window.workspaceDate, -lookback - 2);
  if (rule.startsWith('after_done:')) from = ref && ref > window.workspaceDate ? ref : window.workspaceDate;
  for (;;) {
    let next;
    try {
      next = nextOccurrence(rule, reminder, zone, Date.parse(atLocalTime(from, timeZone)), cursor, schedule, due);
    } catch {
      return;
    }
    cursor = next.startsAt;
    const cursorMs = Date.parse(cursor);
    if (!Number.isFinite(cursorMs) || new Date(cursorMs).getUTCFullYear() > 2999) return;
    const day = localDate(timeZone, cursorMs);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day <= from) return;
    from = day;
    due = next.hardDeadlineAt;
    reminder = next.remindAt;
    const reminderDate = reminder ? localDate(zone, Date.parse(reminder)) : null;
    const date = due ?? reminderDate ?? day;
    if (date >= window.windowEndDate && (!reminderDate || reminderDate >= window.windowEndDate)) break;
    if (date < window.workspaceDate && (!reminderDate || reminderDate < window.workspaceDate)) continue;
    yield { ...base, hardDeadlineAt: due, remindAt: reminder, date, projected: true };
  }
}

export function agenda(items: FolioItem[], window: Window, zone: string, now: string) {
  const today = todaySections(items, window, zone, now);
  const overdueItems = items.filter(i => {
    const reminder = validInstant(i.remindAt);
    const due = deadlineDate(zone, i.hardDeadlineAt);
    return (reminder && reminder <= now) || (due && due < window.workspaceDate);
  });
  const entries = new Map<string, AgendaEntry>();
  for (const item of items) {
    for (const entry of occurrences(item, window, zone)) {
      const date = [entry.hardDeadlineAt, entry.remindAt && localDate(zone, Date.parse(entry.remindAt))]
        .filter((v): v is string => !!v && v > window.workspaceDate && v < window.windowEndDate).sort()[0];
      if (!date) continue;
      const key = (entry.recurrenceSeriesId ?? entry.itemId) + ':' + entry.date;
      if (!entry.projected || !entries.has(key)) entries.set(key, { ...entry, date });
    }
  }
  const upcoming = [...entries.values()].sort((a, b) => a.date.localeCompare(b.date) ||
    (a.remindAt ?? '').localeCompare(b.remindAt ?? ''));
  return { ...today, windowDays: window.windowDays, windowEndDate: window.windowEndDate, overdueItems, upcoming };
}

type Totals = Record<string, string>;
export interface BillingForecastEntry extends AgendaEntry, ItemBilling {
  chargeDate: string;
}
export interface Card {
  paymentAlias: string;
  autoTotals: Totals;
  manualTotals: Totals;
  totals: Totals;
  items: BillingForecastEntry[];
}

function units(value: string) {
  const [integer, fraction = ''] = value.split('.');
  return BigInt(integer + fraction.padEnd(4, '0'));
}

function decimal(value: bigint) {
  return (value / 10000n).toString() + '.' + (value % 10000n).toString().padStart(4, '0').replace(/(?<=\d\d)0+$/, '');
}

function add(totals: Totals, { amount, currency }: ItemBilling) {
  totals[currency] = decimal(units(totals[currency] ?? '0') + units(amount));
}

function monthlyCost(amount: string, rule: string | null) {
  if (!rule) return null;
  const [kind, interval] = rule.split(':');
  const months = kind === 'yearly' ? 12 : kind === 'every_months' ? Number(interval) : kind === 'monthly' ? 1 : 0;
  if (!months) return null;
  return decimal((units(amount) + BigInt(Math.floor(months / 2))) / BigInt(months));
}

export function billingSummary(items: FolioItem[], window: Window, zone: string) {
  const { workspaceDate, windowDays, windowEndDate } = window;
  const entries = new Map<string, BillingForecastEntry>();
  const cards = new Map<string, Card>();
  const overallTotals: Totals = {};
  const silentReferences = [];
  let todayAutoCount = 0;
  let unscheduledCount = 0;
  for (const item of items) {
    if (!item.billing) continue;
    const { billing, recurrenceRule } = item;
    if (!deadlineDate(zone, item.hardDeadlineAt) && !validInstant(item.remindAt) && !recurrenceRule) unscheduledCount++;
    if (billing.mode === 'forecast_only') {
      silentReferences.push({ itemId: item.id, title: item.title, ...billing, recurrenceRule,
        hardDeadlineAt: item.hardDeadlineAt, monthlyCost: monthlyCost(billing.amount, recurrenceRule) });
    }
    for (const entry of occurrences(item, window, zone)) {
      if (entry.date < workspaceDate || entry.date >= windowEndDate) continue;
      const key = (entry.recurrenceSeriesId ?? entry.itemId) + ':' + entry.date;
      if (!entry.projected || !entries.has(key)) entries.set(key, { ...entry, chargeDate: entry.date, ...billing });
    }
  }
  for (const entry of [...entries.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const { paymentAlias } = entry;
    const card: Card = cards.get(paymentAlias) ?? { paymentAlias, autoTotals: {}, manualTotals: {}, totals: {}, items: [] };
    if (entry.date === workspaceDate && entry.settle === 'auto') todayAutoCount++;
    card.items.push(entry);
    add(entry.settle === 'auto' ? card.autoTotals : card.manualTotals, entry);
    add(card.totals, entry);
    add(overallTotals, entry);
    cards.set(paymentAlias, card);
  }
  return { workspaceDate, windowDays, windowEndDate, byCard: [...cards.values()], overallTotals,
    silentReferences, todayAutoCount, unscheduledCount };
}
