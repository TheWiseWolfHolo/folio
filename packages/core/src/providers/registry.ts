import type { FolioItem } from '../types.js';
import { customHttpDriver } from './drivers/custom-http.js';
import { fishAudioDriver } from './drivers/fish-audio.js';
import { openaiCompatDriver } from './drivers/openai-compat.js';
import type {
  BriefingMode,
  ExtensionsConfig,
  ProviderDriverMeta,
  TtsDriverId,
  TtsProviderDriver,
} from './types.js';

const BROWSER_DRIVER_META: ProviderDriverMeta = {
  id: 'browser',
  name: '浏览器本地语音',
  version: '1.0.0',
  description: '零流量、零额度消耗，完全在当前设备本地朗读，适合离线或额度用尽时的保底方案。',
  defaultBaseUrl: '',
  defaultModel: 'system-speech',
  recommendedModels: [],
  capabilities: {
    tts: true,
    voiceDirectory: false,
    customVoiceId: false,
    multiKeyFailover: false,
    balanceCheck: false,
  },
};

const DRIVER_MAP: Record<Exclude<TtsDriverId, 'browser'>, TtsProviderDriver> = {
  'fish-audio': fishAudioDriver,
  'openai-compat': openaiCompatDriver,
  'custom-http': customHttpDriver,
};

export const DEFAULT_EXTENSIONS_CONFIG: ExtensionsConfig = {
  ttsDriver: 'fish-audio',
  ttsBaseUrl: 'https://api.fish.audio',
  ttsModel: 's3-pro-free',
  ttsSpeed: 1.0,
  ttsFormat: 'mp3',
  activeVoicePresetId: 'fish-yutong',
  voicePresets: [
    {
      id: 'fish-yutong',
      name: 'Yutong（默认女声）',
      driver: 'fish-audio',
      voiceId: '00000000000000000000000000000001',
      model: 's3-pro-free',
      note: '清亮自然，适合今日简报与轻提醒',
    },
    {
      id: 'fish-zixuan',
      name: 'Zixuan（默认男声）',
      driver: 'fish-audio',
      voiceId: '00000000000000000000000000000002',
      model: 's3-pro-free',
      note: '沉稳温和，适合晚间复盘',
    },
  ],
  customHttp: {
    method: 'POST',
    url: 'https://api.fish.audio/v1/tts',
    headersJson: JSON.stringify(
      {
        Authorization: 'Bearer {{apiKey}}',
        'Content-Type': 'application/json',
        model: '{{model}}',
      },
      null,
      2
    ),
    bodyTemplateJson: JSON.stringify(
      {
        text: '{{text}}',
        reference_id: '{{voiceId}}',
        format: '{{format}}',
        latency: 'balanced',
        normalize: true,
        prosody: { speed: '{{speed}}' },
      },
      null,
      2
    ),
    responseContentType: 'audio/mpeg',
  },
  notificationsEnabled: true,
  autoSpeakReminders: false,
  autoSpeakTimerDone: true,
  reminderLeadMin: 10,
  ttsApiKeyEnc: null,
  aiAssist: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKeyEnc: null,
  },
};

export function listTtsDrivers(): ProviderDriverMeta[] {
  return [
    fishAudioDriver.meta,
    openaiCompatDriver.meta,
    customHttpDriver.meta,
    BROWSER_DRIVER_META,
  ];
}

export function getTtsDriver(id: TtsDriverId): TtsProviderDriver | null {
  if (id === 'browser') return null;
  return DRIVER_MAP[id] ?? null;
}

/**
 * Generates a calm, concise spoken Chinese script for ADHD-friendly audio briefings.
 * Private items are NEVER included unless explicitly opted in.
 */
export function buildSpokenBriefingScript(opts: {
  mode: BriefingMode;
  todayItems: FolioItem[];
  eveningItems: FolioItem[];
  unprocessedCount: number;
  customText?: string;
}): { text: string; containsPrivate: boolean } {
  if (opts.mode === 'custom' && opts.customText?.trim()) {
    return { text: opts.customText.trim().slice(0, 1200), containsPrivate: false };
  }

  const safeToday = opts.todayItems.filter((i) => i.visibility !== 'private' && !['done', 'wont_do', 'archived'].includes(i.status));
  const safeEvening = opts.eveningItems.filter((i) => i.visibility !== 'private' && !['done', 'wont_do', 'archived'].includes(i.status));

  if (opts.mode === 'next_step') {
    const first = safeToday[0];
    if (!first) {
      return {
        text: opts.unprocessedCount > 0
          ? `今日清单目前已经清空。收件箱里还有 ${opts.unprocessedCount} 条想法，想做时挑一件出来就行。`
          : '今日清单已经清空，现在不用赶进度，好好歇一会儿吧。',
        containsPrivate: false,
      };
    }
    const stepLine = first.firstStep
      ? `第一步只要先做这一件小事：${first.firstStep}。`
      : '先打开相关页面看两分钟，不用急着一口气做完。';
    const timeLine = first.effortMin ? `大概 ${first.effortMin} 分钟。` : '';
    return {
      text: `现在先盯住这一件事：${first.title}。${stepLine}${timeLine}`,
      containsPrivate: false,
    };
  }

  if (opts.mode === 'evening_review') {
    const lines: string[] = [];
    if (safeEvening.length > 0) {
      lines.push(`今晚安排了 ${safeEvening.length} 件事。`);
      safeEvening.slice(0, 4).forEach((it, idx) => {
        lines.push(`第${idx + 1}件，${it.title}。`);
      });
    } else {
      lines.push('今晚没有硬性安排。');
    }
    if (safeToday.length > 0) {
      lines.push(`白天还留着 ${safeToday.length} 项未完待办，做不完的明天继续也没关系。`);
    }
    if (opts.unprocessedCount > 0) {
      lines.push(`收件箱攒了 ${opts.unprocessedCount} 条零碎记录，睡前可以直接丢给 Agent 帮着理清。`);
    }
    return { text: lines.join(' '), containsPrivate: false };
  }

  // Default: today_briefing
  if (safeToday.length === 0) {
    return {
      text:
        opts.unprocessedCount > 0
          ? `今天还没有排进主线任务。收件箱里有 ${opts.unprocessedCount} 条刚记下的想法，随时可以挑两三件放进今天。`
          : '今天清单很清爽，目前没有积压的待办。有想到什么再随时记一笔就好。',
      containsPrivate: false,
    };
  }

  const top = safeToday.slice(0, 5);
  const parts: string[] = [`今天一共有 ${safeToday.length} 项待办，先听前 ${top.length} 件。`];
  top.forEach((it, idx) => {
    const stepHint = it.firstStep ? `，可以先${it.firstStep}` : '';
    parts.push(`第${idx + 1}件，${it.title}${stepHint}。`);
  });
  if (safeEvening.length > 0) {
    parts.push(`另外今晚留了 ${safeEvening.length} 件事。`);
  }
  if (opts.unprocessedCount > 0) {
    parts.push(`收件箱还有 ${opts.unprocessedCount} 条待整理。`);
  }
  return { text: parts.join(' '), containsPrivate: false };
}
