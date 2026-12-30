import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileText, Lock, Mic, Paperclip, Pause, Play, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatDurationMs, prepareFileForUpload } from '../lib/media';
import type { AttachmentRecord } from '../lib/types';

function InlineAudioPlayer({ src, initialDurationMs }: { src: string; initialDurationMs: number | null }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState(initialDurationMs ?? 0);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
    };
  }, []);

  function toggle() {
    if (!audioRef.current) {
      const a = new Audio(src);
      a.preload = 'metadata';
      a.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(a.duration) && a.duration > 0) setDurationMs(a.duration * 1000);
      });
      a.addEventListener('timeupdate', () => {
        setCurrentMs(a.currentTime * 1000);
        if (Number.isFinite(a.duration) && a.duration > 0) setDurationMs(a.duration * 1000);
      });
      a.addEventListener('ended', () => {
        setPlaying(false);
        setCurrentMs(0);
      });
      a.addEventListener('pause', () => setPlaying(false));
      a.addEventListener('play', () => setPlaying(true));
      audioRef.current = a;
    }
    const a = audioRef.current;
    if (playing) {
      a.pause();
    } else {
      void a.play().catch(() => setPlaying(false));
    }
  }

  const pct = durationMs > 0 ? Math.min(100, (currentMs / durationMs) * 100) : 0;

  return (
    <div className="att-custom-audio">
      <button
        type="button"
        className="att-audio-play-btn"
        onClick={toggle}
        aria-label={playing ? '暂停语音条' : '播放语音条'}
      >
        {playing ? <Pause size={12} strokeWidth={2} /> : <Play size={12} strokeWidth={2} style={{ marginLeft: 1 }} />}
      </button>
      <div
        className="att-audio-track"
        role="slider"
        tabIndex={0}
        aria-label="语音条进度"
        aria-valuemin={0}
        aria-valuemax={Math.round(durationMs / 1000)}
        aria-valuenow={Math.round(currentMs / 1000)}
        onClick={(e) => {
          const a = audioRef.current;
          if (!a || !durationMs) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          a.currentTime = (ratio * durationMs) / 1000;
          setCurrentMs(ratio * durationMs);
        }}
        onKeyDown={(e) => {
          const a = audioRef.current;
          if (!a || !durationMs) return;
          const durSec = durationMs / 1000;
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            a.currentTime = Math.min(durSec, a.currentTime + 5);
            setCurrentMs(a.currentTime * 1000);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            a.currentTime = Math.max(0, a.currentTime - 5);
            setCurrentMs(a.currentTime * 1000);
          }
        }}
      >
        <div className="att-audio-fill" style={{ width: `${pct}%` }} />
      </div>
      <span className="mono att-size">
        {currentMs > 0 ? `${formatDurationMs(currentMs)} / ` : ''}
        {formatDurationMs(durationMs)}
      </span>
    </div>
  );
}

interface AttachmentStripProps {
  attachments: AttachmentRecord[];
  itemId?: string;
  captureId?: string;
  visibility?: 'standard' | 'private';
  canUpload?: boolean;
  canDelete?: boolean;
  onChanged?: () => Promise<void>;
  onNotify?: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError?: (err: unknown) => void;
}

