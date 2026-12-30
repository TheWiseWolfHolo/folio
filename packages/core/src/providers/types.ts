import { z } from 'zod';
import { FolioError } from '../types.js';

export const TTS_DRIVERS = ['fish-audio', 'openai-compat', 'custom-http', 'browser'] as const;
export type TtsDriverId = (typeof TTS_DRIVERS)[number];

export const TTS_FORMATS = ['mp3', 'wav', 'opus'] as const;
export type TtsFormat = (typeof TTS_FORMATS)[number];

export const BRIEFING_MODES = ['today_briefing', 'next_step', 'evening_review', 'custom'] as const;
export type BriefingMode = (typeof BRIEFING_MODES)[number];

export interface TtsVoicePreset {
  id: string;
  name: string;
  driver: Exclude<TtsDriverId, 'browser'>;
  voiceId: string;
  model?: string;
  speed?: number;
  note?: string;
}

export interface CustomHttpTtsConfig {
  method: 'POST' | 'GET';
  url: string;
  headersJson: string;
  bodyTemplateJson: string;
  responseContentType: string;
}

export interface AiAssistConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeyEnc: string | null;
}

export interface ExtensionsConfig {
  ttsDriver: TtsDriverId;
  ttsBaseUrl: string;
  ttsModel: string;
  ttsSpeed: number;
  ttsFormat: TtsFormat;
  activeVoicePresetId: string;
  voicePresets: TtsVoicePreset[];
  customHttp: CustomHttpTtsConfig;
  notificationsEnabled: boolean;
  autoSpeakReminders: boolean;
  autoSpeakTimerDone: boolean;
  reminderLeadMin: number;
  ttsApiKeyEnc: string | null;
  aiAssist: AiAssistConfig;
}

export interface SanitizedExtensionsConfig extends Omit<ExtensionsConfig, 'ttsApiKeyEnc' | 'aiAssist'> {
  hasCustomTtsKey: boolean;
  aiAssist: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    hasCustomAiKey: boolean;
  };
}

export interface ProviderDriverMeta {
  id: TtsDriverId;
  name: string;
  version: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  recommendedModels: Array<{ id: string; label: string; free?: boolean }>;
  capabilities: {
    tts: boolean;
    voiceDirectory: boolean;
    customVoiceId: boolean;
    multiKeyFailover: boolean;
    balanceCheck: boolean;
  };
}

export interface ProviderVoiceEntry {
  id: string;
  name: string;
  description?: string;
  author?: string;
  languages?: string[];
}

export interface TtsSynthesizeInput {
  config: ExtensionsConfig;
  apiKeys: string[];
  text: string;
  voiceId?: string;
  model?: string;
  speed?: number;
  format?: TtsFormat;
}

export interface TtsSynthesizeResult {
  audio: Uint8Array;
  contentType: string;
  usedDriver: TtsDriverId;
  usedModel: string;
  keySlot?: number;
}

export interface TtsProviderDriver {
  readonly meta: ProviderDriverMeta;
  synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult>;
  listVoices?(ctx: {
    config: ExtensionsConfig;
    apiKeys: string[];
    query?: string;
    id?: string;
    selfOnly?: boolean;
  }): Promise<ProviderVoiceEntry[]>;
  checkBalance?(ctx: {
    config: ExtensionsConfig;
    apiKeys: string[];
  }): Promise<{ amount: number; currency: string } | null>;
}

export const TtsVoicePresetSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  driver: z.enum(['fish-audio', 'openai-compat', 'custom-http']),
  voiceId: z.string().trim().min(1).max(160),
  model: z.string().trim().max(80).optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
  note: z.string().trim().max(160).optional(),
});

export const UpdateExtensionsInputSchema = z.object({
  ttsDriver: z.enum(TTS_DRIVERS).optional(),
  ttsBaseUrl: z.string().trim().max(240).optional(),
  ttsModel: z.string().trim().min(1).max(80).optional(),
  ttsSpeed: z.number().min(0.5).max(2.0).optional(),
  ttsFormat: z.enum(TTS_FORMATS).optional(),
  activeVoicePresetId: z.string().trim().max(64).optional(),
  voicePresets: z.array(TtsVoicePresetSchema).max(40).optional(),
  customHttp: z
    .object({
      method: z.enum(['POST', 'GET']).optional(),
      url: z.string().trim().max(500).optional(),
      headersJson: z.string().max(4000).optional(),
      bodyTemplateJson: z.string().max(8000).optional(),
      responseContentType: z.string().trim().max(80).optional(),
    })
    .optional(),
  notificationsEnabled: z.boolean().optional(),
  autoSpeakReminders: z.boolean().optional(),
  autoSpeakTimerDone: z.boolean().optional(),
  reminderLeadMin: z.number().int().min(0).max(120).optional(),
  ttsApiKey: z.string().max(512).nullable().optional(),
  aiAssist: z
    .object({
      enabled: z.boolean().optional(),
      baseUrl: z.string().trim().max(240).optional(),
      model: z.string().trim().max(80).optional(),
      apiKey: z.string().max(512).nullable().optional(),
    })
    .optional(),
});

