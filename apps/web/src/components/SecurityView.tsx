import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { encode as encodeQr } from 'uqr';
import { api } from '../lib/api';
import { BRIEFING_CHANNEL_LABELS, displayListName, formatLocalDate, formatLocalDateTime, WRITE_MODE_LABELS } from '../lib/format';
import type { BriefingChannel, CapabilityTokenRecord, ListBucket, PushStatusResponse, WorkspaceSettings, WriteMode } from '../lib/types';

function sanitizePositiveIntInput(raw: string, maxDigits = 5): string {
  const digits = raw.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, maxDigits);
  return digits === '0' ? '' : digits;
}

function PairingQrSvg({ value }: { value: string }) {
  const { size, path } = useMemo(() => {
    const qr = encodeQr(value, { ecc: 'M', border: 2 });
    const parts: string[] = [];
    for (let y = 0; y < qr.size; y++) {
      const row = qr.data[y];
      if (!row) continue;
      for (let x = 0; x < qr.size; x++) {
        if (row[x]) parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
    return { size: qr.size, path: parts.join('') };
  }, [value]);

  return (
    <svg
      className="token-pair-qr"
      viewBox={`0 0 ${size} ${size}`}
      width={132}
      height={132}
      role="img"
      aria-label="设备配对二维码"
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#FFFFFF" />
      <path d={path} fill="#141311" />
    </svg>
  );
}

interface SecurityViewProps {
  settings: WorkspaceSettings;
  lists: ListBucket[];
  onToggleKillSwitch: (enabled: boolean) => Promise<void>;
  onUpdateCapacity: (limit: number) => Promise<void>;
  onUpdateRhythm: (
    patch: Partial<
      Pick<
        WorkspaceSettings,
        'dayStartTime' | 'eveningTime' | 'morningBriefingEnabled' | 'eveningBriefingEnabled' | 'briefingChannel'
      >
    >
  ) => Promise<void>;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
  notificationsEnabled: boolean;
  onToggleNotifications: (enabled: boolean) => void;
  pushStatus?: PushStatusResponse | null;
  onRefreshPushStatus?: () => Promise<void>;
}

const ALL_AGENT_SCOPES = [
  'capture:append',
  'capture:read',
  'inbox:read',
  'tasks:read',
  'vault:read',
  'tasks:create',
  'tasks:annotate',
  'tasks:organize',
  'tasks:complete',
  'tasks:archive',
  'lists:manage',
  'proposals:create',
  'proposals:read',
  'runs:rollback',
  'billing:read',
  'billing:write',
];

const ALL_DEVICE_SCOPES = [
  ...ALL_AGENT_SCOPES,
  'proposals:approve',
  'vault:delete',
  'tokens:admin',
  'settings:admin',
  'export:all',
  'private:access',
  'realtime:sync',
];

const READ_SCOPES = ['capture:read', 'inbox:read', 'tasks:read', 'vault:read', 'proposals:read', 'billing:read'];

const ROLE_PRESETS: Array<{
  id: string;
  title: string;
  desc: string;
  defaultName: string;
  kind: 'cap' | 'ro' | 'agt' | 'pat';
  writeMode: WriteMode;
  scopes: string[];
  daily: number;
  minute?: number;
  ttlDays?: string;
}> = [
  {
    id: 'device',
    title: '个人设备',
    desc: '本人 iPhone 或桌面端直连，含私密清单与实时同步，禁用 MCP 访问',
    defaultName: '我的 iPhone',
    kind: 'pat',
    writeMode: 'direct_safe',
    scopes: ALL_DEVICE_SCOPES,
    daily: 10000,
    minute: 120,
    ttlDays: '365',
  },
  {
    id: 'shortcut',
    title: '快捷指令',
    desc: '仅写收件箱，无读取权限',
    defaultName: 'iPhone 快捷指令',
    kind: 'cap',
    writeMode: 'direct_safe',
    scopes: ['capture:append'],
    daily: 200,
  },
  {
    id: 'steward',
    title: '全权直写',
    desc: '可直接修改原文、截止日、提醒与周期并管理清单账单，按批次留痕随时可撤销；私密清单仍隔离',
    defaultName: '核心管家',
    kind: 'agt',
    writeMode: 'direct_full',
    scopes: ALL_AGENT_SCOPES,
    daily: 1000,
    minute: 60,
    ttlDays: '365',
  },
  {
    id: 'assistant',
    title: '云端助手',
    desc: '整理待办备注，改原文需确认',
    defaultName: '云端助手',
    kind: 'agt',
    writeMode: 'direct_safe',
    scopes: [
      'capture:append',
      'capture:read',
      'inbox:read',
      'tasks:read',
      'tasks:create',
      'tasks:annotate',
      'proposals:create',
      'proposals:read',
      'runs:rollback',
    ],
    daily: 300,
  },
  {
    id: 'propose',
    title: '仅提建议',
    desc: '所有修改均先交给你确认',
    defaultName: '审阅助手',
    kind: 'agt',
    writeMode: 'propose_only',
    scopes: ['capture:read', 'tasks:read', 'tasks:organize', 'proposals:create', 'proposals:read'],
    daily: 150,
  },
  {
    id: 'readonly',
    title: '只读访问',
    desc: '仅查询与检索，无写入权限',
    defaultName: '只读客户端',
    kind: 'ro',
    writeMode: 'read_only',
    scopes: ['capture:read', 'tasks:read', 'vault:read', 'proposals:read'],
    daily: 1,
  },
];

const EXTRA_CAPABILITIES: Array<{ scope: string; label: string }> = [
  { scope: 'lists:manage', label: '管理清单与分组' },
  { scope: 'tasks:organize', label: '调整清单与时间' },
  { scope: 'tasks:complete', label: '标记完成' },
  { scope: 'tasks:archive', label: '归档条目' },
  { scope: 'runs:rollback', label: '允许自我撤销' },
  { scope: 'billing:read', label: '查看续费账单' },
  { scope: 'billing:write', label: '编辑续费账单' },
];

/** Plain-language switches a token kind can carry. A read-only client can only ever look at bills. */
const extraCapabilitiesFor = (kind: string) =>
  kind === 'agt' ? EXTRA_CAPABILITIES : kind === 'ro' ? EXTRA_CAPABILITIES.filter((c) => c.scope === 'billing:read') : [];

const DEFAULT_AGENT_PRESET = ROLE_PRESETS.find((p) => p.id === 'assistant') ?? ROLE_PRESETS[0]!;

export function SecurityView({
  settings,
  lists,
  onToggleKillSwitch,
  onUpdateCapacity,
  onUpdateRhythm,
  onNotify,
  onError,
  notificationsEnabled,
  onToggleNotifications,
  pushStatus = null,
  onRefreshPushStatus,
}: SecurityViewProps) {
  const [notifPerm, setNotifPerm] = useState<NotificationPermission>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'denied'
  );
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [briefingTestBusy, setBriefingTestBusy] = useState<'morning' | 'evening' | null>(null);
  const [dayStartDraft, setDayStartDraft] = useState(settings.dayStartTime ?? '11:00');
  const [eveningDraft, setEveningDraft] = useState(settings.eveningTime ?? '21:00');
  const [tokens, setTokens] = useState<CapabilityTokenRecord[]>([]);
  const [loadedTokens, setLoadedTokens] = useState(false);
  const [backups, setBackups] = useState<{
    backend: string;
    objects: Array<{ key: string; size: number; uploadedAt?: string }>;
  }>({
    backend: 'cloudflare-r2',
    objects: [],
  });
  const [forgeOpen, setForgeOpen] = useState(false);
  const [activePreset, setActivePreset] = useState(DEFAULT_AGENT_PRESET.id);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'cap' | 'ro' | 'agt' | 'pat'>(DEFAULT_AGENT_PRESET.kind);
  const [writeMode, setWriteMode] = useState<WriteMode>(DEFAULT_AGENT_PRESET.writeMode);
  const [scopes, setScopes] = useState<string[]>(DEFAULT_AGENT_PRESET.scopes);
  const [dailyLimitInput, setDailyLimitInput] = useState('300');
  const [minuteLimit, setMinuteLimit] = useState(30);
  const [ttlDays, setTtlDays] = useState('90');
  const [revealedToken, setRevealedToken] = useState<{ token: string; name: string; kind: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Inline editor state for existing active tokens
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editWriteMode, setEditWriteMode] = useState<WriteMode>('direct_safe');
  const [editScopes, setEditScopes] = useState<string[]>([]);
  const [editDailyInput, setEditDailyInput] = useState('300');
  const [editTtlMode, setEditTtlMode] = useState<'keep' | 'forever' | 'days'>('keep');
  const [editTtlDays, setEditTtlDays] = useState('90');
  const [editSaving, setEditSaving] = useState(false);

  async function refresh() {
    try {
      const [tRes, bRes] = await Promise.all([api.listTokens(), api.listBackups()]);
      setTokens(tRes.tokens);
      setBackups({ backend: bRes.backend, objects: bRes.objects });
      if (!loadedTokens) {
        setLoadedTokens(true);
        if (tRes.tokens.length === 0) setForgeOpen(true);
      }
    } catch (err) {
      onError(err);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    setDayStartDraft(settings.dayStartTime ?? '11:00');
  }, [settings.dayStartTime]);

  useEffect(() => {
    setEveningDraft(settings.eveningTime ?? '21:00');
  }, [settings.eveningTime]);

  function applyPreset(p: (typeof ROLE_PRESETS)[number]) {
    setActivePreset(p.id);
    if (!name.trim() || ROLE_PRESETS.some((x) => x.defaultName === name.trim())) {
      setName(p.defaultName);
    }
    setKind(p.kind);
    setWriteMode(p.writeMode);
    setScopes(p.scopes);
    setDailyLimitInput(String(p.daily));
    setMinuteLimit(p.minute ?? 30);
    if (p.kind === 'pat') setTtlDays('');
    else if (p.ttlDays !== undefined) setTtlDays(p.ttlDays);
    else if (!ttlDays || ttlDays === '365') setTtlDays('90');
  }

  function startEditToken(t: CapabilityTokenRecord) {
    if (editingId === t.id) {
      setEditingId(null);
      return;
    }
    setEditingId(t.id);
    setEditName(t.name);
    setEditWriteMode(t.writeMode);
    setEditScopes([...t.scopes]);
    setEditDailyInput(String(t.dailyWriteLimit));
    setEditTtlMode(t.expiresAt ? 'keep' : 'forever');
    setEditTtlDays('90');
  }

  function toggleEditScope(s: string) {
    setEditScopes((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }

  async function handleSaveTokenEdit(t: CapabilityTokenRecord, e: React.FormEvent) {
    e.preventDefault();
    const cleanName = editName.trim();
    if (!cleanName) {
      onNotify('令牌名称不能为空', undefined, 'signal');
      return;
    }
    const parsedDaily = Number(editDailyInput);
    if (!editDailyInput || !Number.isInteger(parsedDaily) || parsedDaily < 1 || parsedDaily > 20000) {
      onNotify('每日上限须为 1–20000 的整数', undefined, 'signal');
      return;
    }
    let nextTtlDays: number | null | undefined = undefined;
    if (editTtlMode === 'forever') {
      nextTtlDays = null;
    } else if (editTtlMode === 'days') {
      const parsedTtl = Number(editTtlDays);
      if (!editTtlDays || !Number.isInteger(parsedTtl) || parsedTtl < 1 || parsedTtl > 3650) {
        onNotify('有效期须为 1–3650 天', undefined, 'signal');
        return;
      }
      nextTtlDays = parsedTtl;
    }
    const effectiveEditScopes =
      t.kind === 'cap' ? ['capture:append'] : t.kind === 'pat' ? ALL_DEVICE_SCOPES : editScopes;
    if (effectiveEditScopes.length === 0) {
      onNotify('请至少保留一项权限', undefined, 'signal');
      return;
    }

    setEditSaving(true);
    try {
      await api.updateToken(t.id, {
        name: cleanName,
        dailyWriteLimit: parsedDaily,
        ...(t.kind === 'agt' ? { writeMode: editWriteMode, scopes: effectiveEditScopes } : {}),
        ...(t.kind === 'ro' ? { scopes: effectiveEditScopes } : {}),
        ...(nextTtlDays !== undefined ? { ttlDays: nextTtlDays } : {}),
      });
      setEditingId(null);
      onNotify(`已更新 ${t.prefix}`, '新权限和限额已立即生效，无需重配客户端');
      await refresh();
    } catch (err) {
      onError(err);
    } finally {
      setEditSaving(false);
    }
  }

  function toggleScope(s: string) {
    setScopes((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }

  async function handleCreateToken(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = name.trim() || ROLE_PRESETS.find((p) => p.id === activePreset)?.defaultName || '新令牌';
    const effectiveScopes = kind === 'cap' ? ['capture:append'] : scopes;
    if (effectiveScopes.length === 0) {
      onNotify('请至少选择一项权限', undefined, 'signal');
      return;
    }
    const parsedDaily = Number(dailyLimitInput);
    if (!dailyLimitInput || !Number.isInteger(parsedDaily) || parsedDaily < 1 || parsedDaily > 20000) {
      onNotify('每日上限须为 1–20000 的整数', undefined, 'signal');
      return;
    }
    let parsedTtl: number | null = null;
    if (ttlDays.trim()) {
      const n = Number(ttlDays.trim());
      if (!Number.isInteger(n) || n < 1 || n > 3650) {
        onNotify('有效期须为 1–3650 天，留空即长期有效', undefined, 'signal');
        return;
      }
      parsedTtl = n;
    }
    setBusy(true);
    try {
      const res = await api.createToken({
        name: cleanName,
        kind,
        scopes: kind === 'pat' ? ALL_DEVICE_SCOPES : effectiveScopes,
        writeMode: kind === 'ro' ? 'read_only' : writeMode,
        allowedLists: [],
        dailyWriteLimit: parsedDaily,
        minuteWriteLimit: minuteLimit,
        ttlDays: parsedTtl,
      });
      setRevealedToken({ token: res.plaintextToken, name: res.record.name, kind: res.record.kind });
      setName('');
      onNotify(`已创建 ${res.record.prefix}`, '令牌仅显示一次，请妥善保存');
      await refresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(id: string) {
    try {
      await api.revokeToken(id);
      onNotify('令牌已停用');
      await refresh();
    } catch (err) {
      onError(err);
    }
  }

  async function handleExportBackup() {
    setBusy(true);
    try {
      const res = await api.exportBackup();
      onNotify('加密备份已完成', `${res.counts.items ?? 0} 项任务 · ${res.counts.captures ?? 0} 条记录`);
      await refresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  async function copyText(text: string, label = '已复制') {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(label);
    } catch {
      onNotify('无法自动复制，请手动选择复制', undefined, 'signal');
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://folio.example.com';
  const visibleScopes = kind === 'ro' ? READ_SCOPES : kind === 'pat' ? ALL_DEVICE_SCOPES : ALL_AGENT_SCOPES;
  const backendLabel =
    backups.backend === 'cloudflare-r2'
      ? 'Cloudflare R2'
      : backups.backend === 'local-fs'
        ? '本地归档'
        : backups.backend === 'none'
          ? '未配置'
          : backups.backend;
  const hiddenLists = lists.filter((l) => l.aiHidden).map((l) => displayListName(l));
  const extraHidden = hiddenLists.filter((n) => n !== '私密');
  const currentPreset = ROLE_PRESETS.find((p) => p.id === activePreset) ?? DEFAULT_AGENT_PRESET;
  const pairingUri =
    revealedToken?.kind === 'pat'
      ? `folio://pair?server=${encodeURIComponent(origin)}&token=${encodeURIComponent(revealedToken.token)}`
      : null;

  return (
    <div>
      {/* 1. Three-Column Hairline Specification Strip (ZERO Card Walls) */}
      <div className="spec-strip">
        <div className="spec-cell">
          <div className="spec-cell-head">
            <span className="spec-cell-label">
              {settings.agentWritesEnabled ? (
                <ShieldCheck size={14} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />
              ) : (
                <ShieldAlert size={14} strokeWidth={1.8} style={{ color: 'var(--danger)' }} />
              )}
              <span>Agent 写入开关</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.agentWritesEnabled}
              className="mech-switch"
              onClick={() => void onToggleKillSwitch(!settings.agentWritesEnabled)}
              aria-label="切换 Agent 写入权限"
            >
              <span className="mech-switch-thumb" />
            </button>
          </div>
          <div className="spec-cell-sub">
            {settings.agentWritesEnabled ? '允许已授权 Agent 整理记录' : '已暂停所有 Agent 写入，快捷指令不受影响'}
          </div>
        </div>

        <div className="spec-cell">
          <div className="spec-cell-head">
            <span className="spec-cell-label">
              <Lock size={13.5} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />
              <span>私密加密</span>
            </span>
            <span className="spec-badge" data-ok={settings.encryptionEnabled ? 'true' : undefined}>
              {settings.encryptionEnabled ? '已启用' : '未启用'}
            </span>
          </div>
          <div className="spec-cell-sub">
            {settings.encryptionEnabled
              ? extraHidden.length > 0
                ? `私密清单（${hiddenLists.join('、')}）已加密存储，对所有 Agent 不可见`
                : '私密清单已加密存储，对所有 Agent 不可见'
              : '尚未配置加密密钥，私密清单暂不可用'}
          </div>
        </div>

        <div className="spec-cell">
          <div className="spec-cell-head">
            <span className="spec-cell-label">
              <SlidersHorizontal size={13.5} strokeWidth={1.8} style={{ color: 'var(--ink-2)' }} />
              <span>今日任务上限</span>
            </span>
            <div className="prop-pills" style={{ paddingLeft: 0 }}>
              {[3, 5, 7].map((n) => (
                <button
                  key={n}
                  type="button"
                  className="prop-pill mono"
                  aria-pressed={settings.todayCapacityLimit === n}
                  onClick={() => void onUpdateCapacity(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
          <div className="spec-cell-sub">超出时在今日页提醒，方便切到精简视图</div>
        </div>
      </div>

      {/* 2. Access Tokens */}
      <section className="spec-section">
        <div className="spec-section-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <KeyRound size={14.5} strokeWidth={1.8} style={{ color: 'var(--ink-2)' }} />
            <h2 className="spec-section-title">访问令牌</h2>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              {tokens.filter((t) => !t.revokedAt).length} 个生效
            </span>
          </div>
          <button
            type="button"
            className={forgeOpen ? 'btn-secondary btn-xs' : 'btn-ink btn-xs'}
            onClick={() => setForgeOpen((v) => !v)}
          >
            {forgeOpen ? <ChevronUp size={13} strokeWidth={2} /> : <Plus size={12} strokeWidth={2} />}
            <span>{forgeOpen ? '收起' : '新建令牌'}</span>
          </button>
        </div>

        {forgeOpen && (
          <form className="token-forge" onSubmit={(e) => void handleCreateToken(e)}>
            {/* PDA Bare-Text Role Preset Bar + 1-Line Subtitle (ZERO 4-Card Grid) */}
            <div className="bare-role-bar" role="radiogroup" aria-label="令牌角色预设">
              {ROLE_PRESETS.map((p) => {
                const active = activePreset === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className="bare-mode-btn bare-role-btn"
                    onClick={() => applyPreset(p)}
                  >
                    <span className="bare-mode-dot" aria-hidden="true" />
                    <span>{p.title}</span>
                  </button>
                );
              })}
            </div>
            <div className="bare-role-desc">{currentPreset.desc}</div>

            <div className="forge-fields">
              <label className="meta-field">
                <span className="meta-label">名称</span>
                <input
                  type="text"
                  className="meta-input"
                  value={name}
                  placeholder={currentPreset.defaultName}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>

              <label className="meta-field">
                <span className="meta-label">每日上限（1–20000）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="meta-input mono"
                  value={dailyLimitInput}
                  placeholder="300"
                  onChange={(e) => setDailyLimitInput(sanitizePositiveIntInput(e.target.value, 5))}
                />
              </label>

              <label className="meta-field">
                <span className="meta-label">有效期（天，留空为长期）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="meta-input mono"
                  value={ttlDays}
                  placeholder="长期有效"
                  onChange={(e) => setTtlDays(sanitizePositiveIntInput(e.target.value, 4))}
                />
              </label>
            </div>

            {extraCapabilitiesFor(kind).length > 0 && (
              <div className="extra-cap-row">
                {extraCapabilitiesFor(kind).map((cap) => (
                  <label key={cap.scope} className="extra-cap-check">
                    <input
                      type="checkbox"
                      className="custom-check"
                      checked={scopes.includes(cap.scope)}
                      onChange={() => toggleScope(cap.scope)}
                    />
                    <span>{cap.label}</span>
                  </label>
                ))}
              </div>
            )}

            {kind !== 'cap' && kind !== 'pat' && (
              <details className="tech-details" style={{ marginTop: 14 }}>
                <summary>高级权限（已选 {scopes.length}/{visibleScopes.length}）</summary>
                <div className="scope-grid">
                  {visibleScopes.map((s) => (
                    <label key={s} className="scope-check">
                      <input
                        type="checkbox"
                        className="custom-check"
                        checked={scopes.includes(s)}
                        onChange={() => toggleScope(s)}
                      />
                      <span>{s}</span>
                    </label>
                  ))}
                </div>
              </details>
            )}

            <div style={{ marginTop: 18, display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" className="btn-ink btn-sm" disabled={busy}>
                创建令牌
              </button>
            </div>
          </form>
        )}

        {revealedToken && (
          <div className="token-reveal-box">
            <div className="token-reveal-head">
              <strong>令牌已生成（{revealedToken.name}），刷新后不再显示</strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-ink btn-xs"
                  onClick={() => void copyText(revealedToken.token, '已复制令牌')}
                >
                  <Copy size={12} strokeWidth={1.8} />
                  <span>复制令牌</span>
                </button>
                {pairingUri ? (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => void copyText(pairingUri, '已复制设备配对链接')}
                  >
                    <Smartphone size={12} strokeWidth={1.8} />
                    <span>复制配对链接</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() =>
                      void copyText(
                        revealedToken.kind === 'cap' ? `${origin}/api/v1/captures` : `${origin}/mcp`,
                        '已复制端点地址'
                      )
                    }
                  >
                    <span>复制端点</span>
                  </button>
                )}
              </div>
            </div>
            {pairingUri ? (
              <div className="token-pair-qr-row">
                <div className="token-pair-qr-frame">
                  <PairingQrSvg value={pairingUri} />
                </div>
                <div className="token-pair-qr-meta">
                  <div className="mono token-secret-line" style={{ marginTop: 0 }}>
                    {revealedToken.token}
                  </div>
                  <div className="token-endpoint-line">
                    用 Folio iOS 扫此码或复制令牌即可配对，随时可在本页一键停用。此令牌自动拒绝 MCP 访问。
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="mono token-secret-line">{revealedToken.token}</div>
                <div className="mono token-endpoint-line">
                  {revealedToken.kind === 'cap'
                    ? `写入接口：POST ${origin}/api/v1/captures`
                    : `MCP 端点：${origin}/mcp`}
                </div>
              </>
            )}
          </div>
        )}

        <div style={{ marginTop: 14 }}>
          {tokens.length === 0 ? (
            <div className="quiet-inline-empty">还没有创建令牌</div>
          ) : (
            tokens.map((t) => {
              const pct = Math.min(100, Math.round((t.writesToday / Math.max(1, t.dailyWriteLimit)) * 100));
              const isEditing = editingId === t.id;
              const editScopePool = t.kind === 'ro' ? READ_SCOPES : ALL_AGENT_SCOPES;
              return (
                <div key={t.id} className="token-list-item">
                  <div className="token-list-row" data-revoked={t.revokedAt ? 'true' : undefined}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 510, color: t.revokedAt ? 'var(--muted)' : 'var(--ink)' }}>
                          {t.name}
                        </span>
                        <span className="state-chip">
                          {t.kind === 'pat' ? '个人设备' : WRITE_MODE_LABELS[t.writeMode]}
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--faint)' }}>
                          {t.prefix}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--faint)' }}>
                          {t.expiresAt ? `至 ${formatLocalDate(t.expiresAt)}` : '长期有效'}
                        </span>
                        {t.revokedAt && (
                          <span className="state-chip" data-tone="danger">
                            已停用
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 }}>
                        <div className="usage-bar" aria-hidden="true">
                          <div className="usage-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                          今日 {t.writesToday}/{t.dailyWriteLimit}
                        </span>
                      </div>
                    </div>
                    {!t.revokedAt && (
                      <div className="token-row-actions">
                        <button
                          type="button"
                          className="ghost-btn"
                          onClick={() => startEditToken(t)}
                          aria-label={`编辑令牌 ${t.name}`}
                        >
                          <Pencil size={12.5} strokeWidth={1.75} />
                          <span>{isEditing ? '收起' : '编辑'}</span>
                        </button>
                        <button
                          type="button"
                          className="ghost-btn"
                          onClick={() => void handleRevoke(t.id)}
                          aria-label={`停用令牌 ${t.name}`}
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          <span>停用</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {isEditing && !t.revokedAt && (
                    <form className="token-inline-editor" onSubmit={(e) => void handleSaveTokenEdit(t, e)}>
                      <div className="forge-fields">
                        <label className="meta-field">
                          <span className="meta-label">名称</span>
                          <input
                            type="text"
                            className="meta-input"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                          />
                        </label>
                        <label className="meta-field">
                          <span className="meta-label">每日上限（1–20000）</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            className="meta-input mono"
                            value={editDailyInput}
                            onChange={(e) => setEditDailyInput(sanitizePositiveIntInput(e.target.value, 5))}
                          />
                        </label>
                        <div className="meta-field">
                          <span className="meta-label">有效期</span>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span className="folio-select-wrap" style={{ flex: 1, minWidth: 110 }}>
                              <select
                                className="meta-input"
                                style={{ width: '100%' }}
                                value={editTtlMode}
                                onChange={(e) => setEditTtlMode(e.target.value as 'keep' | 'forever' | 'days')}
                              >
                                {t.expiresAt && <option value="keep">保留原到期日</option>}
                                <option value="forever">长期有效</option>
                                <option value="days">重新指定天数</option>
                              </select>
                              <ChevronDown size={13} strokeWidth={1.75} className="folio-select-chevron" aria-hidden="true" />
                            </span>
                            {editTtlMode === 'days' && (
                              <input
                                type="text"
                                inputMode="numeric"
                                className="meta-input mono"
                                style={{ width: 76 }}
                                placeholder="90"
                                value={editTtlDays}
                                onChange={(e) => setEditTtlDays(sanitizePositiveIntInput(e.target.value, 4))}
                              />
                            )}
                          </div>
                        </div>
                      </div>

                      {t.kind === 'agt' && (
                        <>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
                            <span className="meta-label" style={{ margin: 0 }}>写入模式</span>
                            <div className="prop-pills" style={{ paddingLeft: 0 }}>
                              {(['direct_full', 'direct_safe', 'propose_only', 'read_only'] as const).map((m) => (
                                <button
                                  key={m}
                                  type="button"
                                  className="prop-pill"
                                  aria-pressed={editWriteMode === m}
                                  onClick={() => setEditWriteMode(m)}
                                >
                                  {WRITE_MODE_LABELS[m]}
                                </button>
                              ))}
                            </div>
                          </div>
                        </>
                      )}

                      {extraCapabilitiesFor(t.kind).length > 0 && (
                        <div className="extra-cap-row">
                          {extraCapabilitiesFor(t.kind).map((cap) => (
                            <label key={cap.scope} className="extra-cap-check">
                              <input
                                type="checkbox"
                                className="custom-check"
                                checked={editScopes.includes(cap.scope)}
                                onChange={() => toggleEditScope(cap.scope)}
                              />
                              <span>{cap.label}</span>
                            </label>
                          ))}
                        </div>
                      )}

                      {(t.kind === 'agt' || t.kind === 'ro') && (
                        <details className="tech-details" style={{ marginTop: 12 }}>
                          <summary>
                            全部权限（已选 {editScopes.filter((s) => editScopePool.includes(s)).length}/{editScopePool.length}）
                          </summary>
                          <div className="scope-grid">
                            {editScopePool.map((s) => (
                              <label key={s} className="scope-check">
                                <input
                                  type="checkbox"
                                  className="custom-check"
                                  checked={editScopes.includes(s)}
                                  onChange={() => toggleEditScope(s)}
                                />
                                <span>{s}</span>
                              </label>
                            ))}
                          </div>
                        </details>
                      )}

                      <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          onClick={() => setEditingId(null)}
                        >
                          取消
                        </button>
                        <button type="submit" className="btn-ink btn-xs" disabled={editSaving}>
                          保存修改
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 3. Reminders, Desktop & Telegram Push */}
      <section className="spec-section">
        <div className="spec-section-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
              <Bell size={14.5} strokeWidth={1.8} style={{ color: 'var(--ink-2)' }} />
              <h2 className="spec-section-title">提醒与推送</h2>
              <span className="state-chip">
                {notifPerm === 'granted' ? '网页通知已授权' : notifPerm === 'denied' ? '网页通知已拦截' : '网页通知未授权'}
              </span>
              {settings.timezone && (
                <span className="mono" style={{ fontSize: 11, color: 'var(--faint)' }}>
                  {settings.timezone}
                </span>
              )}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4 }}>
              到期提醒由 iPhone 本地通知主叫、Telegram Bot 到点兜底，私密条目强制脱敏不透标题
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {notifPerm !== 'granted' && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={async () => {
                  if (typeof window === 'undefined' || !('Notification' in window)) {
                    onNotify('当前浏览器不支持桌面通知', undefined, 'signal');
                    return;
                  }
                  const perm = await Notification.requestPermission();
                  setNotifPerm(perm);
                  onNotify(perm === 'granted' ? '已开启桌面通知权限' : '浏览器未授予通知权限');
                }}
              >
                请求通知权限
              </button>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={notificationsEnabled}
              className="mech-switch"
              onClick={() => onToggleNotifications(!notificationsEnabled)}
              aria-label="切换桌面到期提醒通知"
            >
              <span className="mech-switch-thumb" />
            </button>
          </div>
        </div>

        <div className="rhythm-grid">
          <label className="meta-field">
            <span className="meta-label">开盘时间（早间简报与「下次开盘」基准）</span>
            <input
              type="time"
              className="meta-input mono"
              value={dayStartDraft}
              onChange={(e) => setDayStartDraft(e.target.value)}
              onBlur={() => {
                if (/^([01]\d|2[0-3]):[0-5]\d$/.test(dayStartDraft) && dayStartDraft !== (settings.dayStartTime ?? '11:00')) {
                  void onUpdateRhythm({ dayStartTime: dayStartDraft });
                }
              }}
            />
          </label>
          <label className="meta-field">
            <span className="meta-label">晚间时间（晚间简报与「今晚」推迟基准）</span>
            <input
              type="time"
              className="meta-input mono"
              value={eveningDraft}
              onChange={(e) => setEveningDraft(e.target.value)}
              onBlur={() => {
                if (/^([01]\d|2[0-3]):[0-5]\d$/.test(eveningDraft) && eveningDraft !== (settings.eveningTime ?? '21:00')) {
                  void onUpdateRhythm({ eveningTime: eveningDraft });
                }
              }}
            />
          </label>
        </div>

        <div className="rhythm-toggles">
          <div className="rhythm-toggle-item">
            <span>开盘简报</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.morningBriefingEnabled !== false}
              className="mech-switch"
              onClick={() => void onUpdateRhythm({ morningBriefingEnabled: settings.morningBriefingEnabled === false })}
              aria-label="切换开盘简报"
            >
              <span className="mech-switch-thumb" />
            </button>
          </div>
          <div className="rhythm-toggle-item">
            <span>晚间简报</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.eveningBriefingEnabled !== false}
              className="mech-switch"
              onClick={() => void onUpdateRhythm({ eveningBriefingEnabled: settings.eveningBriefingEnabled === false })}
              aria-label="切换晚间简报"
            >
              <span className="mech-switch-thumb" />
            </button>
          </div>
          <div className="rhythm-toggle-item">
            <span>简报渠道</span>
            <div className="prop-pills" style={{ paddingLeft: 0 }}>
              {(['both', 'telegram', 'ios', 'off'] as BriefingChannel[]).map((ch) => (
                <button
                  key={ch}
                  type="button"
                  className="prop-pill"
                  aria-pressed={(settings.briefingChannel ?? 'both') === ch}
                  onClick={() => void onUpdateRhythm({ briefingChannel: ch })}
                >
                  {BRIEFING_CHANNEL_LABELS[ch]}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="push-status-row">
          <div className="push-status-meta">
            <span style={{ fontWeight: 500, color: 'var(--ink)' }}>Telegram Bot 推送与双向收件</span>
            <span
              className="spec-badge"
              data-ok={pushStatus?.telegramConfigured && pushStatus?.telegramChatBound ? 'true' : undefined}
            >
              {pushStatus?.telegramConfigured && pushStatus?.telegramChatBound
                ? pushStatus.webhookConfigured
                  ? '已连通（双向收件）'
                  : '已连通（单向推送）'
                : pushStatus?.telegramConfigured
                  ? '待绑定本人 Chat ID'
                  : '未配置 Bot Token'}
            </span>
          </div>
          {pushStatus?.telegramConfigured && pushStatus?.telegramChatBound && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={briefingTestBusy !== null}
                onClick={async () => {
                  setBriefingTestBusy('morning');
                  try {
                    await api.testBriefing('morning');
                    onNotify('测试开盘简报已发往 Telegram');
                    await onRefreshPushStatus?.();
                  } catch (err) {
                    onError(err);
                  } finally {
                    setBriefingTestBusy(null);
                  }
                }}
              >
                <span>{briefingTestBusy === 'morning' ? '发送中…' : '测试开盘简报'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={briefingTestBusy !== null}
                onClick={async () => {
                  setBriefingTestBusy('evening');
                  try {
                    await api.testBriefing('evening');
                    onNotify('测试晚间简报已发往 Telegram');
                    await onRefreshPushStatus?.();
                  } catch (err) {
                    onError(err);
                  } finally {
                    setBriefingTestBusy(null);
                  }
                }}
              >
                <span>{briefingTestBusy === 'evening' ? '发送中…' : '测试晚间简报'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={pushTestBusy}
                onClick={async () => {
                  setPushTestBusy(true);
                  try {
                    await api.testPush();
                    onNotify('测试提醒已发往 Telegram');
                    await onRefreshPushStatus?.();
                  } catch (err) {
                    onError(err);
                  } finally {
                    setPushTestBusy(false);
                  }
                }}
              >
                <Send size={12} strokeWidth={1.8} />
                <span>{pushTestBusy ? '发送中…' : '测试提醒'}</span>
              </button>
            </div>
          )}
        </div>

        {pushStatus?.recentBriefings && pushStatus.recentBriefings.length > 0 && (
          <details className="tech-details" style={{ marginTop: 12 }}>
            <summary>最近简报记录（{pushStatus.recentBriefings.length} 条）</summary>
            <div style={{ marginTop: 8 }}>
              {pushStatus.recentBriefings.slice(0, 8).map((b, idx) => (
                <div key={`${b.workspaceDate}-${b.kind}-${idx}`} className="backup-row">
                  <span>
                    {b.workspaceDate} · {b.kind === 'morning' ? '开盘简报' : '晚间简报'}
                  </span>
                  <span data-tone={b.state === 'failed' ? 'danger' : undefined}>
                    {b.state === 'sent'
                      ? '已送达'
                      : b.state === 'skipped'
                        ? '无内容跳过'
                        : b.state === 'claimed'
                          ? '发送中'
                          : b.state === 'failed'
                            ? '失败'
                            : b.state === 'unknown'
                              ? '状态未知'
                              : b.state}
                  </span>
                </div>
              ))}
            </div>
          </details>
        )}

        {pushStatus && pushStatus.recentDeliveries.length > 0 && (
          <details className="tech-details" style={{ marginTop: 12 }}>
            <summary>最近投递记录（{pushStatus.recentDeliveries.length} 条）</summary>
            <div style={{ marginTop: 8 }}>
              {pushStatus.recentDeliveries.slice(0, 8).map((d, idx) => {
                const stateLabel =
                  d.state === 'sent'
                    ? '已送达'
                    : d.state === 'failed'
                      ? '失败'
                      : d.state === 'unknown'
                        ? '超时未知'
                        : d.state === 'cancelled'
                          ? '已取消'
                          : d.state === 'pending'
                            ? '待发送'
                            : d.state;
                return (
                  <div key={`${d.channel}-${d.remindAt}-${idx}`} className="backup-row">
                    <span>
                      {d.channel === 'telegram' ? 'Telegram' : 'iOS'} · {formatLocalDateTime(d.remindAt)}
                    </span>
                    <span data-tone={d.state === 'failed' ? 'danger' : undefined}>
                      {stateLabel}
                      {d.lastError ? `（${d.lastError.slice(0, 36)}）` : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          </details>
        )}
      </section>

      {/* 4. Encrypted Backups */}
      <section className="spec-section">
        <div className="spec-section-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <Database size={14.5} strokeWidth={1.8} style={{ color: 'var(--ink-2)' }} />
              <h2 className="spec-section-title">加密备份</h2>
              <span className="state-chip">{backendLabel}</span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4 }}>
              将全部数据加密备份至私有存储
            </div>
          </div>

          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={busy}
            onClick={() => void handleExportBackup()}
          >
            立即备份
          </button>
        </div>

        {backups.objects.length > 0 && (
          <div style={{ marginTop: 14 }}>
            {backups.objects
              .filter((o) => o.key.endsWith('.enc.json'))
              .slice(-4)
              .reverse()
              .map((obj) => (
                <div key={obj.key} className="backup-row">
                  <span>{obj.uploadedAt ? formatLocalDateTime(obj.uploadedAt) : obj.key.replace('backups/', '')}</span>
                  <span>{(obj.size / 1024).toFixed(1)} KB</span>
                </div>
              ))}
          </div>
        )}
      </section>
    </div>
  );
}
