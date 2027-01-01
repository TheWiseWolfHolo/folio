import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, FileText, Image as ImageIcon, Lock, Mic, MicOff, Paperclip, Plus, X } from 'lucide-react';
import { parseCaptureHints } from '../lib/capture-parse';
import { formatBytes, formatDurationMs, pickSupportedAudioMime, prepareFileForUpload } from '../lib/media';
import type { Horizon } from '../lib/types';

export interface PendingAttachmentDraft {
  id: string;
  blob: Blob;
  filename: string;
  kind: 'image' | 'audio' | 'file';
  sizeBytes: number;
  durationMs?: number;
  previewUrl?: string;
}

export interface CaptureSubmitPayload {
  rawText: string;
  cleanText: string;
  kind: 'text' | 'voice';
  visibility: 'standard' | 'private';
  directTaskHorizon?: Horizon;
  effortMin?: number;
  remindAt?: string;
  tags?: string[];
  pendingAttachments?: PendingAttachmentDraft[];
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
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentDraft[]>([]);

  const recRef = useRef<InstanceType<SpeechRecognitionCtor> | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordStartMsRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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

  async function addFilesToDraft(files: FileList | File[]) {
    const list = Array.from(files).slice(0, 5);
    if (list.length === 0) return;
    setExpanded(true);
    const added: PendingAttachmentDraft[] = [];
    for (const f of list) {
      const prepared = await prepareFileForUpload(f);
      const mime = (prepared.blob.type || f.type || '').toLowerCase();
      const kind: 'image' | 'audio' | 'file' = mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
      const previewUrl = kind === 'image' ? URL.createObjectURL(prepared.blob) : undefined;
      added.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        blob: prepared.blob,
        filename: prepared.filename,
        kind,
        sizeBytes: prepared.blob.size,
        previewUrl,
      });
    }
    setPendingAttachments((prev) => [...prev, ...added].slice(0, 6));
  }

  function removePendingAttachment(id: string) {
    setPendingAttachments((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((p) => p.id !== id);
    });
  }

  async function startAudioMeter(): Promise<MediaStream | null> {
    if (!navigator.mediaDevices?.getUserMedia) return null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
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
      }
      return stream;
    } catch {
      return null;
    }
  }

  function stopVoiceCapture() {
    try {
      recRef.current?.stop();
    } catch {}
    recRef.current = null;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {}
    } else {
      stopAudioMeter();
    }
    setRecording(false);
  }

  async function toggleVoice() {
    setExpanded(true);
    if (recording) {
      stopVoiceCapture();
      return;
    }
    setVoiceHint(null);
    const stream = await startAudioMeter();
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;

    if (!stream && !Ctor) {
      setVoiceHint('无法访问麦克风，请检查浏览器麦克风权限');
      inputRef.current?.focus();
      return;
    }

    usedVoiceRef.current = true;
    setElapsedSec(0);
    setRecording(true);
    recordStartMsRef.current = Date.now();

    // Always capture real compressed audio note via MediaRecorder (works on Zen/Firefox too!)
    if (stream && typeof MediaRecorder !== 'undefined') {
      try {
        const picked = pickSupportedAudioMime();
        const recorder = picked.mimeType ? new MediaRecorder(stream, { mimeType: picked.mimeType }) : new MediaRecorder(stream);
        audioChunksRef.current = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
        };
        recorder.onstop = () => {
          const durationMs = Math.max(500, Date.now() - recordStartMsRef.current);
          const chunks = audioChunksRef.current;
          audioChunksRef.current = [];
          mediaRecorderRef.current = null;
          stopAudioMeter();
          if (chunks.length > 0) {
            const audioBlob = new Blob(chunks, { type: recorder.mimeType || picked.mimeType || 'audio/webm' });
            if (audioBlob.size > 0) {
              const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
              setPendingAttachments((prev) => [
                ...prev,
                {
                  id: `aud-${Date.now().toString(36)}`,
                  blob: audioBlob,
                  filename: `语音记录-${stamp}.${picked.ext}`,
                  kind: 'audio',
                  sizeBytes: audioBlob.size,
                  durationMs,
                },
              ]);
            }
          }
        };
        mediaRecorderRef.current = recorder;
        recorder.start(250);
      } catch {
        // continue with SpeechRecognition if available
      }
    }

    if (Ctor) {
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
        setText(baseText ? `${baseText}\n${transcript}` : transcript);
      };
      rec.onerror = (ev) => {
        if (!mediaRecorderRef.current) {
          setVoiceHint(`${formatSpeechError(ev.error)}，已保留语音录音`);
        }
      };
      rec.onend = () => {
        recRef.current = null;
      };
      recRef.current = rec;
      try {
        rec.start();
      } catch {}
    } else {
      setVoiceHint('正在录制语音条，停止后将作为音频附件保存至 R2');
    }
  }

  async function submit() {
    const cleanRaw = text.trim();
    if ((!cleanRaw && pendingAttachments.length === 0) || busy) return;
    if (recording) {
      stopVoiceCapture();
    }
    const fallbackLabel =
      cleanRaw ||
      (pendingAttachments.some((a) => a.kind === 'audio')
        ? '语音记录'
        : pendingAttachments.some((a) => a.kind === 'image')
          ? `图片备忘（${pendingAttachments.length} 张）`
          : `附件备忘：${pendingAttachments[0]?.filename ?? '文件'}`);
    setBusy(true);
    try {
      const directHorizon: Horizon | undefined =
        parsed?.detectedHorizon ??
        (effectiveTarget === 'today' ? 'today' : effectiveTarget === 'evening' ? 'evening' : undefined);
      const accepted = await onCapture({
        rawText: fallbackLabel,
        cleanText: parsed?.cleanText || fallbackLabel,
        kind: usedVoiceRef.current || pendingAttachments.some((a) => a.kind === 'audio') ? 'voice' : 'text',
        visibility: effectivePrivate ? 'private' : 'standard',
        directTaskHorizon: directHorizon,
        effortMin: parsed?.detectedEffortMin,
        remindAt: parsed?.detectedRemindAt,
        tags: parsed?.detectedTags.length ? parsed.detectedTags : undefined,
        pendingAttachments: pendingAttachments.length > 0 ? pendingAttachments : undefined,
      });
      if (accepted) {
        pendingAttachments.forEach((p) => {
          if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
        });
        setPendingAttachments([]);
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
      Boolean(parsed?.detectedRemindAt) ||
      Boolean(parsed?.detectedPrivate) ||
      (parsed?.detectedTags.length ?? 0) > 0);

  const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const ss = String(elapsedSec % 60).padStart(2, '0');
  const isOpen =
    mode === 'sheet' || alwaysExpanded || expanded || text.length > 0 || recording || pendingAttachments.length > 0;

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
        if (mode === 'sheet' || alwaysExpanded || text.trim() || recording || pendingAttachments.length > 0) return;
        if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
          setExpanded(false);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          void addFilesToDraft(e.dataTransfer.files);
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
          onPaste={(e) => {
            const files = e.clipboardData?.files;
            if (files && files.length > 0) {
              e.preventDefault();
              void addFilesToDraft(files);
            }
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
              {parsed.detectedRemindLabel && <span className="hint-pill mono">提醒 {parsed.detectedRemindLabel}</span>}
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

          {pendingAttachments.length > 0 && (
            <div className="composer-attachments">
              {pendingAttachments.map((att) => (
                <div key={att.id} className="composer-att-chip">
                  {att.kind === 'image' && att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.filename} className="composer-att-thumb" />
                  ) : att.kind === 'audio' ? (
                    <Mic size={12} strokeWidth={1.8} />
                  ) : att.kind === 'image' ? (
                    <ImageIcon size={12} strokeWidth={1.8} />
                  ) : (
                    <FileText size={12} strokeWidth={1.8} />
                  )}
                  <span className="composer-att-name">{att.filename}</span>
                  <span className="mono composer-att-size">
                    {att.durationMs ? formatDurationMs(att.durationMs) : formatBytes(att.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    className="hint-clear-btn"
                    aria-label={`移除 ${att.filename}`}
                    onClick={() => removePendingAttachment(att.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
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

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="sr-only"
                  onChange={(e) => {
                    if (e.target.files) void addFilesToDraft(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="attr-chip"
                  aria-label="添加图片或文件附件"
                  title="添加图片、语音或文件（也支持直接粘贴截图或拖入）"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip size={12} strokeWidth={1.75} />
                  <span>附件</span>
                </button>

                <button
                  type="button"
                  className="attr-chip"
                  data-recording={recording ? 'true' : undefined}
                  aria-pressed={recording}
                  aria-label={recording ? '停止录制语音' : '录制语音'}
                  onClick={() => void toggleVoice()}
                  title="录制语音条（兼容火狐内核）"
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
                disabled={(!text.trim() && pendingAttachments.length === 0) || busy}
                onClick={() => void submit()}
              >
                <CornerDownLeft size={12.5} strokeWidth={2} />
                <span>
                  {busy
                    ? pendingAttachments.length > 0
                      ? '上传中…'
                      : '保存中…'
                    : effectiveTarget === 'inbox'
                      ? '保存'
                      : effectiveTarget === 'evening'
                        ? '加入今晚'
                        : '加入今日'}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
