import { RecurrenceRuleSchema } from './types.js';

const DAY = 86_400_000;

// Calendar arithmetic uses UTC fields as wall-clock components, independent of the host timezone.
function calendar(timeZone: string) {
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

export function snoozeTime(preset: '1h' | 'tonight' | 'tomorrow_9am', timezone: string, now = Date.now()): string {
  if (preset === '1h') return new Date(now + 3_600_000).toISOString();
  const { local, instant } = calendar(timezone);
  const today = Math.floor(local(now) / DAY) * DAY;
  let target = today + (preset === 'tonight' ? 20 : 33) * 3_600_000;
  if (instant(target) <= now) target += DAY;
  return new Date(instant(target)).toISOString();
}

export function nextOccurrence(
  rawRule: string,
  remindAt: string | null,
  timezone: string,
  now = Date.now(),
  scheduledAt?: string | null
) {
  const rule = RecurrenceRuleSchema.parse(rawRule);
  const { local, instant } = calendar(timezone);
  const today = Math.floor(local(now) / DAY) * DAY;
  const refIso = remindAt || scheduledAt || null;
  const refMs = refIso ? Date.parse(refIso) : Number.NaN;
  const scheduledDay = Number.isFinite(refMs) ? Math.floor(local(refMs) / DAY) * DAY : null;
  // Early completion advances past the scheduled day; overdue completion advances from today (never piles debt).
  const anchor = scheduledDay !== null && scheduledDay > today ? scheduledDay : today;

  let day = anchor + DAY;
  if (rule.startsWith('after_done:')) {
    day = today + Number(rule.slice(11)) * DAY;
  } else if (rule.startsWith('monthly:')) {
    const targetDom = Number(rule.slice(8));
    const d = new Date(anchor);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth();
    const lastThisMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const candidateThisMonth = Date.UTC(year, month, Math.min(lastThisMonth, targetDom));
    if (candidateThisMonth > anchor) {
      day = candidateThisMonth;
    } else {
      const nextMonth = month + 1;
      const lastNextMonth = new Date(Date.UTC(year, nextMonth + 1, 0)).getUTCDate();
      day = Date.UTC(year, nextMonth, Math.min(lastNextMonth, targetDom));
    }
  } else if (rule === 'weekdays' || rule.startsWith('weekly:')) {
    const days = rule === 'weekdays' ? [1, 2, 3, 4, 5] : rule.slice(7).split(',').map(Number);
    while (!days.includes(new Date(day).getUTCDay() || 7)) day += DAY;
  }
  const minutes = remindAt ? Math.floor((local(Date.parse(remindAt)) % DAY) / 60_000) : 0;
  return {
    startsAt: new Date(instant(day)).toISOString(),
    remindAt: remindAt ? new Date(instant(day + minutes * 60_000)).toISOString() : null,
  };
}
