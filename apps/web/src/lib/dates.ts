import type { FolioItem } from './types';

const DAY_MS = 86_400_000;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// Calendar days travel as `YYYY-MM-DD`. UTC fields below hold those wall-clock parts, never an instant.
const wallMs = (date: string) => {
  const clean = ISO_DAY.test(date.slice(0, 10)) ? date.slice(0, 10) : dateInZone(new Date().toISOString());
  return Date.parse(`${clean}T00:00:00Z`);
};
const dayPart = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The calendar day an instant falls on, or null when the timestamp is malformed. */
export function tryDateInZone(iso: string | null | undefined, zone = ''): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(zone ? { timeZone: zone } : {}),
    });
    formatters.set(zone, format);
  }
  return format.format(new Date(ms));
}

/** The calendar day an instant falls on. Without a zone this is the browser's own day. */
export function dateInZone(iso: string, zone = ''): string {
  return tryDateInZone(iso, zone) ?? tryDateInZone(new Date().toISOString(), zone)!;
}

export function deadlineDay(value: string | null | undefined, zone: string): string | null {
  if (!value) return null;
  if (value.length === 10) return value;
  return Number.isFinite(Date.parse(value)) ? dateInZone(value, zone) : null;
}

export function shiftDays(date: string, days: number): string {
  return dayPart(wallMs(date) + days * DAY_MS);
}

