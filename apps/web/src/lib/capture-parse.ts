import type { Horizon } from './types';

export interface ParsedCaptureHints {
  cleanText: string;
  detectedHorizon?: Horizon;
  detectedEffortMin?: number;
  detectedRemindAt?: string;
  detectedRemindLabel?: string;
  detectedTags: string[];
  detectedPrivate?: boolean;
}

function buildLocalDateIso(year: number, month: number, day: number, hour: number, minute: number): string {
  const d = new Date(year, month, day, hour, minute, 0, 0);
  return d.toISOString();
}

/**
 * Subtle inline token extraction for zero-friction capture:
 * - `@今` / `@今日` -> today, `@晚` / `@今晚` -> evening, `@现在` -> now
 * - `@18:30` / `@明早` -> remindAt
 * - `15m` / `30min` / `20分钟` -> effortMin
 * - `#标签` -> tag (up to 5)
 * Original rawText is ALWAYS preserved verbatim in `raw_captures`; parsed hints only prefill derived task fields.
 */
export function parseCaptureHints(input: string): ParsedCaptureHints {
  let detectedHorizon: Horizon | undefined;
  let detectedEffortMin: number | undefined;
  let detectedRemindAt: string | undefined;
  let detectedRemindLabel: string | undefined;
  let detectedPrivate: boolean | undefined;
  const tags: string[] = [];

  let work = input;

  // @HH:MM inline exact reminder (if time already passed today, rolls cleanly to tomorrow)
  const timeMatch = /(?:^|\s)@([01]?\d|2[0-3])[:：]([0-5]\d)(?=\s|$)/.exec(work);
  if (timeMatch) {
    const hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2]);
    const now = new Date();
    let target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    let prefix = '今天';
    if (target.getTime() <= now.getTime() + 30_000) {
      target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0, 0);
      prefix = '明天';
    }
    detectedRemindAt = target.toISOString();
    detectedRemindLabel = `${prefix} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    work = work.replace(timeMatch[0], ' ');
  } else if (/(?:^|\s)@明早(?=\s|$)/.test(work)) {
    const now = new Date();
    detectedRemindAt = buildLocalDateIso(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0);
    detectedRemindLabel = '明天 09:00';
    work = work.replace(/(?:^|\s)@明早(?=\s|$)/g, ' ');
  }

  if (/(?:^|\s)@(?:现在|now)(?=\s|$)/i.test(work)) {
    detectedHorizon = 'now';
    work = work.replace(/(?:^|\s)@(?:现在|now)(?=\s|$)/gi, ' ');
  } else if (/(?:^|\s)@(?:今晚|晚|evening)(?=\s|$)/i.test(work)) {
    detectedHorizon = 'evening';
    work = work.replace(/(?:^|\s)@(?:今晚|晚|evening)(?=\s|$)/gi, ' ');
  } else if (/(?:^|\s)@(?:今日|今|today)(?=\s|$)/i.test(work)) {
    detectedHorizon = 'today';
    work = work.replace(/(?:^|\s)@(?:今日|今|today)(?=\s|$)/gi, ' ');
  }

  if (/(?:^|\s)@(?:私密|private)(?=\s|$)/i.test(work)) {
    detectedPrivate = true;
    work = work.replace(/(?:^|\s)@(?:私密|private)(?=\s|$)/gi, ' ');
  }

  const effortMatch = /(?:^|\s)(\d{1,3})\s*(?:m|min|分钟)(?=\s|$)/i.exec(work);
  if (effortMatch) {
    const mins = Number(effortMatch[1]);
    if (Number.isFinite(mins) && mins >= 1 && mins <= 480) {
      detectedEffortMin = mins;
      work = work.replace(effortMatch[0], ' ');
    }
  }

  work = work.replace(/(?:^|\s)#([^\s#]{1,24})/g, (_m, tag: string) => {
    const clean = tag.trim();
    if (clean && tags.length < 5 && !tags.includes(clean)) {
      tags.push(clean);
    }
    return ' ';
  });

  const cleanText = work.replace(/[ \t]{2,}/g, ' ').trim();
  return {
    cleanText: cleanText || input.trim(),
    detectedHorizon,
    detectedEffortMin,
    detectedRemindAt,
    detectedRemindLabel,
    detectedTags: tags,
    detectedPrivate,
  };
}
