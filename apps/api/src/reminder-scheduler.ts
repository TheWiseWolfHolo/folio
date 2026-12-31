import { prefixedId, type FolioEngine, type SqlAdapter } from '@folio/core';
import { reminderMessage, TelegramBot, TelegramHttpError } from './telegram.js';

const STALE_FLOOR_MS = 24 * 60 * 60_000;
const active = "i.status NOT IN ('done','wont_do','archived') AND i.remind_at IS NOT NULL";
const remindMs = 'ROUND((julianday(i.remind_at)-2440587.5)*86400000)';
const due = `${remindMs} +
  CASE WHEN EXISTS (SELECT 1 FROM device_reminder_acks a WHERE a.item_id=i.id AND a.remind_at=i.remind_at)
    THEN 900000 ELSE 0 END`;
const wakeups = `SELECT i.id,i.remind_at,
  CASE WHEN d.state='claimed' THEN ROUND((julianday(d.lease_until)-2440587.5)*86400000)
       WHEN d.state='failed' THEN MAX(${due}, ROUND((julianday(d.lease_until)-2440587.5)*86400000))
       ELSE ${due} END AS wake
  FROM items i LEFT JOIN reminder_deliveries d
    ON i.id=d.item_id AND i.remind_at=d.remind_at AND d.channel='telegram'
  WHERE ${active} AND ${remindMs}>=?1 AND (d.id IS NULL OR d.state IN ('pending','claimed') OR
    (d.state='failed' AND d.attempts<3 AND d.lease_until IS NOT NULL))`;

export async function nextWakeup(db: SqlAdapter, now = Date.now()) {
  const floor = now - STALE_FLOOR_MS;
  const row = await db.get<{ ms: number | null }>(`SELECT MIN(wake) AS ms FROM (${wakeups})`, [floor]);
  return row?.ms ?? null;
}

export async function deliverDue(engine: FolioEngine, bot: TelegramBot, now = Date.now()) {
  if (!bot.configured) return;
  const db = engine.db;
  const stamp = new Date(now).toISOString();
  const floor = now - STALE_FLOOR_MS;
  // A crash after sendMessage may have delivered the message. Do not recycle an ambiguous lease.
  await db.run(`UPDATE reminder_deliveries SET state='unknown', lease_until=NULL, last_error='lease_expired', updated_at=?1
                WHERE channel='telegram' AND state='claimed' AND lease_until<=?1`, [stamp]);
  const ready = await db.all<{ id: string; remind_at: string }>(
    `SELECT * FROM (${wakeups}) WHERE wake<=?2 ORDER BY wake,id`, [floor, now]);
  if (!ready.length) return;
  const { timezone } = await engine.getSettings();
  for (const row of ready) {
    const lease = new Date(Math.max(now, Date.now()) + 60_000).toISOString();
    const results = await db.batch([
      {
        sql: `INSERT OR IGNORE INTO reminder_deliveries(id,item_id,remind_at,channel,state,created_at,updated_at)
              SELECT ?1,i.id,i.remind_at,'telegram','pending',?2,?2 FROM items i
              WHERE i.id=?3 AND i.remind_at=?4 AND ${active} AND ${remindMs}>=?6 AND ${due}<=?5`,
        params: [prefixedId('dlv'), stamp, row.id, row.remind_at, now, floor],
      },
      {
        sql: `UPDATE reminder_deliveries SET state='claimed',lease_until=?1,attempts=attempts+1,updated_at=?2
              WHERE item_id=?3 AND remind_at=?4 AND channel='telegram'
                AND (state='pending' OR (state='failed' AND attempts<3 AND lease_until<=?2))
                AND EXISTS (SELECT 1 FROM items i WHERE i.id=?3 AND i.remind_at=?4 AND ${active} AND ${remindMs}>=?6 AND ${due}<=?5)`,
        params: [lease, stamp, row.id, row.remind_at, now, floor],
      },
    ]);
    if (!results[1]?.changes) continue;
    const current = await db.get<{
      id: string; title: string; visibility: string; hidden: number; attempts: number; delivery: string; due: number;
    }>(
      `SELECT i.id,i.title,i.visibility,COALESCE(l.ai_hidden,1) AS hidden,d.attempts,d.id AS delivery,${due} AS due
       FROM items i LEFT JOIN lists l ON i.list_slug=l.slug JOIN reminder_deliveries d ON d.item_id=i.id
       WHERE i.id=?1 AND i.remind_at=?2 AND ${active} AND d.channel='telegram' AND d.remind_at=?2
       AND d.state='claimed' AND d.lease_until=?3`, [row.id, row.remind_at, lease]);
    if (!current) continue;
    if (current.due > now) {
      await db.run(`UPDATE reminder_deliveries SET state='pending',attempts=attempts-1,lease_until=NULL
                    WHERE id=?1 AND state='claimed'`, [current.delivery]);
      continue;
    }
    const { text, markup } = reminderMessage({
      id: current.id, title: current.title, visibility: current.visibility,
      aiHidden: Boolean(current.hidden), remindAt: row.remind_at,
    }, timezone, bot.publicUrl);
    let messageId: string;
    try {
      messageId = await bot.send(text, markup);
    } catch (err) {
      const httpErr = err instanceof TelegramHttpError ? err : null;
      const status = httpErr ? httpErr.status : null;
      const isRetryable = status !== null && (status === 429 || (status >= 500 && status < 600)) && current.attempts < 3;
      const retryDelayMs = httpErr?.retryAfterSec
        ? Math.min(600, Math.max(5, httpErr.retryAfterSec)) * 1000
        : 60_000 * 2 ** (current.attempts - 1);
      const retry = isRetryable ? new Date(now + retryDelayMs).toISOString() : null;
      await db.run(`UPDATE reminder_deliveries SET state=?1,lease_until=?2,last_error=?3,updated_at=?4
                    WHERE id=?5 AND state='claimed' AND lease_until=?6`,
        [status ? 'failed' : 'unknown', retry, status ? 'HTTP ' + status : 'outcome_unknown', stamp, current.delivery, lease]);
      continue;
    }
    const sent = await db.run(`UPDATE reminder_deliveries SET state='sent',external_message_id=?1,
            lease_until=NULL,last_error=NULL,updated_at=?2 WHERE id=?3 AND state='claimed' AND lease_until=?4`,
      [messageId, stamp, current.delivery, lease]);
    if (!sent.changes) {
      // An edit may have cancelled the reminder while the HTTP request was in flight.
      await bot.edit(messageId, '已取消');
    }
  }
}
