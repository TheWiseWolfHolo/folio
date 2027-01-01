import { deadlineDate, instantDate } from '../calendar.js';
import { tokenizeForFts } from '../cjk-search.js';
import type { FolioItem } from '../types.js';
import type { SqlAdapter, SqlStatement } from './adapter.js';

type SearchableItem = Pick<FolioItem, 'title' | 'bodyMd' | 'aiSummary' | 'firstStep' | 'sourceQuote' |
  'tags' | 'aiTags' | 'hardDeadlineAt' | 'remindAt' | 'recurrenceRule' | 'listSlug'>;

export function itemIndexText(item: SearchableItem, timezone: string) {
  const date = instantDate(timezone, item.remindAt) ?? '';
  return [item.title, item.bodyMd, item.aiSummary ?? '', item.firstStep ?? '', item.sourceQuote ?? '',
    ...item.tags, ...item.aiTags, deadlineDate(timezone, item.hardDeadlineAt) ?? '', date, item.recurrenceRule ?? '', item.listSlug];
}

// Backfill existing v1 documents. Recheck version and visibility at write time so
// concurrent edits (especially moves into the private vault) always win.
export async function refreshItemIndex(db: SqlAdapter, timezone: string, remindersOnly = false) {
  let cursor = '';
  for (;;) {
    const rows = await db.all<Omit<SearchableItem, 'tags' | 'aiTags'> & {
      id: string; version: number; tags: string; aiTags: string; createdAt: string;
    }>(`SELECT id, version, title, body_md AS bodyMd, ai_summary AS aiSummary, first_step AS firstStep,
        source_quote AS sourceQuote, tags_json AS tags, ai_tags_json AS aiTags, hard_deadline_at AS hardDeadlineAt,
        remind_at AS remindAt, recurrence_rule AS recurrenceRule, list_slug AS listSlug, created_at AS createdAt
        FROM items WHERE id>?1 AND visibility='standard' AND encrypted=0
        ${remindersOnly ? 'AND (remind_at IS NOT NULL OR length(hard_deadline_at)>10)' : ''} ORDER BY id LIMIT 40`, [cursor]);
    if (!rows.length) break;
    const statements: SqlStatement[] = [];
    for (const row of rows) {
      const tokens = tokenizeForFts(itemIndexText({ ...row, tags: JSON.parse(row.tags), aiTags: JSON.parse(row.aiTags) },
        timezone).join(' '));
      const current = "EXISTS (SELECT 1 FROM items WHERE id=?1 AND version=?2 AND visibility='standard' AND encrypted=0)";
      statements.push({
        sql: `DELETE FROM search_fts WHERE doc_id='item:'||?1 AND ${current}`, params: [row.id, row.version],
      }, {
        sql: `INSERT INTO search_fts(doc_id,entity_type,entity_id,visibility,list_slug,created_at,tokens)
          SELECT 'item:'||?1,'item',?1,'standard',?3,?4,?5 WHERE ${current}`,
        params: [row.id, row.version, row.listSlug, row.createdAt, tokens],
      });
      cursor = row.id;
    }
    await db.batch(statements);
    if (rows.length < 40) break;
  }
}