export function AttachmentStrip({
  attachments,
  itemId,
  captureId,
  visibility = 'standard',
  canUpload = false,
  canDelete = false,
  onChanged,
  onNotify,
  onError,
}: AttachmentStripProps) {
  const [busy, setBusy] = useState(false);
  const [lightbox, setLightbox] = useState<AttachmentRecord | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!lightbox) return;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setLightbox(null);
        setTimeout(() => triggerBtnRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [lightbox]);

  if (!canUpload && attachments.length === 0) return null;

  async function handleFileSelect(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    try {
      for (const file of Array.from(files).slice(0, 5)) {
        const prepared = await prepareFileForUpload(file);
        await api.uploadAttachment({
          file: prepared.blob,
          filename: prepared.filename,
          itemId,
          captureId,
          visibility,
        });
      }
      onNotify?.('附件已上传至 R2');
      await onChanged?.();
    } catch (err) {
      onError?.(err);
    } finally {
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleDelete(att: AttachmentRecord) {
    setBusy(true);
    try {
      await api.deleteAttachment(att.id);
      onNotify?.(`已删除附件「${att.filename}」`);
      await onChanged?.();
    } catch (err) {
      onError?.(err);
    } finally {
      setBusy(false);
    }
  }

  const images = attachments.filter((a) => a.kind === 'image');
  const audios = attachments.filter((a) => a.kind === 'audio');
  const files = attachments.filter((a) => a.kind === 'file');

  return (
    <div className="att-strip">
      {images.length > 0 && (
        <div className="att-image-grid">
          {images.map((att) => (
            <div key={att.id} className="att-image-card">
              <button
                type="button"
                className="att-image-btn"
                onClick={(e) => {
                  triggerBtnRef.current = e.currentTarget;
                  setLightbox(att);
                }}
                title={att.filename}
              >
                <img
                  src={api.attachmentBlobUrl(att.id)}
                  alt={att.filename}
                  loading="lazy"
                  className="att-thumb"
                />
                {att.encrypted && (
                  <span className="att-lock-pip" title="已加密存储">
                    <Lock size={10} strokeWidth={2} />
                  </span>
                )}
              </button>
              {canDelete && (
                <button
                  type="button"
                  className="att-remove-btn"
                  aria-label={`删除 ${att.filename}`}
                  disabled={busy}
                  onClick={() => void handleDelete(att)}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {audios.length > 0 && (
        <div className="att-audio-list">
          {audios.map((att) => (
            <div key={att.id} className="att-audio-row">
              <div className="att-audio-meta">
                <Mic size={12.5} strokeWidth={1.8} />
                <span className="att-filename">{att.filename}</span>
                <span className="mono att-size">{formatBytes(att.sizeBytes)}</span>
                {att.encrypted && <Lock size={11} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />}
                {canDelete && (
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ marginLeft: 'auto', flexShrink: 0 }}
                    aria-label={`删除 ${att.filename}`}
                    disabled={busy}
                    onClick={() => void handleDelete(att)}
                  >
                    <Trash2 size={12} strokeWidth={1.75} />
                  </button>
                )}
              </div>
              <InlineAudioPlayer src={api.attachmentBlobUrl(att.id)} initialDurationMs={att.durationMs} />
              {att.transcript && <div className="att-transcript">{att.transcript}</div>}
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="att-file-list">
          {files.map((att) => (
            <div key={att.id} className="att-file-row">
              <FileText size={13} strokeWidth={1.75} />
              <span className="att-filename" title={att.filename}>{att.filename}</span>
              <span className="mono att-size">{formatBytes(att.sizeBytes)}</span>
              {att.encrypted && <Lock size={11} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />}
              <a
                href={api.attachmentBlobUrl(att.id)}
                target="_blank"
                rel="noopener noreferrer"
                className="ghost-btn"
              >
                <Download size={12} strokeWidth={1.8} />
                <span>下载</span>
              </a>
              {canDelete && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ flexShrink: 0 }}
                  aria-label={`删除 ${att.filename}`}
                  disabled={busy}
                  onClick={() => void handleDelete(att)}
                >
                  <Trash2 size={12} strokeWidth={1.75} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {canUpload && (
        <div className="att-upload-bar">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="sr-only"
            onChange={(e) => void handleFileSelect(e.target.files)}
          />
          <button
            type="button"
            className="ghost-btn"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={12.5} strokeWidth={1.8} />
            <span>{busy ? '上传中…' : '添加图片、语音或文件'}</span>
          </button>
        </div>
      )}

      {lightbox &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="att-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={lightbox.filename}
            onClick={() => {
              setLightbox(null);
              setTimeout(() => triggerBtnRef.current?.focus(), 0);
            }}
          >
            <div className="att-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <div className="att-lightbox-head">
                <span className="att-filename">{lightbox.filename}</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                  <a
                    href={api.attachmentBlobUrl(lightbox.id)}
                    download={lightbox.filename}
                    className="ghost-btn"
                  >
                    <Download size={13} strokeWidth={1.8} />
                    <span>原图</span>
                  </a>
                  <button
                    ref={closeBtnRef}
                    type="button"
                    className="icon-btn"
                    onClick={() => {
                      setLightbox(null);
                      setTimeout(() => triggerBtnRef.current?.focus(), 0);
                    }}
                    aria-label="关闭预览"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
              <img src={api.attachmentBlobUrl(lightbox.id)} alt={lightbox.filename} className="att-lightbox-img" />
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
