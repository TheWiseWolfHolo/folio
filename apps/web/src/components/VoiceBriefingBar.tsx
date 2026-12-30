import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Loader2, Pause, Play, RefreshCw, Settings2, Volume2, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatDurationMs, speakWithBrowserSpeech, stopBrowserSpeech } from '../lib/media';
import type { BriefingMode, ExtensionsConfigView } from '../lib/types';
import { LiquidSurface } from './LiquidSurface';

interface VoiceBriefingBarProps {
  open: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  onError: (err: unknown) => void;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
}

const MODES: Array<{ id: Exclude<BriefingMode, 'custom'>; label: string }> = [
  { id: 'today_briefing', label: '今日主线' },
  { id: 'next_step', label: '当前第一步' },
  { id: 'evening_review', label: '晚间复盘' },
];

const SPEEDS = [1.0, 1.15, 1.3] as const;

export function VoiceBriefingBar({ open, onClose, onOpenSettings, onError, onNotify }: VoiceBriefingBarProps) {
  const [extCfg, setExtCfg] = useState<ExtensionsConfigView | null>(null);
  const [mode, setMode] = useState<Exclude<BriefingMode, 'custom'>>('today_briefing');
  const [voicePresetId, setVoicePresetId] = useState<string>('');
  const [speed, setSpeed] = useState<number>(1.0);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [usingBrowser, setUsingBrowser] = useState(false);
  const [caption, setCaption] = useState('');
  const [engineBadge, setEngineBadge] = useState('');
  const [progressMs, setProgressMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const cacheRef = useRef<Map<string, { blob: Blob; driver: string; model: string; text: string }>>(new Map());

  useEffect(() => {
    if (!open) return;
    api
      .getExtensions()
      .then((res) => {
        setExtCfg(res.config);
        setVoicePresetId((prev) => prev || res.config.activeVoicePresetId || res.config.voicePresets[0]?.id || '');
        setSpeed(res.config.ttsSpeed || 1.0);
      })
      .catch(() => {});
  }, [open]);

  const stopPlayback = () => {
    stopBrowserSpeech();
    setUsingBrowser(false);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    setPlaying(false);
    setProgressMs(0);
  };

  useEffect(() => {
    return () => {
      stopBrowserSpeech();
      if (audioRef.current) {
        audioRef.current.pause();
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
      }
    };
  }, []);

  async function playAudioBlob(blob: Blob, driver: string, model: string, text: string) {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    const url = URL.createObjectURL(blob);
    blobUrlRef.current = url;
    if (!audioRef.current) {
      audioRef.current = new Audio();
      audioRef.current.addEventListener('timeupdate', () => {
        const a = audioRef.current;
        if (!a) return;
        setProgressMs(a.currentTime * 1000);
        if (Number.isFinite(a.duration) && a.duration > 0) setDurationMs(a.duration * 1000);
      });
      audioRef.current.addEventListener('ended', () => {
        setPlaying(false);
        setProgressMs(0);
      });
      audioRef.current.addEventListener('pause', () => setPlaying(false));
      audioRef.current.addEventListener('play', () => setPlaying(true));
    }
    const audio = audioRef.current;
    audio.src = url;
    audio.playbackRate = 1.0;
    setUsingBrowser(false);
    setCaption(text);
    setEngineBadge(driver === 'fish-audio' ? `Fish Audio · ${model}` : `${driver} · ${model}`);
    try {
      await audio.play();
    } catch {
      setPlaying(false);
      onNotify('语音已合成就绪', '浏览器拦截了延迟自动播放，再点一下播放键即可收听', 'signal');
    }
  }

  async function startBriefing(forceRefresh = false) {
    if (loading) return;
    stopPlayback();

    const cacheKey = `${mode}|${voicePresetId}|${speed}|${extCfg?.ttsDriver ?? 'fish-audio'}|${extCfg?.ttsModel ?? ''}`;
    if (!forceRefresh && cacheRef.current.has(cacheKey)) {
      const cached = cacheRef.current.get(cacheKey)!;
      try {
        await playAudioBlob(cached.blob, cached.driver, cached.model, cached.text);
        return;
      } catch {
        // continue to fresh fetch
      }
    }

    setLoading(true);
    try {
      const res = await api.synthesizeSpeech({
        mode,
        voicePresetId: voicePresetId || undefined,
        speed,
      });
      if (res.kind === 'browser') {
        setCaption(res.text);
        setEngineBadge('本机语音');
        setUsingBrowser(true);
        const ok = speakWithBrowserSpeech(res.text, speed, () => setPlaying(false));
        setPlaying(ok);
        if (res.reason) onNotify(res.reason, undefined, 'signal');
        return;
      }
      cacheRef.current.set(cacheKey, { blob: res.blob, driver: res.driver, model: res.model, text: res.text });
      if (cacheRef.current.size > 12) {
        const firstKey = cacheRef.current.keys().next().value;
        if (firstKey) cacheRef.current.delete(firstKey);
      }
      await playAudioBlob(res.blob, res.driver, res.model, res.text);
    } catch (err) {
      // Graceful fallback to local Web Speech when cloud TTS fails so briefing still works
      onError(err);
    } finally {
      setLoading(false);
    }
  }

  function togglePlayPause() {
    if (usingBrowser) {
      stopPlayback();
      return;
    }
    const audio = audioRef.current;
    if (audio && audio.src && durationMs > 0) {
      if (playing) {
        audio.pause();
      } else {
        void audio.play().catch(() => void startBriefing());
      }
      return;
    }
    void startBriefing();
  }

  if (!open) return null;

  const pct = durationMs > 0 ? Math.min(100, (progressMs / durationMs) * 100) : 0;

  return (
    <LiquidSurface role="region" variant="panel" className="voice-briefing-bar" aria-label="语音播报控制台">
      <div className="voice-bar-top">
        <div className="voice-bar-title">
          <Volume2 size={14} strokeWidth={1.8} />
          <span>语音播报</span>
          {engineBadge && <span className="voice-engine-tag mono">{engineBadge}</span>}
        </div>

        <div className="bare-mode-switcher" role="tablist" aria-label="播报内容">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              className="bare-mode-btn"
              aria-selected={mode === m.id}
              onClick={() => {
                setMode(m.id);
                stopPlayback();
              }}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>{m.label}</span>
            </button>
          ))}
        </div>

        <div className="voice-bar-right">
          <button
            type="button"
            className="icon-btn"
            title="扩展与音色设置"
            aria-label="打开语音扩展设置"
            onClick={() => {
              stopPlayback();
              onOpenSettings();
            }}
          >
            <Settings2 size={13.5} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="关闭语音播报"
            aria-label="关闭语音播报"
            onClick={() => {
              stopPlayback();
              onClose();
            }}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="voice-bar-controls">
        <button
          type="button"
          className="voice-play-btn"
          disabled={loading}
          onClick={togglePlayPause}
          aria-label={playing ? '暂停播报' : '开始播报'}
        >
          {loading ? (
            <Loader2 size={14} strokeWidth={2} className="spin-icon" />
          ) : playing ? (
            <Pause size={14} strokeWidth={2} />
          ) : (
            <Play size={14} strokeWidth={2} style={{ marginLeft: 1 }} />
          )}
        </button>

        <div className="voice-meters" data-active={playing ? 'true' : undefined} aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>

        <div className="voice-track-wrap">
          <div
            className="voice-track"
            role="slider"
            aria-label="播放进度"
            aria-valuemin={0}
            aria-valuemax={Math.round(durationMs / 1000)}
            aria-valuenow={Math.round(progressMs / 1000)}
            tabIndex={0}
            onClick={(e) => {
              const audio = audioRef.current;
              if (!audio || !durationMs) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
              audio.currentTime = (ratio * durationMs) / 1000;
              setProgressMs(ratio * durationMs);
            }}
            onKeyDown={(e) => {
              const audio = audioRef.current;
              if (!audio || !durationMs) return;
              const durSec = durationMs / 1000;
              let nextSec: number | null = null;
              if (e.key === 'ArrowRight') nextSec = Math.min(durSec, audio.currentTime + 5);
              else if (e.key === 'ArrowLeft') nextSec = Math.max(0, audio.currentTime - 5);
              else if (e.key === 'Home') nextSec = 0;
              else if (e.key === 'End') nextSec = durSec;
              if (nextSec !== null) {
                e.preventDefault();
                audio.currentTime = nextSec;
                setProgressMs(nextSec * 1000);
              }
            }}
          >
            <div className="voice-track-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="voice-track-meta">
            <span className="voice-caption">
              {loading
                ? extCfg?.ttsModel?.endsWith('-free')
                  ? `正在用 ${extCfg.ttsModel} 合成语音（免费队列约 10–35 秒）…`
                  : '正在合成语音…'
                : caption || '点击播放，立即朗读今日安排'}
            </span>
            {durationMs > 0 && (
              <span className="mono voice-time">
                {formatDurationMs(progressMs)} / {formatDurationMs(durationMs)}
              </span>
            )}
          </div>
        </div>

        <div className="voice-bar-selectors">
          {extCfg && extCfg.voicePresets.length > 0 && extCfg.ttsDriver !== 'browser' && (
            <span className="folio-select-wrap">
              <select
                className="voice-mini-select"
                aria-label="选择播报音色"
                value={voicePresetId}
                onChange={(e) => {
                  setVoicePresetId(e.target.value);
                  stopPlayback();
                }}
              >
                {extCfg.voicePresets.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} strokeWidth={1.8} className="folio-select-chevron" aria-hidden="true" />
            </span>
          )}
          <button
            type="button"
            className="ghost-btn mono"
            title="切换倍速"
            onClick={() => {
              const idx = SPEEDS.indexOf(speed as (typeof SPEEDS)[number]);
              const next = SPEEDS[(idx + 1) % SPEEDS.length]!;
              setSpeed(next);
              stopPlayback();
            }}
          >
            {speed === 1 ? '1.0' : String(speed)}×
          </button>
          <button
            type="button"
            className="icon-btn"
            title="重新生成播报"
            aria-label="重新生成播报"
            disabled={loading}
            onClick={() => void startBriefing(true)}
          >
            <RefreshCw size={12.5} strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </LiquidSurface>
  );
}
