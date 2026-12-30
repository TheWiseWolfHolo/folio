import type { ArchiveObjectMeta, BlobArchiveAdapter, ByteRange } from './adapter.js';
import { bytesToHex, hmacSha256Raw, sha256Hex } from '../crypto.js';

/** Minimal Cloudflare Worker R2Bucket binding interface. */
export interface CloudflareR2Bucket {
  put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: {
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    }
  ): Promise<{ etag: string; size: number } | null>;
  get(key: string, opts?: { range: ByteRange }): Promise<{
    arrayBuffer(): Promise<ArrayBuffer>;
    body?: ReadableStream<Uint8Array>;
    etag: string;
    httpEtag?: string;
    size: number;
    httpMetadata?: { contentType?: string };
  } | null>;
  head(key: string): Promise<{ etag: string; httpEtag?: string; size: number; uploaded?: Date; httpMetadata?: { contentType?: string } } | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; etag: string; uploaded?: Date }>;
  }>;
}

/**
 * Native Cloudflare Worker R2 binding adapter.
 * Uses `onlyIf: { etagDoesNotMatch: '*' }` for atomic create-once immutable capture receipts.
 */
export class CloudflareR2BindingAdapter implements BlobArchiveAdapter {
  readonly backendName = 'cloudflare-r2';
  private readonly bucket: CloudflareR2Bucket;
  private readonly prefix: string;

