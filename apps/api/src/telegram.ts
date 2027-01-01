import { z } from 'zod';
import {
  FolioEngine, FolioError, MAX_ATTACHMENT_BYTES, OWNER_PRINCIPAL, snoozeTime, timingSafeEqualStr,
  atLocalTime, localDate, shiftDate, type AuthPrincipal, type ReminderChange, type RemindTier, type SnoozePreset,
} from '@folio/core';

export interface TelegramEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  FOLIO_PUBLIC_URL?: string;
}

export function normalizePublicUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.pathname === '/' && !parsed.search && !parsed.hash ? parsed.origin : parsed.toString();
  } catch {
    return null;
  }
}

const API = 'https://api.telegram.org';
const file = z.object({
  file_id: z.string(), file_size: z.number().optional(), file_name: z.string().optional(),
  mime_type: z.string().optional(), duration: z.number().optional(),
});
const message = z.object({
  message_id: z.number().int(), chat: z.object({ type: z.string(), id: z.number().int() }),
  text: z.string().optional(), caption: z.string().optional(), photo: z.array(file).optional(),
  document: file.optional(), voice: file.optional(),
});
const update = z.object({
  update_id: z.number().int().safe(),
  message: message.optional(),
  callback_query: z.object({
    id: z.string(), data: z.string(), message, from: z.object({ id: z.number().int() }).optional(),
  }).optional(),
});
type Callback = NonNullable<z.infer<typeof update>['callback_query']>;
type Markup = { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };

export class TelegramHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterSec?: number) {
    super('Telegram HTTP ' + status);
  }
}

export function deliveryFailure(err: unknown, attempts: number, now: number): [string, string | null, string] {
  if (!(err instanceof TelegramHttpError)) return ['unknown', null, 'outcome_unknown'];
  const retryable = (err.status === 429 || (err.status >= 500 && err.status < 600)) && attempts < 3;
  const delay = err.retryAfterSec ? Math.min(600, Math.max(5, err.retryAfterSec)) * 1000 : 60_000 * 2 ** (attempts - 1);
  return ['failed', retryable ? new Date(now + delay).toISOString() : null, 'HTTP ' + err.status];
}

export const BRIEFING_WINDOW_MS = 30 * 60_000;
export const openFolioButton = (publicUrl?: string | null) => {
  const safeUrl = normalizePublicUrl(publicUrl);
  return safeUrl ? { text: '打开 Folio', url: safeUrl } : null;
};
export const telegramTitle = (title: string) => [...title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()].slice(0, 100).join('');

export function reminderMessage(item: {
  id: string; title: string; visibility: string; aiHidden: boolean; remindAt: string;
  remindTier: RemindTier;
}, timezone: string, dayStartTime: string, nudge = false, publicUrl?: string | null): { text: string; markup?: Markup } {
  if (item.visibility === 'private' || item.aiHidden) {
    const btn = openFolioButton(publicUrl);
    return {
      text: nudge ? '⏰ 有一项私密强提醒仍未处理' :
        item.remindTier === 'alarm' ? '🔔 有一项私密强提醒到了时间' : '有一项私密提醒到了时间',
      ...(btn ? { markup: { inline_keyboard: [[btn]] } } : {}),
    };
  }
  const title = telegramTitle(item.title);
  const prefix = nudge ? '⏰ 跟进提醒（仍未处理）\n' : item.remindTier === 'alarm' ? '🔔 强提醒\n' : '';
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(Date.parse(item.remindAt));
  return {
    text: prefix + title + '\n' + time,
    markup: { inline_keyboard: [[
      { text: '完成', callback_data: 'rem:done:' + item.id },
      { text: '15 分钟', callback_data: 'rem:s15m:' + item.id },
      { text: '1 小时', callback_data: 'rem:s1h:' + item.id },
    ], [
      { text: '下次开盘 ' + dayStartTime, callback_data: 'rem:snext:' + item.id },
    ]] },
  };
}