export function daysBetween(start: string, end: string): number {
  return Math.round((wallMs(end) - wallMs(start)) / DAY_MS);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Lands on `dom`, or on the last day of a shorter month. */
export function shiftMonths(date: string, months: number, dom = Number(date.slice(8, 10))): string {
  const target = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + months;
  const year = Math.floor(target / 12);
  const month = (target % 12) + 1;
  return dayPart(Date.UTC(year, month - 1, Math.min(dom, daysInMonth(year, month))));
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function weekdayOf(date: string): string {
  return WEEKDAYS[new Date(wallMs(date)).getUTCDay()]!;
}

// ==================== RENEWAL ====================

/** Months between two occurrences for calendar rules, null for every other rhythm. */
export function ruleMonths(rule: string | null | undefined): number | null {
  if (!rule) return null;
  if (rule.startsWith('monthly:')) return 1;
  if (rule.startsWith('every_months:')) return Number(rule.split(':')[1]);
  if (rule.startsWith('yearly:')) return 12;
  return null;
}

/** Daily or weekly routines get completed. "Renewed" only means something for bills and calendar rules. */
export function isRenewable(item: FolioItem): boolean {
  return Boolean(item.billing) || ruleMonths(item.recurrenceRule) !== null;
}

function matchesCalendarDay(rule: string, date: string): boolean {
  if (ruleMonths(rule) === null) return false;
  if (rule.startsWith('yearly:') && rule.slice(7, 9) !== date.slice(5, 7)) return false;
  const dom = Number(rule.split(/[:-]/).at(-1));
  return Number.isFinite(dom) && shiftMonths(date, 0, dom) === date;
}

function monthDistance(from: string, to: string): number {
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + (Number(to.slice(5, 7)) - Number(from.slice(5, 7)));
}

/** The day this period falls on, honoring schedule.timeZone like backend calendar.ts. */
export function periodDay(item: FolioItem, today: string, zone: string): string {
  const effectiveZone = item.schedule?.timeZone || zone;
  return (
    deadlineDay(item.hardDeadlineAt, zone) ??
    tryDateInZone(item.remindAt, effectiveZone) ??
    (item.schedule?.anchorDate && ISO_DAY.test(item.schedule.anchorDate) ? item.schedule.anchorDate : null) ??
    today
  );
}

/** Mirrors backend `seriesSchedule` + `renewalSchedule` in packages/core/src/calendar.ts. */
export function renewedDay(item: FolioItem, months: number, today: string, zone: string): string {
  const effectiveZone = item.schedule?.timeZone || zone;
  const rule = item.recurrenceRule ?? null;
  const due = deadlineDay(item.hardDeadlineAt, zone);
  const rem = item.remindAt && Number.isFinite(Date.parse(item.remindAt)) ? dateInZone(item.remindAt, effectiveZone) : null;
  let schedule = item.schedule && ISO_DAY.test(item.schedule.anchorDate) ? item.schedule : null;
  if (!schedule && rule) {
    const anchor = rem ?? due;
    if (anchor) {
      const deadlineBased = Boolean(due && (!rem || (matchesCalendarDay(rule, due) && !matchesCalendarDay(rule, rem))));
      let leadDays: number | null = null;
      if (due && rem) {
        leadDays =
          ruleMonths(rule) !== null
            ? daysBetween(anchor, shiftMonths(due, monthDistance(anchor, anchor)))
            : daysBetween(anchor, due);
        if (leadDays < 0 || leadDays > 3650) leadDays = null;
      }
      schedule = {
        basis: deadlineBased ? 'deadline' : 'reminder',
        anchorDate: deadlineBased ? due! : anchor,
        timeZone: effectiveZone,
        leadDays,
        reminderLocalTime: null,
      };
    }
  } else if (schedule && schedule.basis === 'reminder' && schedule.leadDays === null && due) {
    const leadDays =
      rule && ruleMonths(rule) !== null
        ? daysBetween(schedule.anchorDate, shiftMonths(due, monthDistance(schedule.anchorDate, schedule.anchorDate)))
        : daysBetween(schedule.anchorDate, due);
    schedule = { ...schedule, leadDays: leadDays >= 0 && leadDays <= 3650 ? leadDays : null };
  }

  const original = due ?? rem ?? schedule?.anchorDate ?? today;
  const chargeAnchor =
    schedule?.basis === 'reminder' && schedule.leadDays !== null
      ? shiftDays(schedule.anchorDate, schedule.leadDays)
      : schedule?.basis === 'deadline'
        ? schedule.anchorDate
        : original;
  const dom =
    schedule?.basis === 'deadline' && rule && matchesCalendarDay(rule, original)
      ? Number(rule.split(/[:-]/).at(-1))
      : Number(chargeAnchor.slice(8, 10));
  const chargeDay = shiftMonths(original, 0, dom) === original ? dom : Number(original.slice(8, 10));
  return shiftMonths(original, months, chargeDay);
}

/** Mirrors backend `nextOccurrence` for calendar rules when submitting `{ ifMatchEtag }` without preset/nextDeadline. */
export function cycleNextDay(item: FolioItem, today: string, zone: string): string | null {
  const rule = item.recurrenceRule;
  const interval = ruleMonths(rule);
  if (!rule || interval === null) return null;
  const effectiveZone = item.schedule?.timeZone || zone;
  const due = deadlineDay(item.hardDeadlineAt, zone);
  const rem = item.remindAt && Number.isFinite(Date.parse(item.remindAt)) ? dateInZone(item.remindAt, effectiveZone) : null;
  const snoozed = item.snoozedUntil && Number.isFinite(Date.parse(item.snoozedUntil)) ? dateInZone(item.snoozedUntil, effectiveZone) : null;
  let schedule = item.schedule && ISO_DAY.test(item.schedule.anchorDate) ? item.schedule : null;
  if (!schedule) {
    const anchor = rem ?? due;
    if (anchor) {
      const deadlineBased = Boolean(due && (!rem || (matchesCalendarDay(rule, due) && !matchesCalendarDay(rule, rem))));
      const lead = due && rem ? daysBetween(anchor, due) : null;
      schedule = {
        basis: deadlineBased ? 'deadline' : 'reminder',
        anchorDate: deadlineBased ? due! : anchor,
        timeZone: effectiveZone,
        leadDays: lead !== null && lead >= 0 && lead <= 3650 ? lead : null,
        reminderLocalTime: null,
      };
    }
  } else if (schedule.basis === 'reminder' && schedule.leadDays === null && due) {
    const cur = snoozed ?? schedule.anchorDate;
    const lead = daysBetween(schedule.anchorDate, shiftMonths(due, monthDistance(cur, schedule.anchorDate)));
    schedule = { ...schedule, leadDays: lead >= 0 && lead <= 3650 ? lead : null };
  }
  const deadlineBased = schedule?.basis === 'deadline';
  const origin = schedule?.anchorDate ?? null;
  const scheduledDay = deadlineBased && due ? due : (snoozed ?? origin);
  const effectiveToday =
    item.schedule?.timeZone && item.schedule.timeZone !== zone
      ? dateInZone(new Date().toISOString(), effectiveZone)
      : today;
  const anchorDay = scheduledDay && scheduledDay > effectiveToday ? scheduledDay : effectiveToday;
  const dom = Number(rule.split(/[:-]/).at(-1));
  let nextDate: string;
  if (rule.startsWith('yearly:')) {
    const yr = Number(anchorDay.slice(0, 4));
    const mo = Number(rule.slice(7, 9));
    nextDate = dayPart(Date.UTC(yr, mo - 1, Math.min(dom, daysInMonth(yr, mo))));
    if (nextDate <= anchorDay || (scheduledDay && Number(scheduledDay.slice(0, 4)) === yr)) {
      nextDate = dayPart(Date.UTC(yr + 1, mo - 1, Math.min(dom, daysInMonth(yr + 1, mo))));
    }
  } else {
    const start = origin ?? scheduledDay ?? anchorDay;
    const dist = monthDistance(start, anchorDay);
    const remMod = ((dist % interval) + interval) % interval;
    nextDate = shiftMonths(anchorDay, -remMod, dom);
    if (nextDate <= anchorDay || (scheduledDay && monthDistance(scheduledDay, nextDate) === 0)) {
      nextDate = shiftMonths(anchorDay, interval - remMod, dom);
    }
  }
  if (!deadlineBased && due && scheduledDay) {
    const lead = schedule?.leadDays ?? daysBetween(scheduledDay, due);
    const base = origin && schedule?.leadDays != null ? origin : scheduledDay;
    return shiftMonths(shiftDays(base, lead), monthDistance(base, nextDate));
  }
  return nextDate;
}

/** The first day an item asks for attention, by deadline or by reminder. */
export function soonestDay(item: FolioItem, zone: string): string | null {
  const days = [deadlineDay(item.hardDeadlineAt, zone), tryDateInZone(item.remindAt, zone)]
    .filter((d): d is string => d !== null)
    .sort();
  return days[0] ?? null;
}
