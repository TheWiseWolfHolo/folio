import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import type { ArchiveObjectMeta, BlobArchiveAdapter } from './adapter.js';
import { sha256Hex } from '../crypto.js';

/**
 * Local filesystem / Git-friendly archive mirror.
 * Enforces path traversal protection and atomic create-once semantics (`wx`) for immutable keys.
 */
export class LocalFsArchiveAdapter implements BlobArchiveAdapter {
  readonly backendName = 'local-fs';
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private safePath(key: string): string {
    if (!key || key.includes('\0') || key.includes(':')) {
      throw new Error(`Invalid archive key (forbidden character): ${key}`);
    }
    const cleanKey = key.replace(/^\/+/, '').replace(/\\/g, '/');
    const target = resolve(this.rootDir, normalize(cleanKey));
    const rel = relative(this.rootDir, target);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) {
      throw new Error(`Invalid archive key (path traversal blocked): ${key}`);
    }
    return target;
  }

  async putImmutable(
    key: string,
    body: Uint8Array | string
  ): Promise<{ etag?: string; created: boolean }> {
    const full = this.safePath(key);
    await mkdir(dirname(full), { recursive: true });
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    const etag = await sha256Hex(bytes);
    try {
      await writeFile(full, bytes, { flag: 'wx' });
      return { etag, created: true };
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'EEXIST') {
        return { etag, created: false };
      }
      throw err;
    }
  }

  async put(key: string, body: Uint8Array | string): Promise<{ etag?: string }> {
    const full = this.safePath(key);
    await mkdir(dirname(full), { recursive: true });
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    const etag = await sha256Hex(bytes);
    await writeFile(full, bytes);
    return { etag };
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const full = this.safePath(key);
      const buf = await readFile(full);
      return new Uint8Array(buf);
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async head(key: string): Promise<ArchiveObjectMeta | null> {
    try {
      const full = this.safePath(key);
      const st = await stat(full);
      if (!st.isFile()) return null;
      return { key, size: st.size, uploadedAt: st.mtime.toISOString() };
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const full = this.safePath(key);
    await rm(full, { force: true });
  }

  async listPrefix(prefix: string, limit = 100): Promise<ArchiveObjectMeta[]> {
    const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\\/g, '/');
    const results: ArchiveObjectMeta[] = [];

    const walk = async (dir: string): Promise<void> => {
      if (results.length >= limit) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= limit) return;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          const relKey = relative(this.rootDir, abs).replace(/\\/g, '/');
          if (relKey.startsWith(cleanPrefix)) {
            const st = await stat(abs);
            results.push({ key: relKey, size: st.size, uploadedAt: st.mtime.toISOString() });
          }
        }
      }
    };

    await walk(this.rootDir);
    return results.sort((a, b) => a.key.localeCompare(b.key));
  }
}
