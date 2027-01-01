import { ApiError } from './api';
import { dateInZone, daysBetween } from './dates';
import type { BriefingChannel, CaptureKind, EnergyLevel, Horizon, ItemBilling, ItemKind, ItemSchedule, ItemStatus, ListBucket, ListKind, RemindTier, TriageState, WriteMode } from './types';

export const LIST_KIND_LABELS: Record<ListKind, string> = {
  system: '系统',
  area: '领域',
  project: '项目',
  collection: '收藏',
};

export const HORIZON_LABELS: Record<Horizon, string> = {
  now: '现在',
  today: '今日',
  evening: '今晚',
  soon: '近期',
  someday: '以后',
  vault: '资料库',
};

export const KIND_LABELS: Record<ItemKind, string> = {
  task: '任务',
  idea: '灵感',
  reference: '资料',
  waiting_for: '跟进',
  project: '项目',
};

export const CAPTURE_KIND_LABELS: Record<CaptureKind, string> = {
  text: '文本',
  voice: '语音',
  link: '链接',
  image: '图片',
  file: '文件',
  clip: '剪藏',
};

export const TRIAGE_STATE_LABELS: Record<TriageState, string> = {
  raw: '待整理',
  proposed: '待确认',
  triaged: '已整理',
  parked: '已归档',
};

export const WRITE_MODE_LABELS: Record<WriteMode, string> = {
  direct_full: '全权直写',
  direct_safe: '直接整理',
  propose_only: '需确认',
  read_only: '只读',
};

export const REMIND_TIER_LABELS: Record<RemindTier, string> = {
  passive: '静默',
  standard: '提醒',
  alarm: '闹钟',
};

export const BRIEFING_CHANNEL_LABELS: Record<BriefingChannel, string> = {
  both: '两端',
  telegram: 'Telegram',
  ios: 'iPhone',
  off: '关闭',
};

export const STATUS_LABELS: Record<ItemStatus, string> = {
  inbox: '收件箱',
  open: '待处理',
  active: '进行中',
  blocked: '受阻',
  done: '已完成',
  wont_do: '不做',
  archived: '已归档',
};

export const ENERGY_LABELS: Record<EnergyLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

const PROPOSAL_STATUS_LABELS: Record<string, string> = {
  pending: '待确认',
  approved: '已确认',
  rejected: '已拒绝',
  conflicted: '已冲突',
};

const VISIBILITY_LABELS: Record<string, string> = {
  standard: '常规',
  private: '私密',
};

const ACCEPTANCE_LABELS: Record<string, string> = {
  accepted: '已采纳',
  proposed: '待确认',
  dismissed: '已忽略',
};

const API_ERROR_LABELS: Record<string, string> = {
  invalid_credentials: '访问口令不正确',
  rate_limit_exceeded: '尝试次数过多，请稍后再试',
  agent_writes_paused: 'Agent 写入已暂停',
  encryption_key_missing: '服务端尚未配置加密密钥',
  validation_error: '输入格式有误',
  etag_mismatch: '内容已被更新，请重试',
  passphrase_disabled: '口令登录已关闭，请通过 Cloudflare Access 验证',
  unauthorized: '登录已失效，请重新验证',
  not_found: '未找到对应内容',
  origin_denied: '请求来源未获允许',
  human_only_action: '此操作仅限本人执行',
  private_vault_restricted: '私密内容受限，无法访问',
  proposal_not_pending: '该修改建议已处理',
  insufficient_scope: '当前登录没有这项权限',
  invalid_snooze: '只能推迟到将来的时间',
  forbidden_rollback: '无权撤销该批次',
  etag_required: '内容版本缺失，请刷新后重试',
  conflict: '操作冲突，请重试',
  internal_error: '服务端出错，请稍后重试',
};

const CJK_RE = /[\u4e00-\u9fff]/;

export function formatUserError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.type === 'validation_error' && err.message) {
      if (err.message.startsWith('ttlDays:')) return '有效期须为 1–3650 天，留空即长期有效';
      if (err.message.startsWith('dailyWriteLimit:')) return '每日上限须在 1–20000 之间';
      if (err.message.startsWith('minuteWriteLimit:')) return '每分钟上限须在 1–600 之间';
      if (err.message.startsWith('scopes:')) return '请至少保留一项有效权限';
      if (err.message.startsWith('name:')) return '名称不能为空且不超过 80 字';
    }
    // Series conflicts come with a specific Chinese reason, e.g. a next occurrence that was already edited.
    if (err.type === 'conflict' && CJK_RE.test(err.message)) return err.message;
    const mapped = API_ERROR_LABELS[err.type];
    if (mapped) return mapped;
    if (err.status === 401) return '登录已失效，请重新验证';
    if (err.status === 412) return '内容已被更新，请重试';
    if (err.status === 429) return '尝试次数过多，请稍后再试';
    if (err.message && CJK_RE.test(err.message)) return err.message;
    return '请稍后重试';
  }
  if (err instanceof Error && err.message && CJK_RE.test(err.message)) {
    return err.message;
  }
  return '请稍后重试';
}

