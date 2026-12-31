import { DateOnlySchema, RecurrenceRuleSchema, ReminderTimeSchema, type ItemSchedule, type RenewItemInput } from './types.js';

const DAY = 86_400_000;

// Calendar arithmetic uses UTC fields as wall-clock components, independent of the host timezone.
const calendars = new Map<string, ReturnType<typeof makeCalendar>>();
function calendar(timeZone: string) {
  let result = calendars.get(timeZone);
  if (!result) {
    result = makeCalendar(timeZone);
    if (calendars.size >= 32) calendars.clear();
    calendars.set(timeZone, result);
  }
  return result;
}

function makeCalendar(timeZone: string) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  function local(ms: number) {
    const parts = Object.fromEntries(format.formatToParts(ms).map(p => [p.type, Number(p.value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  }
  function instant(wall: number) {
    // Prefer the first occurrence in a fold. A nonexistent time advances by the DST gap.
    const earlierOffset = local(wall - DAY) - (wall - DAY);
    const earlier = wall - earlierOffset;
    if (local(earlier) === wall) return earlier;
    const later = wall - (local(wall + DAY) - (wall + DAY));
    return local(later) === wall ? later : earlier;
  }
  return { local, instant };
}

export function todayStartMs(timezone: string, now = Date.now()): number {
  const { local, instant } = calendar(timezone);
  return instant(Math.floor(local(now) / DAY) * DAY);
}

export const SNOOZE_PRESETS = ['15m', '1h', 'tonight', 'next_start', 'tomorrow_9am'] as const;
export type SnoozePreset = (typeof SNOOZE_PRESETS)[number];

export function snoozeTime(preset: SnoozePreset, timezone: string, now = Date.now(),
  rhythm?: { dayStartTime?: string; eveningTime?: string }): string {
  if (preset === '15m' || preset === '1h') return new Date(now + (preset === '15m' ? 15 : 60) * 60_000).toISOString();
  const today = localDate(timezone, now);
  if (preset === 'tomorrow_9am') return atLocalTime(shiftDate(today, 1), timezone, '09:00');
  const clock = preset === 'tonight' ? rhythm?.eveningTime ?? '20:00' : rhythm?.dayStartTime ?? '11:00';
  const target = atLocalTime(today, timezone, clock);
  return Date.parse(target) > now ? target : atLocalTime(shiftDate(today, 1), timezone, clock);
}

const datePart = (wall: number) => new Date(wall).toISOString().slice(0, 10);
// UTC fields here encode local calendar components only, never the deadline instant.
const wallDate = (date: string) => Date.parse(date.slice(0, 10) + 'T00:00:00Z');

export function localDate(zone: string, ms = Date.now()) {
  return datePart(calendar(zone).local(ms));
}

// Rows predating input validation can contain arbitrary strings. Never feed them to Intl.
export function validInstant(value?: string | null) {
  if (!value) return null;
  const parsed = ReminderTimeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function deadlineDate(zone: string, value?: string | null) {
  if (!value) return null;
  if (DateOnlySchema.safeParse(value).success) return value;
  return instantDate(zone, value);
}

export function instantDate(zone: string, value?: string | null) {
  const instant = validInstant(value);
  return instant ? localDate(zone, Date.parse(instant)) : null;
}

export function localTime(zone: string, iso: string) {
  return new Date(calendar(zone).local(Date.parse(iso))).toISOString().slice(11, 16);
}

export function atLocalTime(date: string, zone: string, time = '00:00') {
  const wall = Date.parse(date.slice(0, 10) + 'T' + time + ':00Z');
  return new Date(calendar(zone).instant(wall)).toISOString();
}

export function shiftDate(date: string, days: number) {
  return datePart(wallDate(date) + days * DAY);
}

export function daysBetween(start: string, end: string) {
  return (wallDate(end) - wallDate(start)) / DAY;
}

function monthDate(year: number, month: number, dom: number) {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(dom, last));
}

export function shiftMonths(date: string, months: number, dom = Number(date.slice(8, 10))) {
  const d = new Date(wallDate(date));
  return datePart(monthDate(d.getUTCFullYear(), d.getUTCMonth() + months, dom));
}

export function scheduledReminder(deadline: string, schedule: ItemSchedule) {
  if (!schedule.reminderLocalTime || schedule.surfaceMode === 'forecast_only') return null;
  const date = deadlineDate(schedule.timeZone, deadline);
  return date ? atLocalTime(shiftDate(date, -(schedule.leadDays ?? 0)), schedule.timeZone, schedule.reminderLocalTime) : null;
}

function monthDistance(start: string, end: string) {
  return (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(end.slice(5, 7)) - Number(start.slice(5, 7));
}

function calendarRule(rule: string | null) {
  return !!rule && /^(monthly|every_months|yearly):/.test(rule);
}

function matchesCalendarDay(rule: string, date: string) {
  if (!calendarRule(rule)) return false;
  if (rule.startsWith('yearly:') && rule.slice(7, 9) !== date.slice(5, 7)) return false;
  const dom = Number(rule.split(/[:-]/).at(-1));
  return shiftMonths(date, 0, dom) === date;
}

// Freeze both original wall dates before a one-off change. For calendar rules the
// lead identifies the original charge date, not a duration to add every month.
export function seriesSchedule(
  rule: string, timezone: string, schedule: ItemSchedule | null | undefined,
  remindAt: string | null, hardDeadlineAt?: string | null, scheduledAt?: string | null
): ItemSchedule | null {
  if (schedule && !DateOnlySchema.safeParse(schedule.anchorDate).success) schedule = null;
  if (schedule && (schedule.basis === 'deadline' || schedule.leadDays !== null)) return schedule;
  const zone = schedule?.timeZone ?? timezone;
  const due = deadlineDate(timezone, hardDeadlineAt);
  if (schedule && !due) return schedule;
  const instant = validInstant(remindAt);
  const reminder = instant && localDate(zone, Date.parse(instant));
  const anchor = schedule?.anchorDate ?? reminder ?? due;
  if (!anchor) return null;
  const deadlineBased = !schedule && due && (!reminder ||
    (matchesCalendarDay(rule, due) && !matchesCalendarDay(rule, reminder)));
  // Older successors carry the first anchor but only the current charge date.
  let lead = null;
  if (due && (schedule || reminder)) {
    const current = (schedule && instantDate(zone, scheduledAt)) ?? anchor;
    lead = calendarRule(rule)
      ? daysBetween(anchor, shiftMonths(due, monthDistance(current, anchor)))
      : daysBetween(current, due);
  }
  return {
    ...schedule, basis: deadlineBased ? 'deadline' : 'reminder', timeZone: zone,
    anchorDate: deadlineBased ? due : anchor,
    reminderLocalTime: schedule ? schedule.reminderLocalTime : instant && localTime(zone, instant),
    leadDays: lead !== null && lead >= 0 && lead <= 3650 ? lead : null,
  };
}

function alignRule(rule: string | null, date: string, dom: number) {
  if (!rule || !calendarRule(rule)) return rule;
  if (rule.startsWith('yearly:')) return 'yearly:' + date.slice(5, 8) + String(dom).padStart(2, '0');
  return rule.slice(0, rule.lastIndexOf(':') + 1) + dom;
}

export function renewalSchedule(
  rule: string | null, zone: string, schedule: ItemSchedule | null, deadline: string | null,
  remindAt: string | null, renewal: RenewItemInput, now: number
) {
  const original = deadline ?? instantDate(zone, remindAt) ?? schedule?.anchorDate ?? localDate(zone, now);
  const months = renewal.preset === '1y' ? 12 : renewal.preset === '3m' ? 3 : 1;
  const chargeAnchor = schedule?.basis === 'reminder' && schedule.leadDays !== null
    ? shiftDate(schedule.anchorDate, schedule.leadDays) : schedule?.basis === 'deadline' ? schedule.anchorDate : original;
  // Retain the intended day when the current month has clamped it (e.g. Jan 31 -> Feb 28 -> Mar 31).
  const dom = schedule?.basis === 'deadline' && rule && matchesCalendarDay(rule, original)
    ? Number(rule.split(/[:-]/).at(-1)) : Number(chargeAnchor.slice(8));
  const chargeDay = shiftMonths(original, 0, dom) === original ? dom : Number(original.slice(8));
  const due = renewal.nextDeadline ?? shiftMonths(original, months, chargeDay);
  if (!renewal.nextDeadline && deadline && schedule?.basis === 'reminder' && rule && calendarRule(rule)) {
    const reminderDay = Number(rule.split(/[:-]/).at(-1));
    const distance = monthDistance(chargeAnchor, due);
    const date = shiftMonths(schedule.anchorDate, distance, reminderDay);
    const interval = rule.startsWith('every_months:') ? Number(rule.split(':')[1]) : 1;
    if (distance % interval !== 0) {
      schedule = { ...schedule, anchorDate: date, leadDays: Math.max(0, daysBetween(date, due)) };
    }
    return { schedule, rule: alignRule(rule, date, reminderDay), hardDeadlineAt: due,
      startsAt: atLocalTime(date, zone),
      remindAt: schedule.reminderLocalTime ? atLocalTime(date, zone, schedule.reminderLocalTime) : null };
  }
  const next: ItemSchedule = { basis: 'deadline', timeZone: zone, anchorDate: due,
    leadDays: schedule?.leadDays ?? null, surfaceMode: schedule?.surfaceMode,
    reminderLocalTime: schedule?.reminderLocalTime ?? null };
  return { schedule: next, rule: alignRule(rule, due, renewal.nextDeadline ? Number(due.slice(8)) : chargeDay),
    hardDeadlineAt: due, startsAt: atLocalTime(due, zone), remindAt: scheduledReminder(due, next) };
}

export function nextOccurrence(
  rawRule: string,
  remindAt: string | null,
  timezone: string,
  now = Date.now(),
  scheduledAt?: string | null,
  schedule?: ItemSchedule | null,
  hardDeadlineAt?: string | null
) {
  const rule = RecurrenceRuleSchema.parse(rawRule);
  schedule = seriesSchedule(rule, timezone, schedule, remindAt, hardDeadlineAt, scheduledAt);
  const zone = schedule?.timeZone ?? timezone;
  const { local, instant } = calendar(zone);
  const today = Math.floor(local(now) / DAY) * DAY;
  const deadlineBased = schedule?.basis === 'deadline';
  const due = deadlineDate(timezone, hardDeadlineAt);
  const ref = validInstant(scheduledAt);
  const refDay = ref ? Math.floor(local(Date.parse(ref)) / DAY) * DAY : null;
  const origin = schedule ? wallDate(schedule.anchorDate) : null;
  const scheduledDay = deadlineBased && due ? wallDate(due) : refDay ?? origin;
  const anchor = Math.max(today, scheduledDay ?? today);
  let day = anchor + DAY;
  if (rule.startsWith('after_done:')) {
    day = today + Number(rule.slice(11)) * DAY;
  } else if (rule.startsWith('yearly:')) {
    const year = new Date(anchor).getUTCFullYear();
    const month = Number(rule.slice(7, 9)) - 1;
    const dom = Number(rule.slice(10));
    day = monthDate(year, month, dom);
    if (day <= anchor || (scheduledDay !== null && new Date(scheduledDay).getUTCFullYear() === year)) {
      day = monthDate(year + 1, month, dom);
    }
  } else if (rule.startsWith('monthly:') || rule.startsWith('every_months:')) {
    const interval = rule.startsWith('monthly:') ? 1 : Number(rule.split(':')[1]);
    const dom = Number(rule.split(':').at(-1));
    const start = new Date(origin ?? scheduledDay ?? anchor);
    const d = new Date(anchor);
    const months = (d.getUTCFullYear() - start.getUTCFullYear()) * 12 + d.getUTCMonth() - start.getUTCMonth();
    const month = d.getUTCMonth() - months % interval;
    day = monthDate(d.getUTCFullYear(), month, dom);
    if (day <= anchor || (scheduledDay !== null && monthDistance(datePart(scheduledDay), datePart(day)) === 0)) {
      day = monthDate(d.getUTCFullYear(), month + interval, dom);
    }
  } else if (rule === 'weekdays' || rule.startsWith('weekly:')) {
    const days = rule === 'weekdays' ? [1, 2, 3, 4, 5] : rule.slice(7).split(',').map(Number);
    while (!days.includes(new Date(day).getUTCDay() || 7)) day += DAY;
  }
  const date = datePart(day);
  const clock = schedule?.reminderLocalTime;
  let nextDue = deadlineBased ? date : null;
  if (!deadlineBased && due && scheduledDay !== null) {
    const lead = schedule?.leadDays ?? daysBetween(datePart(scheduledDay), due);
    if (calendarRule(rule)) {
      const base = origin !== null && schedule?.leadDays != null ? datePart(origin) : datePart(scheduledDay);
      nextDue = shiftMonths(shiftDate(base, lead), monthDistance(base, date));
    } else {
      nextDue = shiftDate(date, lead);
    }
  }
  return {
    startsAt: new Date(instant(day)).toISOString(),
    hardDeadlineAt: nextDue,
    remindAt: schedule && deadlineBased ? scheduledReminder(date, schedule)
      : clock && schedule?.surfaceMode !== 'forecast_only' ? atLocalTime(date, zone, clock) : null,
  };
}
