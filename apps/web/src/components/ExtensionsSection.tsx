import React, { useEffect, useState } from 'react';
import { Bell, Check, Loader2, Play, Plus, Plug, Search, Trash2, Volume2 } from 'lucide-react';
import { api } from '../lib/api';
import { fireDesktopNotification } from '../hooks/useNotifications';
import { speakWithBrowserSpeech } from '../lib/media';
import type {
  ExtensionsConfigView,
  ProviderDriverMeta,
  ProviderVoiceEntry,
  TtsDriverId,
  TtsVoicePreset,
} from '../lib/types';

interface ExtensionsSectionProps {
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
  onConfigUpdated?: (cfg: ExtensionsConfigView) => void;
}

export function ExtensionsSection({ onNotify, onError, onConfigUpdated }: ExtensionsSectionProps) {
  const [config, setConfig] = useState<ExtensionsConfigView | null>(null);
  const [drivers, setDrivers] = useState<ProviderDriverMeta[]>([]);
  const [fishKeyCount, setFishKeyCount] = useState(0);
  const [saving, setSaving] = useState(false);

  // Editable draft fields
  const [driver, setDriver] = useState<TtsDriverId>('fish-audio');
  const [baseUrl, setBaseUrl] = useState('https://api.fish.audio');
  const [model, setModel] = useState('s3-pro-free');
  const [speed, setSpeed] = useState('1.0');
  const [customApiKey, setCustomApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [customHeaders, setCustomHeaders] = useState('');
  const [customBody, setCustomBody] = useState('');

  // Voice preset add & Fish directory search
  const [newVoiceName, setNewVoiceName] = useState('');
  const [newVoiceId, setNewVoiceId] = useState('');
  const [newVoiceNote, setNewVoiceNote] = useState('');
  const [voiceQuery, setVoiceQuery] = useState('');
  const [voiceResults, setVoiceResults] = useState<ProviderVoiceEntry[]>([]);
  const [searchingVoices, setSearchingVoices] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [readyPreview, setReadyPreview] = useState<{ presetId: string; name: string; url: string; meta: string } | null>(null);
  const previewAudioRef = React.useRef<HTMLAudioElement | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported'
  );

  async function load() {
    try {
      const res = await api.getExtensions();
      setConfig(res.config);
      setDrivers(res.drivers);
      setFishKeyCount(res.serverSecrets.fishAudioKeyCount);
      setDriver(res.config.ttsDriver);
      setBaseUrl(res.config.ttsBaseUrl);
      setModel(res.config.ttsModel);
      setSpeed(String(res.config.ttsSpeed));
      setCustomUrl(res.config.customHttp.url);
      setCustomHeaders(res.config.customHttp.headersJson);
      setCustomBody(res.config.customHttp.bodyTemplateJson);
      onConfigUpdated?.(res.config);
    } catch (err) {
      onError(err);
    }
  }

  useEffect(() => {
    void load();
    return () => {
      if (previewAudioRef.current) previewAudioRef.current.pause();
    };
  }, []);

  const activeDriverMeta = drivers.find((d) => d.id === driver) ?? drivers[0];

  function handleSelectDriver(nextId: TtsDriverId) {
    setDriver(nextId);
    const meta = drivers.find((d) => d.id === nextId);
    if (meta) {
      if (meta.defaultBaseUrl) setBaseUrl(meta.defaultBaseUrl);
      if (meta.defaultModel) setModel(meta.defaultModel);
    }
  }

  async function savePatch(patch: Record<string, unknown>, successMsg = '扩展配置已保存') {
    setSaving(true);
    try {
      const res = await api.updateExtensions(patch);
      setConfig(res.config);
      setCustomApiKey('');
      setClearKey(false);
      onConfigUpdated?.(res.config);
      onNotify(successMsg);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveDriver(e: React.FormEvent) {
    e.preventDefault();
    const parsedSpeed = Number(speed);
    const safeSpeed = Number.isFinite(parsedSpeed) ? Math.min(2.0, Math.max(0.5, parsedSpeed)) : 1.0;
    const patch: Record<string, unknown> = {
      ttsDriver: driver,
      ttsBaseUrl: baseUrl.trim(),
      ttsModel: model.trim() || activeDriverMeta?.defaultModel || 's3-pro-free',
      ttsSpeed: safeSpeed,
      ...(driver === 'custom-http'
        ? {
            customHttp: {
              url: customUrl.trim(),
              headersJson: customHeaders,
              bodyTemplateJson: customBody,
            },
          }
        : {}),
    };
    if (clearKey) {
      patch.ttsApiKey = null;
    } else if (customApiKey.trim()) {
      patch.ttsApiKey = customApiKey.trim();
    }
    await savePatch(patch, '语音驱动配置已生效');
  }

  async function handleAddVoicePreset(e: React.FormEvent) {
    e.preventDefault();
    if (!config) return;
    const cleanName = newVoiceName.trim();
    const cleanId = newVoiceId.trim();
    if (!cleanName || !cleanId) {
      onNotify('请填写音色名称和 Voice ID', undefined, 'signal');
      return;
    }
    const presetDriver: Exclude<TtsDriverId, 'browser'> = driver === 'browser' ? 'fish-audio' : driver;
    const id = `v_${Date.now().toString(36)}`;
    const nextPresets: TtsVoicePreset[] = [
      ...config.voicePresets,
      {
        id,
        name: cleanName,
        driver: presetDriver,
        voiceId: cleanId,
        note: newVoiceNote.trim() || undefined,
      },
    ];
    await savePatch({ voicePresets: nextPresets, activeVoicePresetId: id }, `已收藏音色「${cleanName}」`);
    setNewVoiceName('');
    setNewVoiceId('');
    setNewVoiceNote('');
  }

  async function handleImportVoice(v: ProviderVoiceEntry) {
    if (!config) return;
    if (config.voicePresets.some((p) => p.voiceId === v.id)) {
      onNotify(`音色「${v.name}」已在收藏中`);
      return;
    }
    const id = `fish_${v.id.slice(0, 8)}`;
    const nextPresets: TtsVoicePreset[] = [
      ...config.voicePresets,
      {
        id,
        name: v.name,
        driver: 'fish-audio',
        voiceId: v.id,
        note: v.author ? `Fish Audio · ${v.author}` : 'Fish Audio 收藏',
      },
    ];
    await savePatch({ voicePresets: nextPresets, activeVoicePresetId: id }, `已加入「${v.name}」`);
  }

  async function handleRemovePreset(presetId: string) {
    if (!config || config.voicePresets.length <= 1) {
      onNotify('至少保留一个音色预设', undefined, 'signal');
      return;
    }
    const nextPresets = config.voicePresets.filter((p) => p.id !== presetId);
    const nextActive = config.activeVoicePresetId === presetId ? nextPresets[0]!.id : config.activeVoicePresetId;
    await savePatch({ voicePresets: nextPresets, activeVoicePresetId: nextActive }, '已移除该音色');
  }

  async function handleSearchVoices(selfOnly = false) {
    setSearchingVoices(true);
    try {
      const q = voiceQuery.trim();
      const looksLikeId = !selfOnly && /^[0-9a-f]{24,40}$/i.test(q);
      const res = await api.searchSpeechVoices({
        driver: 'fish-audio',
        self: selfOnly,
        id: looksLikeId ? q : undefined,
        q: !selfOnly && !looksLikeId ? q : undefined,
      });
      setVoiceResults(res.voices);
      if (res.voices.length === 0) {
        onNotify(selfOnly ? '当前账号下未找到私有/自建音色，可直接粘贴公有 Voice ID 或按名称搜索' : '未找到匹配音色', undefined, 'signal');
      }
    } catch (err) {
      onError(err);
    } finally {
      setSearchingVoices(false);
    }
  }

  async function handlePreviewVoice(preset: TtsVoicePreset) {
    if (testingId) return;
    // If this preset already has a synthesized audio blob ready, play immediately inside this click gesture!
    if (readyPreview?.presetId === preset.id) {
      if (!previewAudioRef.current) previewAudioRef.current = new Audio();
      const a = previewAudioRef.current;
      a.src = readyPreview.url;
      a.currentTime = 0;
      await a.play().catch((err) => onError(err));
      onNotify(`正在播放「${preset.name}」`, readyPreview.meta);
      return;
    }

    setTestingId(preset.id);
    onNotify(`正在合成「${preset.name}」试听…`, model === 's3-pro-free' ? 's3-pro-free 若排队较慢将自动切换极速免费档' : undefined);
    try {
      const res = await api.synthesizeSpeech({
        mode: 'custom',
        text: '你好，这是 Folio 语音播报试听。今天的待办已经替你排好了，先轻松开始第一步吧。',
        voicePresetId: preset.id,
        voiceId: preset.voiceId,
        model: model.trim() || undefined,
      });
      if (res.kind === 'browser') {
        speakWithBrowserSpeech(res.text);
        onNotify(res.reason || '已用本机语音试听');
      } else {
        if (readyPreview?.url) URL.revokeObjectURL(readyPreview.url);
        const url = URL.createObjectURL(res.blob);
        const meta = `${res.driver} · ${res.model}`;
        setReadyPreview({ presetId: preset.id, name: preset.name, url, meta });
        if (!previewAudioRef.current) previewAudioRef.current = new Audio();
        const a = previewAudioRef.current;
        a.src = url;
        try {
          await a.play();
          onNotify(`正在试听「${preset.name}」`, meta);
        } catch {
          // Firefox/Zen autoplay window may expire if upstream took >5s; audio is cached so one click plays instantly
          onNotify(`「${preset.name}」试听已生成`, '浏览器拦截了延迟自动播放，再点一次「播放」即可立即收听', 'signal');
        }
      }
    } catch (err) {
      onError(err);
    } finally {
      setTestingId(null);
    }
  }

  async function requestNotificationPermission() {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      onNotify('当前浏览器不支持桌面通知', undefined, 'signal');
      return;
    }
    const result = await Notification.requestPermission();
    setNotifPerm(result);
    if (result === 'granted') {
      fireDesktopNotification('Folio 提醒已就绪', '到期提醒和专注倒计时结束时会轻声通知你');
      onNotify('已开启浏览器提醒');
    } else {
      onNotify('浏览器未授予通知权限，可在地址栏左侧修改', undefined, 'signal');
    }
  }

  if (!config) return null;

  return (
    <section className="spec-section">
      <div className="spec-section-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <Plug size={14.5} strokeWidth={1.8} style={{ color: 'var(--ink-2)' }} />
          <h2 className="spec-section-title">语音播报、通知与扩展驱动</h2>
          <span className="spec-badge" data-ok={fishKeyCount > 0 || config.hasCustomTtsKey ? 'true' : undefined}>
            {driver === 'fish-audio' && fishKeyCount > 0
              ? `服务端 ${fishKeyCount} 把密钥容灾`
              : config.hasCustomTtsKey
                ? '已配置自定义密钥'
                : driver === 'browser'
                  ? '本机离线模式'
                  : '待配置密钥'}
          </span>
        </div>
      </div>

      {/* Driver Switcher (Plugin-Style Registry) */}
      <form className="ext-panel" onSubmit={(e) => void handleSaveDriver(e)}>
        <div className="bare-role-bar" role="radiogroup" aria-label="选择语音驱动扩展">
          {drivers.map((d) => (
            <button
              key={d.id}
              type="button"
              role="radio"
              aria-checked={driver === d.id}
              className="bare-mode-btn bare-role-btn"
              onClick={() => handleSelectDriver(d.id)}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>{d.name}</span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--faint)' }}>
                v{d.version}
              </span>
            </button>
          ))}
        </div>
        {activeDriverMeta && <div className="bare-role-desc">{activeDriverMeta.description}</div>}

        {driver !== 'browser' && (
          <>
            <div className="forge-fields">
              <label className="meta-field">
                <span className="meta-label">上游模型（推荐 s2.1-pro-free 极速免费）</span>
                <input
                  type="text"
                  className="meta-input mono"
                  value={model}
                  list="folio-tts-model-hints"
                  onChange={(e) => {
                    setModel(e.target.value);
                    if (readyPreview?.url) URL.revokeObjectURL(readyPreview.url);
                    setReadyPreview(null);
                  }}
                />
                <datalist id="folio-tts-model-hints">
                  {(activeDriverMeta?.recommendedModels ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </datalist>
              </label>

              <label className="meta-field">
                <span className="meta-label">上游地址（可原地更换）</span>
                <input
                  type="text"
                  className="meta-input mono"
                  value={baseUrl}
                  placeholder={activeDriverMeta?.defaultBaseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </label>

              <label className="meta-field">
                <span className="meta-label">默认语速（0.5–2.0）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="meta-input mono"
                  value={speed}
                  onChange={(e) => setSpeed(e.target.value.replace(/[^0-9.]/g, '').slice(0, 4))}
                />
              </label>
            </div>

            {driver === 'custom-http' && (
              <div className="ext-custom-http">
                <label className="meta-field">
                  <span className="meta-label">请求 URL（支持 {'{{model}}'} / {'{{voiceId}}'} 占位符）</span>
                  <input
                    type="text"
                    className="meta-input mono"
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                  />
                </label>
                <div className="ext-custom-grid">
                  <label className="meta-field">
                    <span className="meta-label">请求头 JSON</span>
                    <textarea
                      rows={4}
                      className="meta-input mono"
                      value={customHeaders}
                      onChange={(e) => setCustomHeaders(e.target.value)}
                    />
                  </label>
                  <label className="meta-field">
                    <span className="meta-label">请求体 JSON 模板</span>
                    <textarea
                      rows={4}
                      className="meta-input mono"
                      value={customBody}
                      onChange={(e) => setCustomBody(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            )}

            <div className="forge-fields" style={{ marginTop: 12 }}>
              <label className="meta-field forge-field-span2">
                <span className="meta-label">
                  覆盖 API Key（可选，留空直接使用服务端密钥；填入后 AES-256-GCM 加密保存）
                </span>
                <input
                  type="password"
                  className="meta-input mono"
                  autoComplete="new-password"
                  value={customApiKey}
                  placeholder={config.hasCustomTtsKey ? '已存有自定义密钥（留空保持不变）' : '留空即沿用服务端密钥'}
                  onChange={(e) => {
                    setCustomApiKey(e.target.value);
                    setClearKey(false);
                  }}
                />
              </label>

              <div className="meta-field" style={{ justifyContent: 'flex-end', flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
                {config.hasCustomTtsKey && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => setClearKey((v) => !v)}
                  >
                    {clearKey ? '撤销清除' : '清除覆盖密钥'}
                  </button>
                )}
                <button type="submit" className="btn-ink btn-xs" disabled={saving}>
                  {saving ? '保存中…' : '保存驱动设置'}
                </button>
              </div>
            </div>
          </>
        )}

        {driver === 'browser' && (
          <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn-ink btn-xs" disabled={saving}>
              切为本机语音
            </button>
          </div>
        )}
      </form>

      {/* Collected Voice Library */}
      {driver !== 'browser' && (
        <div className="ext-subblock">
          <div className="ext-subhead">
            <span className="spec-cell-label">
              <Volume2 size={13.5} strokeWidth={1.8} />
              <span>收藏音色库（{config.voicePresets.length}）</span>
            </span>
          </div>

          <div className="voice-preset-list">
            {config.voicePresets.map((p) => {
              const active = config.activeVoicePresetId === p.id;
              return (
                <div key={p.id} className="voice-preset-row" data-active={active ? 'true' : undefined}>
                  <button
                    type="button"
                    className="voice-preset-select"
                    onClick={() => void savePatch({ activeVoicePresetId: p.id }, `默认播报音色已切为「${p.name}」`)}
                  >
                    <span className="voice-radio" data-checked={active ? 'true' : undefined}>
                      {active && <Check size={10} strokeWidth={2.4} />}
                    </span>
                    <div className="voice-preset-copy">
                      <div className="voice-preset-name">
                        <span>{p.name}</span>
                        <span className="mono voice-id-chip">{p.voiceId}</span>
                      </div>
                      {p.note && <div className="voice-preset-note">{p.note}</div>}
                    </div>
                  </button>

                  <div className="voice-preset-actions">
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={testingId === p.id}
                      onClick={() => void handlePreviewVoice(p)}
                    >
                      {testingId === p.id ? <Loader2 size={12} className="spin-icon" /> : <Play size={12} strokeWidth={1.8} />}
                      <span>{testingId === p.id ? '合成中…' : readyPreview?.presetId === p.id ? '播放' : '试听'}</span>
                    </button>
                    {config.voicePresets.length > 1 && (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`移除音色 ${p.name}`}
                        onClick={() => void handleRemovePreset(p.id)}
                      >
                        <Trash2 size={12.5} strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Add Voice ID Manually */}
          <form className="voice-add-form" onSubmit={(e) => void handleAddVoicePreset(e)}>
            <input
              type="text"
              className="meta-input"
              placeholder="起个好记的名字（如：深夜播客女声）"
              value={newVoiceName}
              onChange={(e) => setNewVoiceName(e.target.value)}
            />
            <input
              type="text"
              className="meta-input mono"
              placeholder="Fish Audio reference_id 或 voice 名"
              value={newVoiceId}
              onChange={(e) => setNewVoiceId(e.target.value)}
            />
            <input
              type="text"
              className="meta-input"
              placeholder="备注（可选）"
              value={newVoiceNote}
              onChange={(e) => setNewVoiceNote(e.target.value)}
            />
            <button type="submit" className="btn-secondary btn-xs" disabled={saving}>
              <Plus size={12} strokeWidth={2} />
              <span>收藏音色</span>
            </button>
          </form>

          {/* Online Fish Audio Voice Directory / Self Voices Lookup */}
          {driver === 'fish-audio' && (
            <div className="voice-lookup-box">
              <div className="voice-lookup-bar">
                <input
                  type="text"
                  className="meta-input"
                  placeholder="搜索 Fish Audio 公共音色名称，或粘贴 ID 校验真实标题…"
                  value={voiceQuery}
                  onChange={(e) => setVoiceQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSearchVoices(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  disabled={searchingVoices}
                  onClick={() => void handleSearchVoices(false)}
                >
                  <Search size={12} strokeWidth={1.8} />
                  <span>搜索</span>
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={searchingVoices}
                  onClick={() => void handleSearchVoices(true)}
                >
                  <span>拉取我的音色</span>
                </button>
              </div>

              {voiceResults.length > 0 && (
                <div className="voice-search-results">
                  {voiceResults.slice(0, 8).map((v) => (
                    <div key={v.id} className="voice-search-item">
                      <div style={{ minWidth: 0 }}>
                        <div className="voice-preset-name">
                          <span>{v.name}</span>
                          {v.author && <span className="group-tag-subtle">· {v.author}</span>}
                        </div>
                        <div className="mono voice-id-chip">{v.id}</div>
                      </div>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={saving}
                        onClick={() => void handleImportVoice(v)}
                      >
                        <Plus size={12} strokeWidth={2} />
                        <span>加入收藏</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Notifications & Voice Cue Preferences */}
      <div className="ext-subblock">
        <div className="ext-subhead">
          <span className="spec-cell-label">
            <Bell size={13.5} strokeWidth={1.8} />
            <span>提醒与通知</span>
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="spec-badge" data-ok={notifPerm === 'granted' ? 'true' : undefined}>
              {notifPerm === 'granted' ? '浏览器已授权' : notifPerm === 'denied' ? '已被浏览器拦截' : '尚未授权'}
            </span>
            {notifPerm !== 'granted' && notifPerm !== 'unsupported' && (
              <button type="button" className="btn-secondary btn-xs" onClick={() => void requestNotificationPermission()}>
                请求通知权限
              </button>
            )}
            {notifPerm === 'granted' && (
              <button
                type="button"
                className="ghost-btn"
                onClick={() => fireDesktopNotification('Folio 测试提醒', '通知通道正常，到期和专注结束都会提醒你')}
              >
                发一条测试
              </button>
            )}
          </div>
        </div>

        <div className="ext-notif-toggles">
          <label className="extra-cap-check">
            <input
              type="checkbox"
              className="custom-check"
              checked={config.notificationsEnabled}
              onChange={(e) => void savePatch({ notificationsEnabled: e.target.checked }, '通知开关已更新')}
            />
            <span>到期与提醒桌面弹窗</span>
          </label>
          <label className="extra-cap-check">
            <input
              type="checkbox"
              className="custom-check"
              checked={config.autoSpeakTimerDone}
              onChange={(e) => void savePatch({ autoSpeakTimerDone: e.target.checked }, '专注语音提示已更新')}
            />
            <span>专注倒计时结束时轻声播报</span>
          </label>
          <label className="extra-cap-check">
            <input
              type="checkbox"
              className="custom-check"
              checked={config.autoSpeakReminders}
              onChange={(e) => void savePatch({ autoSpeakReminders: e.target.checked }, '提醒语音播报已更新')}
            />
            <span>提醒到达时自动朗读标题（私密条目除外）</span>
          </label>
        </div>
      </div>
    </section>
  );
}