  constructor(bucket: CloudflareR2Bucket, prefix = 'folio/') {
    this.bucket = bucket;
    const clean = prefix.replace(/^\/+|\/+$/g, '');
    this.prefix = clean ? `${clean}/` : '';
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key.replace(/^\/+/, '')}`;
  }

  async putImmutable(
    key: string,
    body: Uint8Array | string,
    contentType = 'application/octet-stream'
  ): Promise<{ etag?: string; created: boolean }> {
    const res = await this.bucket.put(this.fullKey(key), body, {
      httpMetadata: { contentType },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (!res) return { created: false };
    return { etag: res.etag, created: true };
  }

  async put(
    key: string,
    body: Uint8Array | string,
    opts?: { contentType?: string; ifMatchEtag?: string }
  ): Promise<{ etag?: string }> {
    const cleanEtag = opts?.ifMatchEtag
      ? opts.ifMatchEtag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
      : undefined;
    const res = await this.bucket.put(this.fullKey(key), body, {
      httpMetadata: opts?.contentType ? { contentType: opts.contentType } : undefined,
      onlyIf: cleanEtag ? { etagMatches: cleanEtag } : undefined,
    });
    if (!res && cleanEtag) {
      throw new Error(`R2 conditional write conflict (If-Match mismatch) for key ${key}`);
    }
    return { etag: res?.etag };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(this.fullKey(key));
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async getStream(key: string, opts?: { range: ByteRange }): Promise<ReadableStream<Uint8Array> | null> {
    const obj = await this.bucket.get(this.fullKey(key), opts);
    if (!obj) return null;
    return obj.body ?? new Response(await obj.arrayBuffer()).body;
  }

  async head(key: string): Promise<ArchiveObjectMeta | null> {
    const obj = await this.bucket.head(this.fullKey(key));
    if (!obj) return null;
    return {
      key,
      size: obj.size,
      etag: obj.httpEtag ?? obj.etag,
      contentType: obj.httpMetadata?.contentType,
      uploadedAt: obj.uploaded?.toISOString(),
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(this.fullKey(key));
  }

  async listPrefix(prefix: string, limit = 100): Promise<ArchiveObjectMeta[]> {
    const fullPrefix = this.fullKey(prefix);
    const res = await this.bucket.list({ prefix: fullPrefix, limit });
    return res.objects.map((o) => ({
      key: o.key.startsWith(this.prefix) ? o.key.slice(this.prefix.length) : o.key,
      size: o.size,
      etag: o.etag,
      uploadedAt: o.uploaded?.toISOString(),
    }));
  }
}

export interface S3SigV4Config {
  endpoint: string; // e.g. https://<accountid>.r2.cloudflarestorage.com
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string; // 'auto' for Cloudflare R2
  prefix?: string;
}

const enc = new TextEncoder();

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Zero-dependency WebCrypto AWS Signature v4 client for Cloudflare R2 and any S3-compatible bucket.
 * Works identically on Node 24 and Cloudflare Workers with atomic If-None-Match / If-Match support.
 */
export class S3SigV4ArchiveAdapter implements BlobArchiveAdapter {
  readonly backendName = 's3-r2-sigv4';
  private readonly cfg: Required<S3SigV4Config>;

  constructor(config: S3SigV4Config) {
    const cleanPrefix = (config.prefix ?? 'folio/').replace(/^\/+|\/+$/g, '');
    this.cfg = {
      endpoint: config.endpoint.replace(/\/+$/, ''),
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region ?? 'auto',
      prefix: cleanPrefix ? `${cleanPrefix}/` : '',
    };
  }

  private fullKey(key: string): string {
    return `${this.cfg.prefix}${key.replace(/^\/+/, '')}`;
  }

  private async signedFetch(
    method: 'PUT' | 'GET' | 'HEAD' | 'DELETE',
    objectPath: string,
    query: Record<string, string>,
    body: Uint8Array | null,
    extraHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const service = 's3';
    const region = this.cfg.region;

    const url = new URL(this.cfg.endpoint);
    const encodedPath = `/${encodeRfc3986(this.cfg.bucket)}${
      objectPath
        ? '/' +
          objectPath
            .split('/')
            .map((seg) => encodeRfc3986(seg))
            .join('/')
        : ''
    }`;
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(query[k] ?? '')}`)
      .join('&');

    const payloadHash = await sha256Hex(body ?? new Uint8Array());
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k.toLowerCase()] = v;
    }

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]!.trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      method,
      encodedPath,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');

    const kDate = await hmacSha256Raw(enc.encode(`AWS4${this.cfg.secretAccessKey}`), dateStamp);
    const kRegion = await hmacSha256Raw(kDate, region);
    const kService = await hmacSha256Raw(kRegion, service);
    const kSigning = await hmacSha256Raw(kService, 'aws4_request');
    const signature = bytesToHex(await hmacSha256Raw(kSigning, stringToSign));

    const fetchHeaders = new Headers();
    for (const [k, v] of Object.entries(headers)) {
      if (k !== 'host') fetchHeaders.set(k, v);
    }
    fetchHeaders.set(
      'Authorization',
      `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    );

    const fullUrl = `${this.cfg.endpoint}${encodedPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    const bodyCopy = body ? new Uint8Array(body) : undefined;
    return fetch(fullUrl, {
      method,
      headers: fetchHeaders,
      body: bodyCopy,
    });
  }

  async putImmutable(
    key: string,
    body: Uint8Array | string,
    contentType = 'application/octet-stream'
  ): Promise<{ etag?: string; created: boolean }> {
    const bytes = typeof body === 'string' ? enc.encode(body) : body;
    const res = await this.signedFetch('PUT', this.fullKey(key), {}, bytes, {
      'content-type': contentType,
      'if-none-match': '*',
    });
    if (res.status === 412 || res.status === 409) {
      await res.body?.cancel().catch(() => {});
      return { created: false };
    }
    if (!res.ok) throw new Error(`S3/R2 putImmutable failed (${res.status}): ${await res.text()}`);
    await res.body?.cancel().catch(() => {});
    return { etag: res.headers.get('etag')?.replace(/"/g, ''), created: true };
  }

  async put(
    key: string,
    body: Uint8Array | string,
    opts?: { contentType?: string; ifMatchEtag?: string }
  ): Promise<{ etag?: string }> {
    const bytes = typeof body === 'string' ? enc.encode(body) : body;
    const extra: Record<string, string> = {
      'content-type': opts?.contentType ?? 'application/octet-stream',
    };
    if (opts?.ifMatchEtag) extra['if-match'] = `"${opts.ifMatchEtag.replace(/^W\//i, '').replace(/"/g, '')}"`;
    const res = await this.signedFetch('PUT', this.fullKey(key), {}, bytes, extra);
    if (!res.ok) throw new Error(`S3/R2 put failed (${res.status}): ${await res.text()}`);
    await res.body?.cancel().catch(() => {});
    return { etag: res.headers.get('etag')?.replace(/"/g, '') };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.signedFetch('GET', this.fullKey(key), {}, null);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`S3/R2 get failed (${res.status})`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async head(key: string): Promise<ArchiveObjectMeta | null> {
    const res = await this.signedFetch('HEAD', this.fullKey(key), {}, null);
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3/R2 head failed (${res.status})`);
    return {
      key,
      size: Number(res.headers.get('content-length') ?? 0),
      etag: res.headers.get('etag')?.replace(/"/g, ''),
      contentType: res.headers.get('content-type') ?? undefined,
      uploadedAt: res.headers.get('last-modified') ?? undefined,
    };
  }

  async delete(key: string): Promise<void> {
    const res = await this.signedFetch('DELETE', this.fullKey(key), {}, null);
    await res.body?.cancel().catch(() => {});
    if (res.status !== 404 && !res.ok) {
      throw new Error(`S3/R2 delete failed (${res.status})`);
    }
  }

  async listPrefix(prefix: string, limit = 100): Promise<ArchiveObjectMeta[]> {
    const fullPrefix = this.fullKey(prefix);
    const res = await this.signedFetch(
      'GET',
      '',
      { 'list-type': '2', prefix: fullPrefix, 'max-keys': String(limit) },
      null
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`S3/R2 listPrefix failed (${res.status})`);
    }
    const xml = await res.text();
    const out: ArchiveObjectMeta[] = [];
    const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(xml)) !== null) {
      const chunk = m[1] ?? '';
      const rawKey = decodeXmlEntities(/<Key>([^<]+)<\/Key>/.exec(chunk)?.[1] ?? '');
      const size = Number(/<Size>(\d+)<\/Size>/.exec(chunk)?.[1] ?? '0');
      const etag = decodeXmlEntities(/<ETag>([^<]+)<\/ETag>/.exec(chunk)?.[1] ?? '').replace(/"/g, '');
      const uploadedAt = /<LastModified>([^<]+)<\/LastModified>/.exec(chunk)?.[1];
      if (rawKey) {
        out.push({
          key: rawKey.startsWith(this.cfg.prefix) ? rawKey.slice(this.cfg.prefix.length) : rawKey,
          size,
          etag,
          uploadedAt,
        });
      }
    }
    return out;
  }
}
