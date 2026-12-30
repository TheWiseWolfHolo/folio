import { FolioError } from '../../types.js';
import {
  assertSafeUpstreamUrl,
  MAX_TTS_AUDIO_BYTES,
  normalizeSafeAudioMime,
  readBoundedResponseBytes,
  safeUpstreamFetch,
  SAFE_AUDIO_MIMES,
  type ProviderDriverMeta,
  type TtsProviderDriver,
  type TtsSynthesizeInput,
  type TtsSynthesizeResult,
} from '../types.js';

const FORBIDDEN_HEADER_NAMES = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie']);
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function applyStringTemplate(template: string, vars: Record<string, string>, encodeUrl = false): string {
  return template.replace(/\{\{(text|voiceId|model|speed|format|apiKey)\}\}/g, (_, k: string) => {
    const val = vars[k] ?? '';
    return encodeUrl ? encodeURIComponent(val) : val;
  });
}

function applyJsonTemplate(node: unknown, vars: Record<string, string | number>): unknown {
  if (typeof node === 'string') {
    if (node === '{{speed}}') return vars.speed;
    return applyStringTemplate(node, {
      text: String(vars.text ?? ''),
      voiceId: String(vars.voiceId ?? ''),
      model: String(vars.model ?? ''),
      speed: String(vars.speed ?? '1'),
      format: String(vars.format ?? 'mp3'),
      apiKey: String(vars.apiKey ?? ''),
    });
  }
  if (Array.isArray(node)) return node.map((item) => applyJsonTemplate(item, vars));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_JSON_KEYS.has(k)) continue;
      out[k] = applyJsonTemplate(v, vars);
    }
    return out;
  }
  return node;
}

/**
 * Zero-redeploy declarative HTTP adapter.
 * When any upstream provider changes URLs, headers, or JSON body fields, update the template in UI settings
 * without touching server code or waiting for a release.
 */
export const customHttpDriver: TtsProviderDriver = {
  meta: {
    id: 'custom-http',
    name: '自定义 HTTP 协议模板',
    version: '1.0.0',
    description: '上游更改接口、请求头或 JSON 字段时，直接在设置页改模板即可生效，无需重新部署代码。',
    defaultBaseUrl: 'https://api.fish.audio/v1/tts',
    defaultModel: 's3-pro-free',
    recommendedModels: [],
    capabilities: {
      tts: true,
      voiceDirectory: false,
      customVoiceId: true,
      multiKeyFailover: false,
      balanceCheck: false,
    },
  } satisfies ProviderDriverMeta,

  async synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult> {
    const cfg = input.config.customHttp;
    const rawUrl = (cfg.url || input.config.ttsBaseUrl || '').trim();
    if (!rawUrl) {
      throw new FolioError({
        message: '自定义 HTTP 扩展尚未填写目标 URL。',
        type: 'provider_unconfigured',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    const apiKey = input.apiKeys.map((k) => k.trim()).find(Boolean) ?? '';
    const model = (input.model || input.config.ttsModel || '').trim();
    const speed = Math.min(2.0, Math.max(0.5, Number.isFinite(input.speed) ? Number(input.speed) : input.config.ttsSpeed || 1.0));
    const format = input.format || input.config.ttsFormat || 'mp3';
    const voiceId = (input.voiceId || '').trim();

    const vars = {
      text: input.text,
      voiceId,
      model,
      speed,
      format,
      apiKey,
    };
    const strVars = {
      text: input.text,
      voiceId,
      model,
      speed: String(speed),
      format,
      apiKey,
    };

    // Forbid template expressions in scheme/authority (prevents host-substitution SSRF)
    const authorityEnd = rawUrl.indexOf('/', rawUrl.indexOf('://') + 3);
    const authorityPart = authorityEnd === -1 ? rawUrl : rawUrl.slice(0, authorityEnd);
    if (/\{\{/.test(authorityPart)) {
      throw new FolioError({
        message: '自定义 HTTP 模板不允许在协议或域名部分使用占位符。',
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    const resolvedUrl = assertSafeUpstreamUrl(applyStringTemplate(rawUrl, strVars, true));

    const headers: Record<string, string> = {};
    if (cfg.headersJson?.trim()) {
      let parsedHeaders: unknown;
      try {
        parsedHeaders = JSON.parse(cfg.headersJson);
      } catch {
        throw new FolioError({
          message: '自定义请求头 JSON 格式无效。',
          type: 'validation_error',
          httpStatus: 400,
          exitCode: 2,
        });
      }
      if (parsedHeaders && typeof parsedHeaders === 'object' && !Array.isArray(parsedHeaders)) {
        for (const [k, v] of Object.entries(parsedHeaders)) {
          const cleanKey = k.trim();
          if (!cleanKey || FORBIDDEN_HEADER_NAMES.has(cleanKey.toLowerCase()) || /[\r\n]/.test(cleanKey)) continue;
          if (typeof v === 'string') {
            headers[cleanKey] = applyStringTemplate(v, strVars).replace(/[\r\n]+/g, ' ');
          }
        }
      }
    }

    let body: string | undefined;
    if (cfg.method !== 'GET') {
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
      if (cfg.bodyTemplateJson?.trim()) {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(cfg.bodyTemplateJson);
        } catch {
          throw new FolioError({
            message: '自定义请求体 JSON 模板格式无效。',
            type: 'validation_error',
            httpStatus: 400,
            exitCode: 2,
          });
        }
        body = JSON.stringify(applyJsonTemplate(parsedBody, vars));
      } else {
        body = JSON.stringify({ text: input.text, voice: voiceId, model, speed, format });
      }
    }

    const res = await safeUpstreamFetch(
      resolvedUrl.toString(),
      {
        method: cfg.method || 'POST',
        headers,
        body,
      },
      30_000
    );
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 240);
      throw new FolioError({
        message: `自定义 HTTP TTS 返回 HTTP ${res.status}：${detail || '请求失败'}`,
        type: 'provider_error',
        httpStatus: 502,
        exitCode: 1,
        recoverable: true,
      });
    }

    const rawCt = (res.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
    if (rawCt && !SAFE_AUDIO_MIMES.has(rawCt) && rawCt !== 'application/octet-stream') {
      throw new FolioError({
        message: `自定义 HTTP 上游返回了非音频类型 (${rawCt})。`,
        type: 'provider_error',
        httpStatus: 502,
        exitCode: 1,
      });
    }

    const buf = await readBoundedResponseBytes(res, MAX_TTS_AUDIO_BYTES);
    const contentType = normalizeSafeAudioMime(rawCt || cfg.responseContentType, 'audio/mpeg');
    return {
      audio: buf,
      contentType,
      usedDriver: 'custom-http',
      usedModel: model || 'custom',
      keySlot: 1,
    };
  },
};