const DEFAULT_LIST_ZH: Record<string, string> = {
  inbox: '收件箱',
  focus: '主线',
  deploy: '发布与运维',
  ai: 'AI 与工具',
  fixes: '修补与琐事',
  reading: '阅读与资料',
  concepts: '灵感与构想',
  people: '人际与跟进',
  health: '健康与作息',
  private: '私密',
};

const DEFAULT_LEGACY_EN: Record<string, string> = {
  inbox: 'Inbox',
  focus: 'Focus',
  deploy: 'Deploy',
  ai: 'AI',
  fixes: 'Fixes',
  reading: 'Reading',
  concepts: 'Concepts',
  people: 'People',
  health: 'Health',
  private: 'Private Vault',
};

export function displayListName(listOrSlug: ListBucket | string, map?: Map<string, ListBucket>): string {
  if (typeof listOrSlug === 'string') {
    const found = map?.get(listOrSlug);
    if (found) return displayListName(found);
    return DEFAULT_LIST_ZH[listOrSlug] ?? listOrSlug;
  }
  const legacyEn = DEFAULT_LEGACY_EN[listOrSlug.slug];
  if (legacyEn && listOrSlug.name === legacyEn) {
    return DEFAULT_LIST_ZH[listOrSlug.slug] ?? listOrSlug.name;
  }
  return listOrSlug.name || DEFAULT_LIST_ZH[listOrSlug.slug] || listOrSlug.slug;
}

export function formatLocalDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatLocalDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(0, 16);
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return formatLocalDateTime(iso);
}

/** `1月31日`, with the year whenever it differs from the reference day. */
export function formatDay(date: string, today: string): string {
  const label = `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
  return date.slice(0, 4) === today.slice(0, 4) ? label : `${Number(date.slice(0, 4))}年${label}`;
}

const CURRENCY_SIGNS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  EUR: '€',
  GBP: '£',
  HKD: 'HK$',
  TWD: 'NT$',
  JPY: 'JP¥',
};

/** Keeps the stored decimal string untouched. */
export function formatMoney(amount: string, currency: string): string {
  const sign = CURRENCY_SIGNS[currency];
  return sign ? `${sign}${amount}` : `${currency} ${amount}`;
}

export function formatAuditFieldValue(field: string, value: unknown, listMap?: Map<string, ListBucket>): string {
  if (value === null || value === undefined || value === '') return '空';
  if (value === '[private]') return '私密内容';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (field === 'billing' && typeof value === 'object') {
    const b = value as Partial<ItemBilling>;
    if (b.amount && b.currency) return `${formatMoney(b.amount, b.currency)}${b.paymentAlias ? ` · ${b.paymentAlias}` : ''}`;
  }
  if (field === 'schedule' && typeof value === 'object') {
    const s = value as Partial<ItemSchedule>;
    if (s.surfaceMode === 'forecast_only') return '仅入账页（不主动提醒）';
    const basis = s.basis === 'reminder' ? '按提醒日' : '按截止日';
    const anchor = s.anchorDate ? ` ${s.anchorDate}` : '';
    const lead = s.leadDays && s.leadDays > 0 ? `提前 ${s.leadDays} 天` : '当天';
    const time = s.reminderLocalTime ? ` ${s.reminderLocalTime} 提醒` : '不设提醒';
    return `${basis}${anchor} · ${lead}${time}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '空';
    return value
      .map((entry) => {
        if (entry === '[private]') return '私密内容';
        const str = String(entry);
        return field === 'tags' || field === 'aiTags' ? `#${str}` : str;
      })
      .join('、');
  }
  const str = String(value);
  if (field === 'horizon') return HORIZON_LABELS[str as Horizon] ?? str;
  if (field === 'status') return STATUS_LABELS[str as ItemStatus] ?? PROPOSAL_STATUS_LABELS[str] ?? str;
  if (field === 'triageState') return TRIAGE_STATE_LABELS[str as TriageState] ?? str;
  if (field === 'kind') return KIND_LABELS[str as ItemKind] ?? CAPTURE_KIND_LABELS[str as CaptureKind] ?? LIST_KIND_LABELS[str as ListKind] ?? str;
  if (field === 'energyLevel') return ENERGY_LABELS[str as EnergyLevel] ?? str;
  if (field === 'visibility') return VISIBILITY_LABELS[str] ?? str;
  if (field === 'listSlug') return displayListName(str, listMap);
  if (field === 'acceptanceState') return ACCEPTANCE_LABELS[str] ?? str;
  if (field === 'effortMin') return `${str} 分钟`;
  if (
    field === 'operationCount' ||
    field === 'appliedCount' ||
    field === 'revertedCount' ||
    field === 'skippedConflictCount'
  ) {
    return `${str} 项`;
  }
  if (field === 'hardDeadlineAt' && str.length >= 10) return str.slice(0, 10);
  if (field === 'remindAt') return formatLocalDateTime(str);
  if (field === 'remindTier') return REMIND_TIER_LABELS[str as RemindTier] ?? str;
  if (field === 'recurrenceRule') return formatRecurrenceRule(str) ?? str;
  return str;
}

