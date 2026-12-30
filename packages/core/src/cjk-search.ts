/**
 * CJK + Latin/Code Hybrid Tokenizer for SQLite FTS5 (`unicode61`), zero C extensions.
 *
 * Implements the `app_bigram_first` strategy validated by `cjk-fts-bench` (Nov 2026):
 * - Continuous CJK runs emit the head unigram + overlapping bigrams
 *   (e.g. "出差报销单" -> "出 出差 差报 报销 销单").
 * - Guarantees 100% substring recall for all >=2-char CJK words while avoiding the
 *   index bloat and 2-char zero-recall failure of SQLite's built-in `trigram` tokenizer.
 * - Preserves ASCII/Latin words, digits, and technical identifiers (e.g. `err_ssl`, `r2`) intact.
 */

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const TOKEN_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-zA-Z0-9_.-]+/gu;

export function tokenizeForFts(text: string): string {
  if (!text) return '';
  const out: string[] = [];
  const matches = text.match(TOKEN_RUN_RE);
  if (!matches) return '';

  for (const seg of matches) {
    if (CJK_RUN_RE.test(seg)) {
      CJK_RUN_RE.lastIndex = 0;
      const chars = Array.from(seg);
      if (chars.length === 1) {
        out.push(chars[0]!);
      } else {
        // Head unigram + overlapping bigrams
        out.push(chars[0]!);
        for (let i = 0; i < chars.length - 1; i++) {
          out.push(`${chars[i]}${chars[i + 1]}`);
        }
      }
    } else {
      const lowered = seg.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
      if (lowered.length > 0) {
        out.push(lowered);
        // Also split snake_case / kebab-case / dotted identifiers so partial recall works
        if (/[._-]/.test(lowered)) {
          for (const part of lowered.split(/[._-]+/)) {
            if (part.length >= 2) out.push(part);
          }
        }
      }
    }
  }
  return out.join(' ');
}

/**
 * Builds an injection-safe FTS5 MATCH query from arbitrary user text.
 * Every emitted token is double-quoted so `-`, `:`, `*`, `NOT`, `OR`, `NEAR` never break FTS5.
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const cleaned = stripTemporalPhrases(rawQuery);
  const effective = cleaned.trim().length > 0 ? cleaned : rawQuery;
  const tokenized = tokenizeForFts(effective);
  if (!tokenized) return null;

  const uniqueTokens = Array.from(new Set(tokenized.split(' ').filter(Boolean))).slice(0, 24);
  if (uniqueTokens.length === 0) return null;

  // Use OR across tokens for forgiving bad-memory recall; BM25 naturally ranks multi-hit docs first.
  return uniqueTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

export interface SoftTimeWindow {
  targetMs: number;
  radiusMs: number;
  matchedPhrase: string;
}

const DAY_MS = 86_400_000;

/**
 * Detects vague temporal cues ("两个月前", "上周", "last month", "yesterday")
 * to apply a gentle ranking boost (+/- 45 days) WITHOUT hard-filtering away results
 * when human memory is off by a few weeks.
 */
export function extractSoftTimeWindow(query: string, nowMs: number = Date.now()): SoftTimeWindow | null {
  const q = query.toLowerCase();

  const patterns: Array<{ re: RegExp; daysAgo: (m: RegExpExecArray) => number; radiusDays: number }> = [
    { re: /昨天|昨日|yesterday/i, daysAgo: () => 1, radiusDays: 4 },
    { re: /前天/i, daysAgo: () => 2, radiusDays: 5 },
    { re: /上周|上星期|上礼拜|last\s+week/i, daysAgo: () => 7, radiusDays: 14 },
    { re: /上个月|上月|last\s+month/i, daysAgo: () => 30, radiusDays: 35 },
    { re: /半年前|six\s+months?\s+ago/i, daysAgo: () => 180, radiusDays: 60 },
    { re: /去年|last\s+year/i, daysAgo: () => 365, radiusDays: 120 },
    {
      re: /(\d+|一|二|两|三|四|五|六|七|八|九|十)\s*个?月前/i,
      daysAgo: (m) => parseZhNum(m[1] ?? '1') * 30,
      radiusDays: 45,
    },
    {
      re: /(\d+|一|二|两|三|四|五|六|七|八|九|十)\s*周前/i,
      daysAgo: (m) => parseZhNum(m[1] ?? '1') * 7,
      radiusDays: 21,
    },
    {
      re: /(\d+|一|二|两|三|四|五|六|七|八|九|十)\s*天前/i,
      daysAgo: (m) => parseZhNum(m[1] ?? '1'),
      radiusDays: 10,
    },
    {
      re: /(\d+)\s+months?\s+ago/i,
      daysAgo: (m) => Number.parseInt(m[1] ?? '1', 10) * 30,
      radiusDays: 45,
    },
    {
      re: /(\d+)\s+weeks?\s+ago/i,
      daysAgo: (m) => Number.parseInt(m[1] ?? '1', 10) * 7,
      radiusDays: 21,
    },
    {
      re: /(\d+)\s+days?\s+ago/i,
      daysAgo: (m) => Number.parseInt(m[1] ?? '1', 10),
      radiusDays: 10,
    },
  ];

  for (const p of patterns) {
    const match = p.re.exec(q);
    if (match) {
      return {
        targetMs: nowMs - p.daysAgo(match) * DAY_MS,
        radiusMs: p.radiusDays * DAY_MS,
        matchedPhrase: match[0],
      };
    }
  }
  return null;
}

function parseZhNum(raw: string): number {
  const map: Record<string, number> = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  return map[raw] ?? Math.max(1, Number.parseInt(raw, 10) || 1);
}

function stripTemporalPhrases(query: string): string {
  return query
    .replace(
      /昨天|昨日|前天|上周|上星期|上礼拜|上个月|上月|半年前|去年|(\d+|[一二两三四五六七八九十])\s*(个?月|周|天)前|yesterday|last\s+(week|month|year)|\d+\s+(days?|weeks?|months?)\s+ago/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reciprocal Rank Fusion + gentle temporal soft-boost for bad-memory recall.
 */
export function computeRecallScore(
  ftsRankIndex: number,
  createdAtIso: string,
  softTime: SoftTimeWindow | null,
  semanticRankIndex?: number
): number {
  const k = 60;
  let score = 1 / (k + ftsRankIndex + 1);
  if (typeof semanticRankIndex === 'number' && semanticRankIndex >= 0) {
    score += 1 / (k + semanticRankIndex + 1);
  }
  if (softTime) {
    const ts = Date.parse(createdAtIso);
    if (Number.isFinite(ts)) {
      const dist = Math.abs(ts - softTime.targetMs);
      if (dist <= softTime.radiusMs) {
        const proximity = 1 - dist / softTime.radiusMs;
        score *= 1.15 + 0.25 * proximity;
      }
    }
  }
  return score;
}
