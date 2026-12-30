import { z } from 'zod';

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
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    throw new Error('Private/loopback upstream endpoints are blocked for security.');
  }
  return parsed;
}