const WEEKDAY_ZH: Record<number, string> = {
  1: '一',
  2: '二',
  3: '三',
  4: '四',
  5: '五',
  6: '六',
  7: '日',
};

export function formatRecurrenceRule(rule: string | null | undefined, compact = false): string | null {
  if (!rule) return null;
  if (rule === 'daily') return '每天';
  if (rule === 'weekdays') return '工作日';
  if (rule.startsWith('weekly:')) {
    const days = rule
      .slice(7)
      .split(',')
      .map((s) => WEEKDAY_ZH[Number(s)])
      .filter(Boolean);
    if (days.length === 0) return '每周';
    return compact && days.length > 2 ? `每周${days.length}天` : `每周${days.join('、')}`;
  }
  if (rule.startsWith('monthly:')) {
    const d = Number(rule.slice(8));
    return Number.isFinite(d) ? (compact ? `每月${d}日` : `每月 ${d} 日`) : '每月';
  }
  if (rule.startsWith('every_months:')) {
    const [, n, d] = rule.split(':');
    const span = n === '3' ? '每季' : n === '6' ? '每半年' : `每 ${n} 月`;
    return compact ? `${span.replace(/ /g, '')}${d}日` : `${span} ${d} 日`;
  }
  if (rule.startsWith('yearly:')) {
    const m = Number(rule.slice(7, 9));
    const d = Number(rule.slice(10));
    return compact ? `每年${m}月${d}日` : `每年 ${m} 月 ${d} 日`;
  }
  if (rule.startsWith('after_done:')) {
    const n = Number(rule.slice(11));
    return Number.isFinite(n) ? (compact ? `隔${n}天` : `完成后隔 ${n} 天`) : '完成后重复';
  }
  return rule;
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatClock(iso: string, zone = ''): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  let fmt = clockFormatters.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(zone ? { timeZone: zone } : {}),
    });
    clockFormatters.set(zone, fmt);
  }
  const out = fmt.format(new Date(ms));
  return out.startsWith('24:') ? `00:${out.slice(3)}` : out;
}

export function formatRemindBadge(iso: string | null | undefined, zone = '', workspaceToday = ''): string | null {
  if (!iso || !Number.isFinite(Date.parse(iso))) return null;
  const today = /^\d{4}-\d{2}-\d{2}$/.test(workspaceToday) ? workspaceToday : dateInZone(new Date().toISOString(), zone);
  const day = dateInZone(iso, zone);
  const distance = daysBetween(today, day);
  const label =
    distance === 0 ? '今天' : distance === 1 ? '明天' : distance === -1 ? '昨天' : formatDay(day, today);
  return `${label} ${formatClock(iso, zone)}`;
}

export function isPastInstant(iso: string | null | undefined): boolean {
  return Boolean(iso) && Date.parse(iso!) <= Date.now();
}

export function formatAuditReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (trimmed === '[private]') return '私密内容';
  const triageMatch = trimmed.match(/^Triaged from capture #(\d+)$/i);
  if (triageMatch) {
    return `整理自收件箱 #${triageMatch[1]!.padStart(3, '0')}`;
  }
  if (/^High-impact change routed to human review$/i.test(trimmed)) {
    return '涉及重要修改，已转交人工确认';
  }
  if (/^Approved proposal\b/i.test(trimmed)) {
    return '已确认修改建议';
  }
  if (/^Human subsequently edited this item/i.test(trimmed)) {
    return '条目已被手动修改，已保留';
  }
  if (/^Item moved to protected\/private partition/i.test(trimmed)) {
    return '条目已移至私密清单，已保留';
  }
  if (/^Field '[^']+' was modified after run\b/i.test(trimmed)) {
    return '该字段已有较新修改，已跳过以保留手动编辑';
  }
  return trimmed;
}
