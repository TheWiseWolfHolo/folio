import { prefixedId, FolioEngine, type RemindTier, type SqlAdapter } from '@folio/core';
import { deliveryFailure, reminderMessage, TelegramBot } from './telegram.js';
import { briefingWakeups, deliverBriefings } from './briefing.js';

const STALE_FLOOR_MS = 24 * 60 * 60_000;
const NUDGE_WINDOW_MS = 60 * 60_000;
const millis = (column: string) => `ROUND((julianday(${column})-2440587.5)*86400000)`;
// Only a primary sent as an alarm creates a follow-up slot. Later tier upgrades cannot synthesize one.
const candidates = `SELECT i.id,i.remind_at,
    CASE WHEN p.id IS NULL THEN 'telegram' ELSE 'telegram_nudge' END AS channel,
    CASE WHEN p.id IS NOT NULL THEN ${millis('p.updated_at')}+900000
         ELSE ${millis('i.remind_at')}+CASE WHEN EXISTS (
           SELECT 1 FROM device_reminder_acks a WHERE a.item_id=i.id AND a.remind_at=i.remind_at)
           THEN 900000 ELSE 0 END END AS due
  FROM items i LEFT JOIN reminder_deliveries p ON p.item_id=i.id AND p.remind_at=i.remind_at
    AND p.channel='telegram' AND p.state='sent'
  WHERE i.status NOT IN ('done','wont_do','archived') AND i.remind_at IS NOT NULL
    AND i.remind_tier!='passive' AND (p.id IS NULL OR i.remind_tier='alarm')
    AND CASE WHEN p.id IS NULL THEN ${millis('i.remind_at')}>=?1-${STALE_FLOOR_MS}
             ELSE ${millis('p.updated_at')}>=?1-${NUDGE_WINDOW_MS} END`;
const wakeups = `SELECT c.*,
  CASE WHEN d.state='claimed' THEN ${millis('d.lease_until')}
       WHEN d.state='failed' THEN MAX(c.due, ${millis('d.lease_until')})
       ELSE c.due END AS wake
  FROM (${candidates}) c LEFT JOIN reminder_deliveries d
    ON c.id=d.item_id AND c.remind_at=d.remind_at AND d.channel=c.channel
  WHERE (d.id IS NULL AND c.channel='telegram') OR d.state IN ('pending','claimed') OR
    (d.state='failed' AND d.attempts<3 AND d.lease_until IS NOT NULL)`;

export async function nextWakeup(db: SqlAdapter, now = Date.now(), bot?: TelegramBot) {
  if (bot && !bot.configured) return null;
  const row = await db.get<{ ms: number | null }>(`SELECT MIN(wake) AS ms FROM (${wakeups})`, [now]);
  let next = row?.ms ?? null;
  if (bot) {
    const engine = new FolioEngine({ db });
    for (const alarm of await briefingWakeups(engine, await engine.getSettings(), now)) {
      if (next === null || alarm.wake < next) next = alarm.wake;
    }
  }
  return next;
}

