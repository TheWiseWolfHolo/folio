import { atLocalTime, localDate, prefixedId, shiftDate, type FolioEngine, type WorkspaceSettings } from '@folio/core';
import { BRIEFING_WINDOW_MS, openFolioButton, TelegramBot, telegramTitle, deliveryFailure } from './telegram.js';

export type BriefingKind = 'morning' | 'evening';

export async function briefingMessage(engine: FolioEngine, kind: BriefingKind, timezone: string, now: number, test = false, publicUrl?: string | null) {
  const date = localDate(timezone, now);
  const morning = kind === 'morning';
  const items = (await engine.briefingItems(timezone, now)).filter(row => !morning || row.group !== 'tomorrow');
  if (!test && !items.length) return null;
  const visible = items.filter(row => row.title !== null);
  const hidden = items.length - visible.length;
  const lines = [(test ? '[测试] ' : '') + (morning ? '今日开盘' : '晚间简报') + ' · ' + date];
  const sections = morning ? ['逾期', '今日到期或提醒', '今日已排'] : ['今日剩余', '明日预告'];
  const groups = morning ? ['overdue', 'due', 'planned'] : ['remaining', 'tomorrow'];
  for (const [index, group] of groups.entries()) {
    const rows = visible.filter(row => group === 'remaining' ? row.group !== 'tomorrow' : row.group === group);
    if (!rows.length) continue;
    lines.push('', `${sections[index]}（${rows.length}）`);
    for (const row of rows.slice(0, 6)) lines.push('• ' + telegramTitle(row.title!));
    if (rows.length > 6) lines.push('还有 ' + (rows.length - 6) + ' 项');
  }
  if (hidden) lines.push('', `另有 ${hidden} 项私密事项，打开 Folio 查看`);
  if (!items.length) lines.push('暂无待办事项');
  const carry = morning || test ? [] : visible.filter(row => row.group !== 'tomorrow').map(row => [row.id, row.etag]);
  const openBtn = openFolioButton(publicUrl);
  const buttons: { text: string; callback_data?: string; url?: string }[] = [];
  if (carry.length) buttons.push({ text: '剩余顺延到明天', callback_data: 'brf:carry:' + date });
  if (openBtn) buttons.push(openBtn);
  return { text: lines.join('\n'), ...(buttons.length ? { markup: { inline_keyboard: [buttons] } } : {}), carry };
}

interface Slot {
  workspace_date: string;
  kind: BriefingKind;
  state: string;
  attempts: number;
  lease_until: string | null;
}

export async function briefingWakeups(engine: FolioEngine, settings: WorkspaceSettings, now: number) {
  const alarms: { kind: BriefingKind; date: string; target: number; wake: number }[] = [];
  if (!['telegram', 'both'].includes(settings.briefingChannel)) return alarms;
  const { timezone } = settings;
  const today = localDate(timezone, now);
  const yesterday = shiftDate(today, -1);
  const slots = await engine.db.all<Slot>(
    `SELECT workspace_date,kind,state,attempts,lease_until FROM briefing_deliveries
     WHERE workspace_date IN (?1,?2) AND channel='telegram'`, [yesterday, today]);
  for (const kind of ['morning', 'evening'] as const) {
    if (!(kind === 'morning' ? settings.morningBriefingEnabled : settings.eveningBriefingEnabled)) continue;
    const time = kind === 'morning' ? settings.dayStartTime : settings.eveningTime;
    for (const date of [yesterday, today, shiftDate(today, 1)]) {
      const target = Date.parse(atLocalTime(date, timezone, time));
      if (now > target + BRIEFING_WINDOW_MS) continue;
      const slot = slots.find(row => row.workspace_date === date && row.kind === kind);
      let wake = Math.max(target, now);
      if (slot) {
        const pending = slot.state === 'claimed' || (slot.state === 'failed' && slot.attempts < 3);
        if (!pending || !slot.lease_until) continue;
        wake = Math.max(wake, Date.parse(slot.lease_until));
      }
      if (wake > target + BRIEFING_WINDOW_MS) continue;
      alarms.push({ kind, date, target, wake });
      break;
    }
  }
  return alarms;
}

export async function deliverBriefings(engine: FolioEngine, bot: TelegramBot, settings: WorkspaceSettings, now: number) {
  const { db } = engine;
  const stamp = new Date(now).toISOString();
  await db.run(`UPDATE briefing_deliveries SET state='unknown',lease_until=NULL,last_error='lease_expired',updated_at=?1
    WHERE channel='telegram' AND state='claimed' AND lease_until<=?1`, [stamp]);
  for (const { kind, date, target, wake } of await briefingWakeups(engine, settings, now)) {
    if (wake > now) continue;
    const message = await briefingMessage(engine, kind, settings.timezone, target, false, bot.publicUrl);
    const lease = new Date(now + 60_000).toISOString();
    const claim = await db.run(`INSERT INTO briefing_deliveries
      (id,workspace_date,kind,channel,state,lease_until,attempts,created_at,updated_at)
      VALUES (?1,?2,?3,'telegram',?4,?5,?6,?7,?7)
      ON CONFLICT(workspace_date,kind,channel) DO UPDATE SET
        state=excluded.state,lease_until=excluded.lease_until,attempts=attempts+excluded.attempts,updated_at=excluded.updated_at,last_error=NULL
      WHERE state='failed' AND attempts<3 AND lease_until<=?7`,
      [prefixedId('brf'), date, kind, message ? 'claimed' : 'skipped', message ? lease : null, message ? 1 : 0, stamp]);
    if (!claim.changes || !message) continue;
    const slot = await db.get<{ id: string; attempts: number }>(
      `SELECT id,attempts FROM briefing_deliveries WHERE workspace_date=?1 AND kind=?2 AND channel='telegram'
       AND state='claimed' AND lease_until=?3`, [date, kind, lease]);
    if (!slot) continue;
    let messageId: string;
    try {
      messageId = await bot.send(message.text, message.markup);
    } catch (err) {
      const failure = deliveryFailure(err, slot.attempts, now);
      await db.run(`UPDATE briefing_deliveries SET state=?1,lease_until=?2,last_error=?3,updated_at=?4
        WHERE id=?5 AND state='claimed' AND lease_until=?6`, [...failure, stamp, slot.id, lease]);
      continue;
    }
    await db.run(`UPDATE briefing_deliveries SET state='sent',external_message_id=?1,carry_items_json=?2,
      lease_until=NULL,updated_at=?3 WHERE id=?4 AND state='claimed' AND lease_until=?5`,
      [messageId, message.carry.length ? JSON.stringify(message.carry) : null, stamp, slot.id, lease]);
  }
}
