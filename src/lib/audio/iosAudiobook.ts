import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { localTtsQualitySteps, type BookMeta, type LocalTtsModelVariant, type TtsSettings } from '../../types/book';
import { narrationVoice, supportsLocalZipVoice } from './edgeVoices';
import { resolveLocalPlaybackVoice } from './localVoices';
import type { TranslationLanguage } from '../ai/bookTranslation';
import { isIosDevice } from '../iosKeyboard';
import { isHandheldDevice } from '../mobilePerf';
import { isTauriApp } from '../native/tauriBridge';

export const usesIosAudiobook = typeof navigator !== 'undefined' && isTauriApp() && isIosDevice();
export const maxAudiobookRate = usesIosAudiobook ? 2 : 3;

type Operation = 'play' | 'pause' | 'stop' | 'skip' | 'rate' | 'sentencePause' | 'timer' | 'publish';

export interface IosAudiobookSnapshot {
  session: number;
  revision: number;
  bookId: string;
  sourceKey?: string;
  translationLanguage?: TranslationLanguage;
  detectedLanguage?: string;
  chapterIndex: number;
  sentenceIndex: number;
  blockIndex?: number;
  sentenceText?: string;
  sentenceInBlock?: number;
  status: 'idle' | 'paused' | 'loading' | 'playing';
  listeningSeconds: number;
  sleepRemainingSeconds: number;
  timerMode: number;
  checkpoint?: boolean;
  feedbackRevision?: number;
  error?: 'chapter' | 'audio' | 'translation';
  notice?: 'finished' | 'sleep' | 'chapter' | 'stopped';
}

let lastSession = 0;

export function nextIosAudiobookSession() {
  lastSession = Math.max(lastSession + 1, Date.now());
  return lastSession;
}

function resolveLocalPromptText(cfg: TtsSettings, voiceId: string): string | undefined {
  if (voiceId.startsWith('custom_')) {
    return cfg.customLocalVoices?.find((v) => v.id === voiceId)?.promptText?.trim() || undefined;
  }
  if (voiceId === 'custom') return cfg.localPromptText?.trim() || undefined;
  return undefined;
}

export function iosAudiobookSourceKey(
  cfg: TtsSettings,
  translationLanguage?: TranslationLanguage | null,
  localVariant?: LocalTtsModelVariant,
  detectedLanguage?: string | null,
): string {
  const effectiveLang = translationLanguage ?? detectedLanguage ?? null;
  // Phones play desktop-generated packs or online voices. They do not run ZipVoice.
  if (!isHandheldDevice() && cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang)) {
    const resolvedVoice = resolveLocalPlaybackVoice(cfg, effectiveLang);
    const prompt = resolveLocalPromptText(cfg, resolvedVoice) ?? '';
    const steps = localTtsQualitySteps(cfg.localQuality, localVariant);
    return `local:${JSON.stringify([localVariant ?? 'compact', resolvedVoice, prompt, steps, translationLanguage ?? null])}`;
  }
  return `edge:${JSON.stringify([narrationVoice(cfg.edgeVoice, effectiveLang), translationLanguage ?? null])}`;
}

export function startIosAudiobook(session: number, book: BookMeta, cfg: TtsSettings,
  position: {
    chapterIndex: number;
    sentenceIndex: number;
    blockIndex?: number;
    sentenceText?: string;
    sentenceInBlock?: number;
  }, timerMode: number, seconds?: number,
  translationLanguage?: TranslationLanguage | null,
  localVariant?: LocalTtsModelVariant,
  detectedLanguage?: string | null) {
  const effectiveLang = translationLanguage ?? detectedLanguage ?? null;
  const isLocal = !isHandheldDevice() && cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang);
  const voice = isLocal ? resolveLocalPlaybackVoice(cfg, effectiveLang) : narrationVoice(cfg.edgeVoice, effectiveLang);
  const customPromptText = isLocal ? resolveLocalPromptText(cfg, voice) : undefined;
  const numSteps = isLocal ? localTtsQualitySteps(cfg.localQuality, localVariant) : undefined;
  return invoke<void>('ios_audiobook_command', {
    request: {
      kind: 'start', session, ...position, timerMode, seconds, rate: cfg.rate,
      sentencePauseMs: cfg.sentencePauseMs ?? 0,
      book: {
        id: book.id, title: book.isPrivate ? 'Plip' : book.title, author: book.isPrivate ? '' : book.author,
        totalChapters: book.totalChapters, privateBook: Boolean(book.isPrivate),
        coverDataUrl: book.isPrivate ? undefined : book.coverDataUrl,
      },
      source: {
        key: iosAudiobookSourceKey(cfg, translationLanguage, localVariant, detectedLanguage),
        engine: isLocal ? 'local_zipvoice' : 'edge',
        voice,
        customPromptText,
        translationLanguage,
        detectedLanguage,
        numSteps,
      },
    },
  });
}

export function controlIosAudiobook(session: number, kind: Operation,
  options?: { rate?: number; sentencePauseMs?: number; seconds?: number; timerMode?: number }) {
  return invoke<void>('ios_audiobook_command', { request: { session, kind, ...options } });
}

export function listenToIosAudiobook(handler: (snapshot: IosAudiobookSnapshot) => void) {
  return listen<IosAudiobookSnapshot>('ios-audiobook-state', ({ payload }) => handler(payload));
}