export async function snooze(engine: FolioEngine, principal: AuthPrincipal, itemId: string,
  input: { preset: SnoozePreset } | { remindAt: string }, etag?: string) {
  const item = await engine.getItemDetail(principal, itemId);
  const settings = await engine.getSettings();
  const remindAt = 'preset' in input ? snoozeTime(input.preset, settings.timezone, Date.now(), settings) : input.remindAt;
  if (['done', 'archived', 'wont_do'].includes(item.status) || Date.parse(remindAt) <= Date.now()) {
    throw new FolioError({ type: 'invalid_snooze', message: 'An open item and a future time are required.', httpStatus: 400, exitCode: 2 });
  }
  const res = await engine.updateItem(principal, itemId, { remindAt, ifMatchEtag: etag ?? item.etag });
  if (res.mode !== 'applied') throw new Error('Owner access required');
  return res;
}

export class TelegramBot {
  constructor(private readonly env: TelegramEnv) {}

  get configured() {
    return Boolean(this.env.TELEGRAM_BOT_TOKEN && this.env.TELEGRAM_CHAT_ID);
  }

  get publicUrl(): string | null {
    return normalizePublicUrl(this.env.FOLIO_PUBLIC_URL);
  }

  private async call(method: 'sendMessage' | 'editMessageText' | 'answerCallbackQuery' | 'getFile', body: object) {
    if (!this.configured) throw new Error('Telegram not configured');
    const res = await fetch(API + '/bot' + this.env.TELEGRAM_BOT_TOKEN + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 300 && res.status < 400) throw new TelegramHttpError(res.status);
    if (!res.ok) {
      let retryAfter: number | undefined;
      const hdr = Number(res.headers.get('retry-after'));
      if (Number.isFinite(hdr) && hdr > 0) retryAfter = hdr;
      try {
        const errJson = (await res.json()) as { parameters?: { retry_after?: number } };
        if (typeof errJson?.parameters?.retry_after === 'number' && errJson.parameters.retry_after > 0) {
          retryAfter = errJson.parameters.retry_after;
        }
      } catch {
        // ignore non-json error body
      }
      throw new TelegramHttpError(res.status, retryAfter);
    }
    const payload = z.object({
      ok: z.boolean(),
      result: z.unknown(),
      error_code: z.number().optional(),
      parameters: z.object({ retry_after: z.number().optional() }).optional(),
    }).parse(await res.json());
    if (!payload.ok) throw new TelegramHttpError(payload.error_code ?? 400, payload.parameters?.retry_after);
    return payload.result;
  }

  async send(text: string, reply_markup?: Markup) {
    const result = await this.call('sendMessage', {
      chat_id: this.env.TELEGRAM_CHAT_ID, text, link_preview_options: { is_disabled: true }, reply_markup,
    });
    return String(z.object({ message_id: z.number().int() }).parse(result).message_id);
  }

  async edit(id: string, text: string) {
    await this.call('editMessageText', {
      chat_id: this.env.TELEGRAM_CHAT_ID, message_id: Number(id), text, reply_markup: { inline_keyboard: [] },
    }).catch(() => { /* A deleted or expired message must not block a committed change. */ });
  }

  async onChange({ messageIds, reason }: ReminderChange) {
    if (!this.configured) return;
    const text = reason === 'done' ? '✅ 已完成' : reason === 'snoozed' ? '⏰ 已推迟' : '已取消';
    await Promise.all(messageIds.map(id => this.edit(id, text)));
  }