export async function deliverDue(engine: FolioEngine, bot: TelegramBot, at?: number) {
  if (!bot.configured) return;
  const clock = () => at ?? Date.now();
  const now = clock();
  const db = engine.db;
  const stamp = new Date(now).toISOString();
  // A crash after sendMessage may have delivered the message. Do not recycle an ambiguous lease.
  await db.run(`UPDATE reminder_deliveries SET state='unknown', lease_until=NULL, last_error='lease_expired', updated_at=?1
                WHERE channel IN ('telegram','telegram_nudge') AND state='claimed' AND lease_until<=?1`, [stamp]);
  const ready = await db.all<{ id: string; remind_at: string; channel: string }>(
    `SELECT * FROM (${wakeups}) WHERE wake<=?1 ORDER BY wake,id`, [now]);
  const settings = await engine.getSettings();
  for (const row of ready) {
    const lease = new Date(clock() + 60_000).toISOString();
    const claim = await db.run(`INSERT INTO reminder_deliveries(id,item_id,remind_at,channel,state,lease_until,attempts,created_at,updated_at)
      SELECT ?2,id,remind_at,channel,'claimed',?3,1,?4,?4 FROM (${candidates})
      WHERE id=?5 AND remind_at=?6 AND channel=?7 AND due<=?1
      ON CONFLICT(item_id,remind_at,channel) DO UPDATE SET
        state='claimed',lease_until=excluded.lease_until,attempts=attempts+1,updated_at=excluded.updated_at
      WHERE state='pending' OR (state='failed' AND attempts<3 AND lease_until<=?4)`,
      [now, prefixedId('dlv'), lease, stamp, row.id, row.remind_at, row.channel]);
    if (!claim.changes) continue;
    const current = await db.get<{
      id: string; title: string; visibility: string; hidden: number; attempts: number; delivery: string; tier: RemindTier;
    }>(`SELECT i.id,i.title,i.visibility,i.remind_tier AS tier,COALESCE(l.ai_hidden,1) AS hidden,d.attempts,d.id AS delivery
       FROM (${candidates}) c JOIN items i ON c.id=i.id LEFT JOIN lists l ON i.list_slug=l.slug
       JOIN reminder_deliveries d ON d.item_id=c.id AND d.remind_at=c.remind_at AND d.channel=c.channel
       WHERE c.id=?2 AND c.remind_at=?3 AND c.channel=?4 AND c.due<=?1 AND d.state='claimed' AND d.lease_until=?5`,
       [clock(), row.id, row.remind_at, row.channel, lease]);
    if (!current) {
      await db.run(`UPDATE reminder_deliveries SET state='pending',attempts=attempts-1,lease_until=NULL
        WHERE item_id=?1 AND remind_at=?2 AND channel=?3 AND state='claimed' AND lease_until=?4`,
        [row.id, row.remind_at, row.channel, lease]);
      continue;
    }
    const { text, markup } = reminderMessage({
      id: current.id, title: current.title, visibility: current.visibility, remindTier: current.tier,
      aiHidden: Boolean(current.hidden), remindAt: row.remind_at,
    }, settings.timezone, settings.dayStartTime, row.channel === 'telegram_nudge', bot.publicUrl);
    let messageId: string;
    try {
      messageId = await bot.send(text, markup);
    } catch (err) {
      const failure = deliveryFailure(err, current.attempts, now);
      await db.run(`UPDATE reminder_deliveries SET state=?1,lease_until=?2,last_error=?3,updated_at=?4
                    WHERE id=?5 AND state='claimed' AND lease_until=?6`,
        [...failure, stamp, current.delivery, lease]);
      continue;
    }
    const deliveredAt = new Date(clock()).toISOString();
    const writes = [{
      sql: `UPDATE reminder_deliveries SET state='sent',external_message_id=?1,
            lease_until=NULL,last_error=NULL,updated_at=?2 WHERE id=?3 AND state='claimed' AND lease_until=?4`,
      params: [messageId, deliveredAt, current.delivery, lease],
    }];
    if (row.channel === 'telegram' && current.tier === 'alarm') {
      writes.push({
        sql: `INSERT INTO reminder_deliveries(id,item_id,remind_at,channel,state,created_at,updated_at)
              SELECT ?1,i.id,i.remind_at,'telegram_nudge','pending',?2,?2 FROM items i
              JOIN reminder_deliveries p ON p.item_id=i.id AND p.remind_at=i.remind_at
              WHERE p.id=?3 AND p.state='sent' AND p.external_message_id=?4 AND i.remind_tier='alarm'
              ON CONFLICT(item_id,remind_at,channel) DO NOTHING`,
        params: [prefixedId('dlv'), deliveredAt, current.delivery, messageId],
      });
    }
    const [sent] = await db.batch(writes);
    if (!sent?.changes) {
      // An edit may have cancelled the reminder while the HTTP request was in flight.
      await bot.edit(messageId, '已取消');
    }
  }
  await deliverBriefings(engine, bot, settings, clock());
}
