import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Lock, Mic, MicOff, Plus, X } from 'lucide-react';
import { parseCaptureHints } from '../lib/capture-parse';
import type { Horizon } from '../lib/types';

export interface CaptureSubmitPayload {
  rawText: string;
  cleanText: string;
  kind: 'text' | 'voice';
  visibility: 'standard' | 'private';
  directTaskHorizon?: Horizon;
  effortMin?: number;
  tags?: string[];
}

interface DropComposerProps {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  encryptionEnabled: boolean;
  mode?: 'inline' | 'sheet';
  defaultTarget?: 'inbox' | 'today' | 'evening';
  alwaysExpanded?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  onCapture: (payload: CaptureSubmitPayload) => Promise<boolean>;
  onCancel?: () => void;
}

type SpeechRecognitionCtor = new () => {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

const DRAFT_STORAGE_KEY = 'folio-drop-draft-v2';
type TargetMode = 'inbox' | 'today' | 'evening';

const NEEDLE_COUNT = 18;
const IDLE_NEEDLES: number[] = Array.from({ length: NEEDLE_COUNT }, (_, i) => {
  const wave = Math.sin((i / (NEEDLE_COUNT - 1)) * Math.PI);
  return +(0.22 + wave * 0.44).toFixed(2);
});

function formatSpeechError(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return '未获得麦克风权限';
    case 'no-speech':
      return '未检测到声音';
    case 'audio-capture':
      return '未找到可用麦克风';
    case 'network':
      return '语音服务连接失败';
    default:
      return '语音听写暂不可用';
  }
}

function readDraft(): { text: string; isPrivate: boolean; target: TargetMode } {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return { text: '', isPrivate: false, target: 'inbox' };
    const parsed = JSON.parse(raw) as Partial<{ text: string; isPrivate: boolean; target: TargetMode }>;
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      isPrivate: Boolean(parsed.isPrivate),
      target: parsed.target === 'today' || parsed.target === 'evening' ? parsed.target : 'inbox',
    };
  } catch {
    return { text: '', isPrivate: false, target: 'inbox' };
  }
}

