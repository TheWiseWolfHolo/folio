import type { Horizon } from './types';

export interface ParsedCaptureHints {
  cleanText: string;
  detectedHorizon?: Horizon;
  detectedEffortMin?: number;
  detectedTags: string[];
  detectedPrivate?: boolean;
}

/**
 * Subtle inline token extraction for zero-friction capture:
 * - `@今` / `@今日` -> today, `@晚` / `@今晚` -> evening, `@现在` -> now
 * - `15m` / `30min` / `20分钟` -> effortMin
 * - `#标签` -> tag (up to 5)
 * Original rawText is ALWAYS preserved verbatim in `raw_captures`; parsed hints only prefill derived task fields.
 */
export function parseCaptureHints(input: string): ParsedCaptureHints {
  let detectedHorizon: Horizon | undefined;
  let detectedEffortMin: number | undefined;
  let detectedPrivate: boolean | undefined;
  const tags: string[] = [];

  let work = input;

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
    detectedTags: tags,
    detectedPrivate,
  };
}
