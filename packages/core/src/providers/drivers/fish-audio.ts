import { FolioError } from '../../types.js';
import {
  assertSafeUpstreamUrl,
  MAX_TTS_AUDIO_BYTES,
  normalizeSafeAudioMime,
  readBoundedResponseBytes,
  safeUpstreamFetch,
  type ProviderDriverMeta,
  type ProviderVoiceEntry,
  type TtsProviderDriver,
  type TtsSynthesizeInput,
  type TtsSynthesizeResult,
} from '../types.js';

export const FISH_AUDIO_MODELS = [
  { id: 's2.1-pro-free', label: 'S2.1 Pro Free（极速免费）', free: true },
  { id: 's3-pro-free', label: 'S3 Pro Free（免费·易排队）', free: true },
  { id: 's3-pro', label: 'S3 Pro（标准）', free: false },
  { id: 's2.1-pro', label: 'S2.1 Pro', free: false },
  { id: 'drama-3', label: 'Drama 3（演绎）', free: false },
] as const;

const ALLOWED_FISH_MODELS = new Set<string>(FISH_AUDIO_MODELS.map((m) => m.id));
const SAFE_FISH_MODEL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const fishAudioDriver: TtsProviderDriver = {
  meta: {
    id: 'fish-audio',
    name: 'Fish Audio',
    version: '1.1.0',
    description: '支持 S3 Pro Free 免费层级、收藏音色 reference_id、在线音色搜索与双 Key 自动容灾。',
    defaultBaseUrl: 'https://api.fish.audio',
    defaultModel: 's2.1-pro-free',
    recommendedModels: [...FISH_AUDIO_MODELS],
    capabilities: {
      tts: true,
      voiceDirectory: true,
      customVoiceId: true,
      multiKeyFailover: true,
      balanceCheck: true,
    },
  } satisfies ProviderDriverMeta,

  async synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult> {
    const keys = input.apiKeys.map((k) => k.trim()).filter(Boolean);
    if (keys.length === 0) {
      throw new FolioError({
        message: 'Fish Audio API Key 尚未配置，请先在服务端注入或填入自定义密钥。',
        type: 'provider_unconfigured',
        httpStatus: 400,
        exitCode: 2,
      });
    }

    const base = assertSafeUpstreamUrl(input.config.ttsBaseUrl || this.meta.defaultBaseUrl).origin;
    const requestedModel = (input.model || input.config.ttsModel || 's2.1-pro-free').trim();
    if (!ALLOWED_FISH_MODELS.has(requestedModel)) {
      throw new FolioError({
        message: `不支持的 Fish Audio 模型名「${requestedModel}」（为避免误拼触发按量计费，仅允许：${Array.from(ALLOWED_FISH_MODELS).join('、')}）。`,
        type: 'validation_error',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    const format = input.format === 'wav' ? 'wav' : 'mp3';
    const speed = Math.min(2.0, Math.max(0.5, Number.isFinite(input.speed) ? Number(input.speed) : input.config.ttsSpeed || 1.0));

    const payload: Record<string, unknown> = {
      text: input.text,
      format,
      latency: 'balanced',
      normalize: true,
      prosody: { speed },
    };
    if (format === 'mp3') {
      payload.mp3_bitrate = 128;
    }
    if (input.voiceId?.trim()) {
      payload.reference_id = input.voiceId.trim();
    }

    // If `s3-pro-free` free queue stalls past 18s, gracefully fall back to `s2.1-pro-free` (also 100% free, ~1.5s)
    const modelAttempts = requestedModel === 's3-pro-free' ? ['s3-pro-free', 's2.1-pro-free'] : [requestedModel];

    let lastStatus = 502;
    let lastDetail = 'Fish Audio 请求失败';

    for (const activeModel of modelAttempts) {
      const timeoutMs = activeModel === 's3-pro-free' ? 18_000 : 25_000;
      for (let i = 0; i < keys.length; i += 1) {
        const apiKey = keys[i]!;
        let res: Response;
        try {
          res = await safeUpstreamFetch(
            `${base}/v1/tts`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                model: activeModel,
              },
              body: JSON.stringify(payload),
            },
            timeoutMs
          );
        } catch (err) {
          lastStatus = err instanceof FolioError ? err.httpStatus : 504;
          lastDetail = err instanceof Error ? err.message : 'Fish Audio 请求超时';
          // Timeout on s3-pro-free -> jump straight to fast s2.1-pro-free instead of burning another 18s on backup key
          if (activeModel === 's3-pro-free' && lastStatus === 504) break;
          continue;
        }

        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !ct.startsWith('application/json') && !ct.startsWith('text/')) {
          const buf = await readBoundedResponseBytes(res, MAX_TTS_AUDIO_BYTES);
          if (buf.byteLength > 0) {
            return {
              audio: buf,
              contentType: normalizeSafeAudioMime(ct, format === 'wav' ? 'audio/wav' : 'audio/mpeg'),
              usedDriver: 'fish-audio',
              usedModel: activeModel,
              keySlot: i + 1,
            };
          }
        }

        lastStatus = res.status;
        try {
          const errText = (await res.text()).slice(0, 240);
          if (errText) lastDetail = errText;
        } catch {
          // ignore body read failure
        }

        // Retry next backup key on auth / quota / rate-limit / upstream 5xx
        if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429 || res.status >= 500) {
          continue;
        }
        break;
      }
    }

    throw new FolioError({
      message: `Fish Audio 语音合成失败 (HTTP ${lastStatus})：${lastDetail}`,
      type: 'provider_error',
      httpStatus: lastStatus >= 400 && lastStatus < 500 ? 502 : 502,
      exitCode: 1,
      recoverable: true,
    });
  },

  async listVoices(ctx): Promise<ProviderVoiceEntry[]> {
    const keys = ctx.apiKeys.map((k) => k.trim()).filter(Boolean);
    if (keys.length === 0) {
      throw new FolioError({
        message: 'Fish Audio API Key 尚未配置。',
        type: 'provider_unconfigured',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    const base = assertSafeUpstreamUrl(ctx.config.ttsBaseUrl || this.meta.defaultBaseUrl).origin;

    for (const apiKey of keys) {
      let url = `${base}/model?page_size=24&page_number=1`;
      if (ctx.id?.trim()) {
        const cleanId = ctx.id.trim();
        if (!SAFE_FISH_MODEL_ID_RE.test(cleanId)) {
          throw new FolioError({
            message: '无效的音色 ID 格式。',
            type: 'validation_error',
            httpStatus: 400,
            exitCode: 2,
          });
        }
        url = `${base}/model/${encodeURIComponent(cleanId)}`;
      } else {
        const qs = new URLSearchParams({ page_size: '24', page_number: '1' });
        if (ctx.query?.trim()) qs.set('title', ctx.query.trim());
        if (ctx.selfOnly) qs.set('self', 'true');
        url = `${base}/model?${qs.toString()}`;
      }

      const res = await safeUpstreamFetch(
        url,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
        },
        15_000
      );
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) continue;
        throw new FolioError({
          message: `Fish Audio 音色查询失败 (HTTP ${res.status})`,
          type: 'provider_error',
          httpStatus: 502,
          exitCode: 1,
        });
      }
      const data = (await res.json()) as {
        _id?: string;
        title?: string;
        description?: string;
        languages?: string[];
        author?: { nickname?: string };
        items?: Array<{
          _id?: string;
          title?: string;
          description?: string;
          languages?: string[];
          author?: { nickname?: string };
        }>;
      };
      const rows = ctx.id?.trim() ? (data._id ? [data] : []) : Array.isArray(data.items) ? data.items : [];
      return rows
        .filter((r) => typeof r._id === 'string' && r._id.length > 0)
        .map((r) => ({
          id: String(r._id),
          name: String(r.title || r._id).slice(0, 60),
          description: r.description ? String(r.description).slice(0, 140) : undefined,
          author: r.author?.nickname ? String(r.author.nickname) : undefined,
          languages: Array.isArray(r.languages) ? r.languages.map(String) : undefined,
        }));
    }

    throw new FolioError({
      message: 'Fish Audio 音色查询失败，所有密钥均不可用。',
      type: 'provider_error',
      httpStatus: 502,
      exitCode: 1,
    });
  },

  async checkBalance(ctx): Promise<{ amount: number; currency: string } | null> {
    const apiKey = ctx.apiKeys.map((k) => k.trim()).find(Boolean);
    if (!apiKey) return null;
    const base = assertSafeUpstreamUrl(ctx.config.ttsBaseUrl || this.meta.defaultBaseUrl).origin;
    const res = await safeUpstreamFetch(
      `${base}/wallet/self/api-credit`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      15_000
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { available_credit?: number | string };
    const amount = typeof data.available_credit === 'string' ? Number(data.available_credit) : data.available_credit;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
    return { amount, currency: 'USD' };
  },
};