  private async download(media: z.infer<typeof file>) {
    if ((media.file_size ?? 0) > MAX_ATTACHMENT_BYTES) return null;
    const info = z.object({ file_path: z.string(), file_size: z.number().optional() })
      .parse(await this.call('getFile', { file_id: media.file_id }));
    if ((info.file_size ?? 0) > MAX_ATTACHMENT_BYTES) return null;
    if (!info.file_path.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) {
      throw new Error('Invalid Telegram file path');
    }
    const res = await fetch(API + '/file/bot' + this.env.TELEGRAM_BOT_TOKEN + '/' + info.file_path, {
      redirect: 'manual', signal: AbortSignal.timeout(20_000),
    });
    if (res.status >= 300 && res.status < 400) throw new Error('Redirect rejected for Telegram file');
    if (!res.ok || !res.body) throw new Error('Unable to download Telegram file');
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (Number(res.headers.get('content-length')) > MAX_ATTACHMENT_BYTES) {
      await reader.cancel();
      return null;
    }
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_ATTACHMENT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private async capture(engine: FolioEngine, msg: z.infer<typeof message>, updateId: number) {
    const media = msg.photo?.at(-1) ?? msg.document ?? msg.voice;
    const kind = msg.photo?.length ? 'image' : msg.document ? 'file' : msg.voice ? 'voice' : 'text';
    const label = { image: '图片', file: '文档', voice: '语音', text: '' }[kind];
    const rawText = msg.text || msg.caption || label;
    if (!rawText) return;
    const { capture } = await engine.appendCapture(OWNER_PRINCIPAL, {
      rawText, kind, sourceChannel: 'telegram', idempotencyKey: 'tg:' + updateId,
    });
    let suffix = '';
    if (media) {
      suffix = '（' + label + '）';
      const existing = await engine.listAttachments(OWNER_PRINCIPAL, { captureId: capture.id });
      if (!existing.length) {
        const bytes = await this.download(media);
        if (bytes) {
          try {
            await engine.createAttachment(OWNER_PRINCIPAL, {
              bytes, captureId: capture.id, filename: media.file_name ??
                (kind === 'voice' ? 'voice.ogg' : kind === 'image' ? 'photo.jpg' : 'document'),
              mimeType: media.mime_type ?? (kind === 'voice' ? 'audio/ogg' : kind === 'image' ? 'image/jpeg' : 'application/octet-stream'),
              durationMs: media.duration ? media.duration * 1000 : null,
            });
          } catch (err) {
            if (err instanceof FolioError && err.httpStatus >= 400 && err.httpStatus < 500) {
              suffix = '（' + label + '为空或不受支持，附件未保存）';
            } else {
              throw err;
            }
          }
        } else suffix = '（' + label + '超过 15 MiB，附件未保存）';
      }
    }
    await this.send('已收 #' + capture.receiptNo + suffix, { inline_keyboard: [[
      { text: '加入今日', callback_data: 'cap:today:' + capture.id },
      { text: '搁置', callback_data: 'cap:park:' + capture.id },
    ]] }).catch(() => { /* The capture is durable even if Telegram cannot display its receipt. */ });
  }

  private async callback(engine: FolioEngine, cb: Callback) {
    const id = String(cb.message.message_id);
    const match = /^(rem:(?:done|s15m|s1h|snext|stmr)|brf:carry|cap:(?:today|park)):([A-Za-z0-9_-]+)$/.exec(cb.data);
    if (!match) return false;
    const action = match[1], target = match[2]!;
    if (action === 'brf:carry') {
      const { timezone, eveningTime } = await engine.getSettings();
      const now = Date.now();
      const today = localDate(timezone, now);
      if (target !== today && (target !== shiftDate(today, -1) ||
          now > Date.parse(atLocalTime(target, timezone, eveningTime)) + BRIEFING_WINDOW_MS)) return false;
      const row = await engine.db.get<{ carry_items_json: string }>(
        `SELECT carry_items_json FROM briefing_deliveries WHERE workspace_date=?1 AND kind='evening'
         AND channel='telegram' AND state='sent' AND external_message_id=?2 AND carry_items_json IS NOT NULL`, [target, id]);
      if (!row) return false;
      const versions = new Map(z.array(z.tuple([z.string(), z.string()])).parse(JSON.parse(row.carry_items_json)));
      const items = await engine.carryover(OWNER_PRINCIPAL, 'tomorrow', undefined, versions);
      await engine.db.run(`UPDATE briefing_deliveries SET carry_items_json=NULL WHERE workspace_date=?1
        AND kind='evening' AND channel='telegram' AND external_message_id=?2`, [target, id]);
      await this.edit(id, items.length ? `已将 ${items.length} 项顺延到明天` : '没有可顺延的事项');
      return true;
    }
    if (action?.startsWith('cap:')) {
      const cap = await engine.getCaptureById(OWNER_PRINCIPAL, target);
      if (cap.sourceChannel !== 'telegram' || cap.triageState !== 'raw' || cap.visibility !== 'standard') return false;
      const today = action === 'cap:today';
      await engine.triageCapture(OWNER_PRINCIPAL, {
        captureId: target, markState: today ? 'triaged' : 'parked',
        items: today ? [{ title: cap.rawText.slice(0, 500), horizon: 'today', idempotencyKey: 'tg:today:' + target }] : [],
      });
      await this.edit(id, today ? '已加入今日' : '已搁置');
      return true;
    }
    // Bind the button to the currently active delivery so old messages cannot change a new schedule.
    const active = await engine.db.get<{ etag: string }>(
      `SELECT i.etag FROM items i JOIN reminder_deliveries d ON i.id=d.item_id AND i.remind_at=d.remind_at
       JOIN lists l ON i.list_slug=l.slug WHERE i.id=?1 AND d.channel IN ('telegram','telegram_nudge') AND d.state='sent'
       AND i.remind_tier!='passive' AND (d.channel='telegram' OR i.remind_tier='alarm')
       AND d.external_message_id=?2 AND i.status NOT IN ('done','archived','wont_do')
       AND i.visibility='standard' AND l.ai_hidden=0`, [target, id]);
    if (!active) return false;
    if (action === 'rem:done') {
      await engine.updateItem(OWNER_PRINCIPAL, target, { status: 'done', ifMatchEtag: active.etag });
    } else {
      const preset = action === 'rem:s15m' ? '15m' : action === 'rem:snext' ? 'next_start' :
        action === 'rem:s1h' ? '1h' : 'tomorrow_9am';
      await snooze(engine, OWNER_PRINCIPAL, target, { preset }, active.etag);
    }
    return true;
  }

  async webhook(engine: FolioEngine, request: Request): Promise<200 | 403 | 503> {
    const secret = this.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) return 503;
    if (!timingSafeEqualStr(request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '', secret)) return 403;
    if (!this.configured) return 503;
    const parsed = update.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return 200;
    const { message: msg, callback_query: cb, update_id: updateId } = parsed.data;
    const chat = (cb?.message ?? msg)?.chat;
    if (chat?.type !== 'private' || String(chat.id) !== String(this.env.TELEGRAM_CHAT_ID) ||
      (cb?.from && cb.from.id !== chat.id)) return 200;
    if (cb) {
      const inserted = await engine.db.run('INSERT OR IGNORE INTO telegram_updates(update_id,processed_at) VALUES (?1,?2)',
        [updateId, new Date().toISOString()]);
      if (!inserted.changes) return 200;
      try {
        let applied = false;
        try {
          applied = await this.callback(engine, cb);
        } catch (err) {
          if (!(err instanceof FolioError && err.httpStatus < 500)) throw err;
        } finally {
          await this.call('answerCallbackQuery', { callback_query_id: cb.id, text: applied ? '已更新' : '操作已失效' })
            .catch(() => { /* Callback answers expire independently of item writes. */ });
        }
      } catch {
        await engine.db.run('DELETE FROM telegram_updates WHERE update_id=?1', [updateId]);
        return 503;
      }
      return 200;
    }
    if (msg) {
      const already = await engine.db.get<{ update_id: number }>(
        'SELECT update_id FROM telegram_updates WHERE update_id=?1',
        [updateId]
      );
      if (already) return 200;
      try {
        await this.capture(engine, msg, updateId);
      } catch {
        return 503;
      }
      await engine.db.run('INSERT OR IGNORE INTO telegram_updates(update_id,processed_at) VALUES (?1,?2)',
        [updateId, new Date().toISOString()]);
    }
    return 200;
  }
}
