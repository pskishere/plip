import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { localTtsQualitySteps, type BookMeta, type LocalTtsModelVariant, type TtsSettings } from '../../types/book';
import { narrationVoice, supportsLocalZipVoice } from './edgeVoices';
import { resolveLocalPlaybackVoice } from './localVoices';
import type { TranslationLanguage } from '../ai/bookTranslation';
import { isIosDevice } from '../iosKeyboard';
import { isHandheldDevice } from '../mobilePerf';
import { isTauriApp } from '../native/tauriBridge';
import { canRequestDesktopLiveTts } from '../media/liveDesktopTts';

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
  if (cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang, undefined, localVariant)) {
    const resolvedVoice = resolveLocalPlaybackVoice(cfg, effectiveLang, undefined, localVariant);
    const prompt = localVariant === 'qwen3' ? '' : (resolveLocalPromptText(cfg, resolvedVoice) ?? '');
    const steps = localVariant === 'qwen3' ? 0 : localTtsQualitySteps(cfg.localQuality, localVariant);
    if (!isHandheldDevice()) {
      return `local:${JSON.stringify([localVariant ?? 'compact', resolvedVoice, prompt, steps, translationLanguage ?? null])}`;
    }
    if (canRequestDesktopLiveTts()) {
      return `live_desktop_tts:${JSON.stringify([localVariant ?? 'fp32', resolvedVoice, prompt, steps, translationLanguage ?? null])}`;
    }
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
  const wantsLocal = cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang, undefined, localVariant);
  const isLocal = !isHandheldDevice() && wantsLocal;
  const isLiveDesktop = isHandheldDevice() && wantsLocal && canRequestDesktopLiveTts();
  const fallbackEdgeVoice = narrationVoice(cfg.edgeVoice, effectiveLang);
  const voice = (isLocal || isLiveDesktop)
    ? resolveLocalPlaybackVoice(cfg, effectiveLang, undefined, localVariant)
    : fallbackEdgeVoice;
  const customPromptText = (isLocal || isLiveDesktop) && localVariant !== 'qwen3'
    ? resolveLocalPromptText(cfg, voice)
    : undefined;
  const numSteps = (isLocal || isLiveDesktop) && localVariant !== 'qwen3'
    ? localTtsQualitySteps(cfg.localQuality, localVariant)
    : undefined;
  const modelVariant = isLiveDesktop ? (localVariant === 'qwen3' ? 'qwen3' : 'fp32') : undefined;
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
        engine: isLocal ? 'local_zipvoice' : isLiveDesktop ? 'live_desktop_tts' : 'edge',
        voice,
        ...(modelVariant ? { modelVariant } : {}),
        ...(isLiveDesktop ? { fallbackEdgeVoice } : {}),
        customPromptText,
        translationLanguage,
        detectedLanguage,
        numSteps,
      },
    },
  });
}

export interface IosLiveTtsRequestEvent {
  reqId: string;
  text: string;
  voice: string;
  modelVariant?: LocalTtsModelVariant | null;
  customPromptText?: string | null;
  numSteps?: number | null;
}

export function listenIosLiveTtsRequests(handler: (request: IosLiveTtsRequestEvent) => void) {
  return listen<IosLiveTtsRequestEvent>('plip:ios-live-tts-request', ({ payload }) => handler(payload));
}

export function ackIosLiveTts(reqId: string) {
  return invoke<void>('ios_live_tts_ack', { reqId });
}

export function replyIosLiveTts(reqId: string, audioBase64: string | null) {
  return invoke<void>('ios_live_tts_reply', { reqId, audioBase64 });
}

export function controlIosAudiobook(session: number, kind: Operation,
  options?: { rate?: number; sentencePauseMs?: number; seconds?: number; timerMode?: number }) {
  return invoke<void>('ios_audiobook_command', { request: { session, kind, ...options } });
}

export function listenToIosAudiobook(handler: (snapshot: IosAudiobookSnapshot) => void) {
  return listen<IosAudiobookSnapshot>('ios-audiobook-state', ({ payload }) => handler(payload));
}