export function DropComposer({
  inputRef,
  encryptionEnabled,
  mode = 'sheet',
  defaultTarget,
  alwaysExpanded = false,
  autoFocus = false,
  placeholder,
  onCapture,
  onCancel,
}: DropComposerProps) {
  const initial = readDraft();
  const [text, setText] = useState(initial.text);
  const [isPrivate, setIsPrivate] = useState(initial.isPrivate);
  const [target, setTarget] = useState<TargetMode>(defaultTarget ?? initial.target);
  const [expanded, setExpanded] = useState<boolean>(mode === 'sheet' || alwaysExpanded || Boolean(initial.text));
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [waveBars, setWaveBars] = useState<number[]>(IDLE_NEEDLES);
  const [busy, setBusy] = useState(false);
  const [voiceHint, setVoiceHint] = useState<string | null>(null);
  const [ignoreParsed, setIgnoreParsed] = useState(false);

  const recRef = useRef<InstanceType<SpeechRecognitionCtor> | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const waveRafRef = useRef<number>(0);
  const usedVoiceRef = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const parsed = useMemo(() => (ignoreParsed ? null : parseCaptureHints(text)), [text, ignoreParsed]);
  const effectiveTarget: TargetMode =
    parsed?.detectedHorizon === 'today' || parsed?.detectedHorizon === 'now'
      ? 'today'
      : parsed?.detectedHorizon === 'evening'
        ? 'evening'
        : target;
  const effectivePrivate = isPrivate || Boolean(parsed?.detectedPrivate);

  useEffect(() => {
    if (defaultTarget) setTarget(defaultTarget);
  }, [defaultTarget]);

  useEffect(() => {
    if (autoFocus) {
      setExpanded(true);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [autoFocus, inputRef]);

  useEffect(() => {
    try {
      if (!text && !isPrivate && target === 'inbox') {
        localStorage.removeItem(DRAFT_STORAGE_KEY);
      } else {
        localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ text, isPrivate, target }));
      }
    } catch {
      // ignore storage limits
    }
  }, [text, isPrivate, target]);

  const stopAudioMeter = () => {
    if (waveRafRef.current) {
      cancelAnimationFrame(waveRafRef.current);
      waveRafRef.current = 0;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    setWaveBars(IDLE_NEEDLES);
  };

  useEffect(() => {
    return () => {
      try {
        recRef.current?.stop();
      } catch {}
      stopAudioMeter();
    };
  }, []);

  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [recording]);

  async function startAudioMeter() {
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      src.connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const sample = () => {
        analyser.getByteFrequencyData(bins);
        const next = Array.from({ length: NEEDLE_COUNT }, (_, idx) => {
          const binIdx = 1 + Math.floor((idx / NEEDLE_COUNT) * Math.min(24, bins.length - 2));
          return Math.max(0.14, Math.min(1, (bins[binIdx] ?? 0) / 175));
        });
        setWaveBars(next);
        waveRafRef.current = requestAnimationFrame(sample);
      };
      waveRafRef.current = requestAnimationFrame(sample);
    } catch {
      // Fallback gracefully without live mic meter
    }
  }

  function toggleVoice() {
    setExpanded(true);
    if (recording) {
      try {
        recRef.current?.stop();
      } catch {}
      stopAudioMeter();
      setRecording(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      setVoiceHint('当前浏览器不支持语音听写，可直接使用系统语音输入');
      inputRef.current?.focus();
      return;
    }
    setVoiceHint(null);
    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    const baseText = text.trim();
    rec.onresult = (ev) => {
      let transcript = '';
      for (let i = 0; i < ev.results.length; i++) {
        transcript += ev.results[i]?.[0]?.transcript ?? '';
      }
      usedVoiceRef.current = true;
      setText(baseText ? `${baseText}\n${transcript}` : transcript);
    };
    rec.onerror = (ev) => {
      setVoiceHint(`${formatSpeechError(ev.error)}，可改用系统语音输入`);
      stopAudioMeter();
      setRecording(false);
    };
    rec.onend = () => {
      stopAudioMeter();
      setRecording(false);
    };
    recRef.current = rec;
    setElapsedSec(0);
    setRecording(true);
    void startAudioMeter();
    rec.start();
  }

  async function submit() {
    const cleanRaw = text.trim();
    if (!cleanRaw || busy) return;
    if (recording) {
      try {
        recRef.current?.stop();
      } catch {}
      stopAudioMeter();
      setRecording(false);
    }
    setBusy(true);
    try {
      const directHorizon: Horizon | undefined =
        parsed?.detectedHorizon ??
        (effectiveTarget === 'today' ? 'today' : effectiveTarget === 'evening' ? 'evening' : undefined);
      const accepted = await onCapture({
        rawText: cleanRaw,
        cleanText: parsed?.cleanText || cleanRaw,
        kind: usedVoiceRef.current ? 'voice' : 'text',
        visibility: effectivePrivate ? 'private' : 'standard',
        directTaskHorizon: directHorizon,
        effortMin: parsed?.detectedEffortMin,
        tags: parsed?.detectedTags.length ? parsed.detectedTags : undefined,
      });
      if (accepted) {
        setText('');
        setIgnoreParsed(false);
        usedVoiceRef.current = false;
        setVoiceHint(null);
        try {
          localStorage.removeItem(DRAFT_STORAGE_KEY);
        } catch {}
        if (mode === 'inline' && !alwaysExpanded) {
          setExpanded(false);
          inputRef.current?.blur();
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const hasHints =
    Boolean(parsed) &&
    (Boolean(parsed?.detectedHorizon) ||
      Boolean(parsed?.detectedEffortMin) ||
      Boolean(parsed?.detectedPrivate) ||
      (parsed?.detectedTags.length ?? 0) > 0);

  const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const ss = String(elapsedSec % 60).padStart(2, '0');
  const isOpen = mode === 'sheet' || alwaysExpanded || expanded || text.length > 0 || recording;

  const activePlaceholder =
    placeholder ??
    (effectiveTarget === 'inbox'
      ? '随手记下想法、备忘或语音内容…'
      : effectiveTarget === 'evening'
        ? '添加一条今晚待办…'
        : '添加一条今日待办…');

  return (
    <div
      ref={containerRef}
      className={mode === 'inline' ? 'inline-drop' : undefined}
      aria-label="快速记录"
      data-mode={mode}
      data-expanded={isOpen ? 'true' : 'false'}
      data-private={effectivePrivate ? 'true' : undefined}
      onBlur={(e) => {
        if (mode === 'sheet' || alwaysExpanded || text.trim() || recording) return;
        if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
          setExpanded(false);
        }
      }}
    >
      <div
        style={
          mode === 'inline' && !isOpen
            ? { display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }
            : undefined
        }
      >
        {mode === 'inline' && !isOpen && (
          <Plus size={15} strokeWidth={1.75} style={{ flexShrink: 0 }} aria-hidden="true" />
        )}
        <textarea
          ref={inputRef}
          rows={isOpen ? Math.min(7, Math.max(mode === 'sheet' ? 3 : 2, text.split('\n').length)) : 1}
          className="composer-textarea"
          style={
            mode === 'inline'
              ? isOpen
                ? { minHeight: 54 }
                : { minHeight: 24, height: 24, lineHeight: '24px', fontSize: 14.5, overflow: 'hidden' }
              : undefined
          }
          value={text}
          onFocus={() => setExpanded(true)}
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value) setIgnoreParsed(false);
          }}
          placeholder={isOpen ? activePlaceholder : '记一笔…'}
          onKeyDown={(e) => {
            // Strict CJK IME composition guard
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void submit();
            } else if (e.key === 'Enter' && !e.shiftKey && !text.includes('\n')) {
              e.preventDefault();
              void submit();
            } else if (e.key === 'Escape') {
              if (!text.trim()) {
                if (mode === 'inline') setExpanded(false);
                (e.target as HTMLTextAreaElement).blur();
                onCancel?.();
              } else {
                (e.target as HTMLTextAreaElement).blur();
              }
            }
          }}
        />
      </div>

      {mode === 'inline' && !isOpen && (
        <div className="inline-drop-actions">
          <button
            type="button"
            className="inline-drop-mic"
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleVoice}
            aria-label="语音输入"
            title="语音输入"
          >
            <Mic size={14} strokeWidth={1.75} />
          </button>
          <span className="kbd-cap desktop-only">C</span>
        </div>
      )}

      {isOpen && (
        <>
          {hasHints && parsed && (
            <div className="composer-hints">
              {parsed.detectedHorizon && (
                <span className="hint-pill">
                  {parsed.detectedHorizon === 'now' ? '现在' : parsed.detectedHorizon === 'evening' ? '今晚' : '今日'}
                </span>
              )}
              {parsed.detectedEffortMin && <span className="hint-pill mono">{parsed.detectedEffortMin} 分钟</span>}
              {parsed.detectedPrivate && (
                <span className="hint-pill" data-tone="sage">
                  私密
                </span>
              )}
              {parsed.detectedTags.map((t) => (
                <span key={t} className="hint-pill mono">
                  #{t}
                </span>
              ))}
              <button
                type="button"
                className="hint-clear-btn"
                onClick={() => setIgnoreParsed(true)}
                aria-label="忽略自动识别标签"
                title="按纯文本保存"
              >
                <X size={11} />
              </button>
            </div>
          )}

          {voiceHint && (
            <div className="composer-voice-hint" role="status">
              {voiceHint}
            </div>
          )}

          <div className="composer-footer">
            <div className="composer-footer-left composer-chips">
              <div className="bare-mode-switcher composer-targets" role="tablist" aria-label="保存位置">
                {(
                  [
                    ['inbox', '收件箱'],
                    ['today', '今日'],
                    ['evening', '今晚'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    className="bare-mode-btn"
                    aria-selected={effectiveTarget === key}
                    onClick={() => setTarget(key)}
                  >
                    <span className="bare-mode-dot" aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              <div className="composer-toggles">
                <button
                  type="button"
                  className="attr-chip"
                  data-private="true"
                  aria-pressed={effectivePrivate}
                  aria-label={effectivePrivate ? '取消私密' : '设为私密'}
                  onClick={() => setIsPrivate((v) => !v)}
                  title={encryptionEnabled ? '加密保存，对 Agent 不可见' : '仅自己可见，对 Agent 不可见'}
                >
                  <Lock size={12} strokeWidth={1.75} />
                  <span>{effectivePrivate ? '已设私密' : '私密'}</span>
                </button>

                <button
                  type="button"
                  className="attr-chip"
                  data-recording={recording ? 'true' : undefined}
                  aria-pressed={recording}
                  aria-label={recording ? '停止语音输入' : '语音输入'}
                  onClick={toggleVoice}
                  title="语音输入"
                >
                  {recording ? (
                    <>
                      <span className="needle-wave" aria-hidden="true">
                        {waveBars.map((lvl, idx) => (
                          <span key={idx} style={{ transform: `scaleY(${lvl.toFixed(2)})` }} />
                        ))}
                      </span>
                      <span className="mono">{mm}:{ss}</span>
                      <MicOff size={12} strokeWidth={1.75} />
                    </>
                  ) : (
                    <>
                      <Mic size={12} strokeWidth={1.75} />
                      <span>语音</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="composer-footer-right composer-actions">
              {text.length > 0 && <span className="composer-char-count desktop-only">{text.length} 字</span>}
              <button
                type="button"
                className="btn-ink btn-sm"
                disabled={!text.trim() || busy}
                onClick={() => void submit()}
              >
                <CornerDownLeft size={12.5} strokeWidth={2} />
                <span>
                  {effectiveTarget === 'inbox' ? '保存' : effectiveTarget === 'evening' ? '加入今晚' : '加入今日'}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
