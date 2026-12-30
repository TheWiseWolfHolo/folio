/** A validated byte interval, relative to the start of the stored object. */
export interface ByteRange {
  offset: number;
  length: number;
}

export interface ArchiveObjectMeta {
  key: string;
  size: number;
  etag?: string;
  contentType?: string;
  uploadedAt?: string;
}

/**
 * Portable archive port.
 * Identical layout across Cloudflare R2, S3-compatible stores, WebDAV, and local filesystem/Git:
 *   - captures/YYYY/MM/<captureId>.json   (immutable raw capture receipts)
 *   - mirror/items/<horizon>/<id>.md      (human-readable Markdown mirror for non-private items)
 *   - backups/<timestamp>.enc.json        (AES-256-GCM encrypted full backup envelope)
 *   - backups/<timestamp>.sha256          (integrity manifest)
 */
export interface BlobArchiveAdapter {
  readonly backendName: string;
  putImmutable(key: string, body: Uint8Array | string, contentType?: string): Promise<{ etag?: string; created: boolean }>;
  put(key: string, body: Uint8Array | string, opts?: { contentType?: string; ifMatchEtag?: string }): Promise<{ etag?: string }>;
  get(key: string): Promise<Uint8Array | null>;
  getStream?(key: string, opts?: { range: ByteRange }): Promise<ReadableStream<Uint8Array> | null>;
  head(key: string): Promise<ArchiveObjectMeta | null>;
  delete(key: string): Promise<void>;
  listPrefix(prefix: string, limit?: number): Promise<ArchiveObjectMeta[]>;
}

export class NoopArchiveAdapter implements BlobArchiveAdapter {
  readonly backendName = 'none';
  async putImmutable(): Promise<{ etag?: string; created: boolean }> {
    return { created: false };
  }
  async put(): Promise<{ etag?: string }> {
    return {};
  }
  async get(): Promise<Uint8Array | null> {
    return null;
  }
  async head(): Promise<ArchiveObjectMeta | null> {
    return null;
  }
  async delete(): Promise<void> {}
  async listPrefix(): Promise<ArchiveObjectMeta[]> {
    return [];
  }
}
