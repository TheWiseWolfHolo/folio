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

export const openaiCompatDriver: TtsProviderDriver = {
  meta: {
    id: 'openai-compat',
    name: 'OpenAI 兼容接口',
    version: '1.0.0',
    description: '适配标准 /v1/audio/speech 协议，支持 OpenAI、New API、SiliconFlow、自建 Edge-TTS 网关等任意兼容上游。',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini-tts',
    recommendedModels: [
      { id: 'gpt-4o-mini-tts', label: 'gpt-4o-mini-tts' },
      { id: 'tts-1', label: 'tts-1' },
      { id: 'tts-1-hd', label: 'tts-1-hd' },
    ],
    capabilities: {
      tts: true,
      voiceDirectory: false,
      customVoiceId: true,
      multiKeyFailover: false,
      balanceCheck: false,
    },
  } satisfies ProviderDriverMeta,

  async synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult> {
    const apiKey = input.apiKeys.map((k) => k.trim()).find(Boolean);
    if (!apiKey) {
      throw new FolioError({
        message: '请在扩展配置中填入 OpenAI 兼容接口的 API Key。',
        type: 'provider_unconfigured',
        httpStatus: 400,
        exitCode: 2,
      });
    }
    const baseRaw = (input.config.ttsBaseUrl || this.meta.defaultBaseUrl).trim().replace(/\/+$/, '');
    const safeUrl = assertSafeUpstreamUrl(`${baseRaw}/audio/speech`);
    const model = (input.model || input.config.ttsModel || this.meta.defaultModel).trim();
    const format = input.format || input.config.ttsFormat || 'mp3';
    const speed = Math.min(2.0, Math.max(0.5, Number.isFinite(input.speed) ? Number(input.speed) : input.config.ttsSpeed || 1.0));

    const res = await safeUpstreamFetch(
      safeUrl.toString(),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          voice: (input.voiceId || 'alloy').trim(),
          input: input.text,
          response_format: format,
          speed,
        }),
      },
      30_000
    );

    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 240);
      throw new FolioError({
        message: `兼容 TTS 上游返回 HTTP ${res.status}：${detail || '请求失败'}`,
        type: 'provider_error',
        httpStatus: 502,
        exitCode: 1,
        recoverable: true,
      });
    }

    const rawCt = (res.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
    if (rawCt && !SAFE_AUDIO_MIMES.has(rawCt) && rawCt !== 'application/octet-stream') {
      throw new FolioError({
        message: `兼容 TTS 上游返回了非音频类型 (${rawCt})。`,
        type: 'provider_error',
        httpStatus: 502,
        exitCode: 1,
      });
    }

    const buf = await readBoundedResponseBytes(res, MAX_TTS_AUDIO_BYTES);
    const contentType = normalizeSafeAudioMime(
      rawCt,
      format === 'wav' ? 'audio/wav' : format === 'opus' ? 'audio/ogg' : 'audio/mpeg'
    );
    return {
      audio: buf,
      contentType,
      usedDriver: 'openai-compat',
      usedModel: model,
      keySlot: 1,
    };
  },
};
