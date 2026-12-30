/**
 * Client-side media helpers: gentle image compression for R2 efficiency,
 * human-readable byte/duration formatting, and zero-cost browser Web Speech fallback.
 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Compresses large bitmap images (PNG/JPEG/WebP > 450 KB or > 1600px) onto a canvas
 * before uploading to R2 so personal 10 GB free storage lasts for years.
 */
export async function prepareFileForUpload(file: File): Promise<{ blob: Blob; filename: string }> {
  const mime = (file.type || '').toLowerCase();
  const isCompressibleImage =
    (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') && file.size > 420 * 1024;
  if (!isCompressibleImage || typeof createImageBitmap !== 'function') {
    return { blob: file, filename: file.name || 'attachment' };
  }

  try {
    const bitmap = await createImageBitmap(file);
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return { blob: file, filename: file.name };
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const outBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/webp', 0.84)
    );
    if (outBlob && outBlob.size > 0 && outBlob.size < file.size * 0.92) {
      const base = (file.name || 'image').replace(/\.[^.]+$/, '');
      return { blob: outBlob, filename: `${base}.webp` };
    }
    return { blob: file, filename: file.name };
  } catch {
    return { blob: file, filename: file.name };
  }
}

export function pickSupportedAudioMime(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === 'undefined') return { mimeType: 'audio/webm', ext: 'webm' };
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' },
    { mimeType: 'audio/mp4', ext: 'm4a' },
    { mimeType: 'audio/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

export function speakWithBrowserSpeech(text: string, speed = 1.0, onEnd?: () => void): boolean {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return false;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    utter.rate = Math.min(2.0, Math.max(0.5, speed));
    utter.onend = () => onEnd?.();
    utter.onerror = () => onEnd?.();
    window.speechSynthesis.speak(utter);
    return true;
  } catch {
    return false;
  }
}

export function stopBrowserSpeech(): void {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
}
