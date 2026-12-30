import React, { useRef, useState } from 'react';
import { Download, FileText, Lock, Mic, Paperclip, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatDurationMs, prepareFileForUpload } from '../lib/media';
import type { AttachmentRecord } from '../lib/types';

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
                onClick={() => setLightbox(att)}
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
                {att.durationMs != null && <span className="mono att-size">{formatDurationMs(att.durationMs)}</span>}
                <span className="mono att-size">{formatBytes(att.sizeBytes)}</span>
                {att.encrypted && <Lock size={11} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />}
                {canDelete && (
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ marginLeft: 'auto' }}
                    aria-label={`删除 ${att.filename}`}
                    disabled={busy}
                    onClick={() => void handleDelete(att)}
                  >
                    <Trash2 size={12} strokeWidth={1.75} />
                  </button>
                )}
              </div>
              <audio controls preload="none" className="att-audio-player" src={api.attachmentBlobUrl(att.id)} />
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
              <span className="att-filename">{att.filename}</span>
              <span className="mono att-size">{formatBytes(att.sizeBytes)}</span>
              {att.encrypted && <Lock size={11} strokeWidth={1.8} style={{ color: 'var(--sage)' }} />}
              <a
                href={api.attachmentBlobUrl(att.id)}
                target="_blank"
                rel="noopener noreferrer"
                className="ghost-btn"
                style={{ marginLeft: 'auto' }}
              >
                <Download size={12} strokeWidth={1.8} />
                <span>下载</span>
              </a>
              {canDelete && (
                <button
                  type="button"
                  className="icon-btn"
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

      {lightbox && (
        <div
          className="att-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.filename}
          onClick={() => setLightbox(null)}
        >
          <div className="att-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="att-lightbox-head">
              <span>{lightbox.filename}</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <a
                  href={api.attachmentBlobUrl(lightbox.id)}
                  download={lightbox.filename}
                  className="ghost-btn"
                >
                  <Download size={13} strokeWidth={1.8} />
                  <span>原图</span>
                </a>
                <button type="button" className="icon-btn" onClick={() => setLightbox(null)} aria-label="关闭预览">
                  <X size={15} />
                </button>
              </div>
            </div>
            <img src={api.attachmentBlobUrl(lightbox.id)} alt={lightbox.filename} className="att-lightbox-img" />
          </div>
        </div>
      )}
    </div>
  );
}
