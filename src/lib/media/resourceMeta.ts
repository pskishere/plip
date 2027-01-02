import { localizeLabel, translate } from '../i18n';
import { isQwen3LocalVoice } from '../audio/localVoices';
import {
  translationLanguages,
  type TranslationEngine,
  type TranslationLanguage,
} from '../ai/translationTypes';
import { chatModelName } from '../ai/modelSettings';
import type { AiSettings } from '../../types/book';

/**
 * Format byte sizes cleanly across bytes, KB, MB, and GB so text translations,
 * subtitles, audiobook packs, and video downloads all show meaningful sizes.
 */
export function formatResourceBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  }
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb.toFixed(2)} GB`;
}

/** Human-readable label for a translation or audiobook language track. */
export function formatResourceLanguage(language?: string | null): string {
  if (!language) return translate('原文');
  if (Object.hasOwn(translationLanguages, language)) {
    return translationLanguages[language as TranslationLanguage];
  }
  return language;
}

export function formatAudiobookEngine(engine?: string, modelVariant?: string, voice?: string): string {
  if (engine === 'local_zipvoice') {
    if (modelVariant === 'qwen3' || isQwen3LocalVoice(voice)) return translate('本地 Qwen3');
    return translate('本地 ZipVoice');
  }
  if (engine === 'edge') return translate('微软 Edge');
  return '';
}

export function formatAudiobookQuality(quality?: string): string {
  switch (quality) {
    case 'fast':
      return translate('快速');
    case 'balanced':
      return translate('均衡');
    case 'high':
      return translate('高清');
    default:
      return '';
  }
}

export function formatAudiobookVariant(variant?: string): string {
  if (variant === 'fp32' || variant === 'full') return 'FP32';
  if (variant === 'compact') return translate('轻量版');
  return '';
}

export function resolveTranslationModelLabel(
  engine: TranslationEngine | string | undefined,
  aiSettings?: AiSettings,
): string | undefined {
  if (engine === 'llm') {
    const name = aiSettings ? chatModelName(aiSettings).trim() : '';
    return name || undefined;
  }
  if (engine === 'hy_mt') return 'HY-MT';
  if (engine === 'local') return 'OPUS-MT';
  return undefined;
}

export function formatTranslationEngine(
  engine?: string,
  model?: string,
): string {
  if (engine === 'hy_mt') {
    return model && model !== 'HY-MT'
      ? `${translate('离线高精度')} · ${model}`
      : translate('本地 HY-MT');
  }
  if (engine === 'local') return translate('本地轻量翻译');
  if (engine === 'llm') {
    return model ? `${translate('在线 AI')} · ${model}` : translate('在线 AI');
  }
  return model || '';
}

const LOCAL_VOICE_PREFIX_RE = /^(?:本机|本機|local|ローカル)\s*[·・]\s*/i;

/** Strip redundant "本机 · " / "Local · " prefix and localize known voice names. */
export function formatAudiobookVoiceLabel(voiceLabel?: string, voice?: string): string {
  const raw = (voiceLabel?.trim() || voice?.trim() || '').replace(LOCAL_VOICE_PREFIX_RE, '').trim();
  return raw ? localizeLabel(raw) : '';
}

export function describeAudiobookParams(params: {
  language?: string | null;
  engine?: string;
  voiceLabel?: string;
  voice?: string;
  quality?: string;
  modelVariant?: string;
}): string[] {
  const tags: string[] = [];
  const voice = formatAudiobookVoiceLabel(params.voiceLabel, params.voice);
  if (voice) tags.push(voice);
  tags.push(formatResourceLanguage(params.language));
  if (params.engine === 'local_zipvoice') {
    const isQwen = params.modelVariant === 'qwen3' || isQwen3LocalVoice(params.voice);
    if (isQwen) {
      tags.push(translate('本地 Qwen3'));
    } else {
      const qualityLabel = formatAudiobookQuality(params.quality);
      const engineLabel = formatAudiobookEngine(params.engine, params.modelVariant, params.voice);
      if (qualityLabel) tags.push(qualityLabel);
      else if (engineLabel) tags.push(engineLabel);
    }
  } else {
    const engineLabel = formatAudiobookEngine(params.engine);
    if (engineLabel) tags.push(engineLabel);
  }
  return tags;
}

export function describeTranslationParams(params: {
  language?: string | null;
  engine?: string;
  model?: string;
  glossaryCount?: number;
}): string[] {
  const tags: string[] = [];
  if (params.language) {
    tags.push(formatResourceLanguage(params.language));
  }
  const engineLabel = formatTranslationEngine(params.engine, params.model);
  if (engineLabel) tags.push(engineLabel);
  if (params.glossaryCount && params.glossaryCount > 0) {
    tags.push(translate('术语表 {count} 条', { count: params.glossaryCount }));
  }
  return tags;
}