export const MAX_TTS_AUDIO_BYTES = 15 * 1024 * 1024; // 15 MiB audio response cap

export const SAFE_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/aac',
  'audio/mp4',
  'audio/flac',
]);

export function normalizeSafeAudioMime(raw: string | null | undefined, fallback = 'audio/mpeg'): string {
  const base = (raw || '').split(';')[0]!.trim().toLowerCase();
  if (SAFE_AUDIO_MIMES.has(base)) return base;
  return fallback;
}

function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv4Literal(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateIpv6(rawBracketless: string): boolean {
  const lower = rawBracketless.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  // IPv4-mapped IPv6 dotted: ::ffff:127.0.0.1
  const dottedMapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dottedMapped) {
    const v4 = parseIpv4Literal(dottedMapped[1]!);
    return !v4 || isPrivateIpv4(v4[0], v4[1]);
  }
  // IPv4-mapped IPv6 hex (WHATWG normalized): ::ffff:7f00:1 or ::ffff:a9fe:a9fe
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1]!, 16);
    const a = (hi >> 8) & 0xff;
    const b = hi & 0xff;
    return isPrivateIpv4(a, b);
  }
  const firstGroup = lower.split(':')[0] || '';
  if (/^[0-9a-f]{1,4}$/.test(firstGroup)) {
    const val = Number.parseInt(firstGroup, 16);
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((val & 0xfe00) === 0xfc00) return true;
    if ((val & 0xffc0) === 0xfe80) return true;
    if ((val & 0xffc0) === 0xfec0) return true;
    if ((val & 0xff00) === 0xff00) return true;
  }
  // Block unspecified / loopback hex variants like 0:0:0:0:0:0:0:1
  if (/^(0+:){1,7}0*1?$/.test(lower)) return true;
  return false;
}

export function assertSafeUpstreamUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid upstream URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Upstream extension endpoints must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Upstream URLs must not embed credentials.');
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalizedHost) {
    throw new Error('Upstream URL host is missing.');
  }

  // IPv6 literal (WHATWG keeps brackets "[...]")
  if (normalizedHost.startsWith('[') && normalizedHost.endsWith(']')) {
    const inner = normalizedHost.slice(1, -1);
    if (isPrivateIpv6(inner)) {
      throw new Error('Private/loopback IPv6 upstream endpoints are blocked for security.');
    }
    return parsed;
  }

  if (
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    normalizedHost === 'metadata.google.internal'
  ) {
    throw new Error('Local/internal upstream endpoints are blocked for security.');
  }

  // Block integer/hex/octal single-label IP forms
  if (/^(0x[0-9a-f]+|\d+)$/.test(normalizedHost)) {
    throw new Error('Numeric IP hostnames are blocked for security.');
  }

  const ipv4 = parseIpv4Literal(normalizedHost);
  if (ipv4) {
    if (isPrivateIpv4(ipv4[0], ipv4[1])) {
      throw new Error('Private/loopback IPv4 upstream endpoints are blocked for security.');
    }
  }
  return parsed;
}

export async function safeUpstreamFetch(
  url: string,
  init: RequestInit,
  timeoutMs = 25_000
): Promise<Response> {
  assertSafeUpstreamUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Use `redirect: 'manual'` (Cloudflare Workers workerd rejects `redirect: 'error'` with TypeError!)
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new FolioError({
        message: `上游服务返回了跳转响应 (HTTP ${res.status})，已出于安全拦截。`,
        type: 'provider_error',
        httpStatus: 502,
        exitCode: 1,
        recoverable: true,
      });
    }
    return res;
  } catch (err) {
    if (err instanceof FolioError) throw err;
    const isAbort = err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message));
    throw new FolioError({
      message: isAbort
        ? '上游语音服务响应超时（免费队列较忙时可能需要稍等，请重试）。'
        : `无法连接上游语音服务：${err instanceof Error ? err.message : '网络错误'}`,
      type: 'provider_error',
      httpStatus: isAbort ? 504 : 502,
      exitCode: 1,
      recoverable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function readBoundedResponseBytes(res: Response, maxBytes = MAX_TTS_AUDIO_BYTES): Promise<Uint8Array> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Upstream response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Upstream response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}
