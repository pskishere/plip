import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { BookMeta, TtsSettings } from '../../types/book';
import { narrationVoice } from './edgeVoices';
import type { TranslationLanguage } from '../ai/bookTranslation';
import { isIosDevice } from '../iosKeyboard';
import { isTauriApp } from '../native/tauriBridge';

export const usesIosAudiobook = typeof navigator !== 'undefined' && isTauriApp() && isIosDevice();
export const maxAudiobookRate = usesIosAudiobook ? 2 : 3;

type Operation = 'play' | 'pause' | 'stop' | 'skip' | 'rate' | 'timer' | 'publish';

export interface IosAudiobookSnapshot {
  session: number;
  revision: number;
  bookId: string;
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

export function iosAudiobookSourceKey(cfg: TtsSettings, translationLanguage?: TranslationLanguage | null): string {
  if (cfg.engine === 'local_zipvoice') {
    const prompt = resolveLocalPromptText(cfg, cfg.localVoice) ?? '';
    return `local:${JSON.stringify([cfg.localVoice, prompt, translationLanguage ?? null])}`;
  }
  return `edge:${JSON.stringify([narrationVoice(cfg.edgeVoice, translationLanguage), translationLanguage ?? null])}`;
}

export function startIosAudiobook(session: number, book: BookMeta, cfg: TtsSettings,
  position: {
    chapterIndex: number;
    sentenceIndex: number;
    blockIndex?: number;
    sentenceText?: string;
    sentenceInBlock?: number;
  }, timerMode: number, seconds?: number,
  translationLanguage?: TranslationLanguage | null) {
  const isLocal = cfg.engine === 'local_zipvoice';
  const voice = isLocal ? cfg.localVoice : narrationVoice(cfg.edgeVoice, translationLanguage);
  const customPromptText = isLocal ? resolveLocalPromptText(cfg, cfg.localVoice) : undefined;
  return invoke<void>('ios_audiobook_command', {
    request: {
      kind: 'start', session, ...position, timerMode, seconds, rate: cfg.rate,
      book: {
        id: book.id, title: book.isPrivate ? 'Plip' : book.title, author: book.isPrivate ? '' : book.author,
        totalChapters: book.totalChapters, privateBook: Boolean(book.isPrivate),
        coverDataUrl: book.isPrivate ? undefined : book.coverDataUrl,
      },
      source: {
        engine: isLocal ? 'local_zipvoice' : 'edge',
        voice,
        customPromptText,
        translationLanguage,
      },
    },
  });
}

export function controlIosAudiobook(session: number, kind: Operation,
  options?: { rate?: number; seconds?: number; timerMode?: number }) {
  return invoke<void>('ios_audiobook_command', { request: { session, kind, ...options } });
}

export function listenToIosAudiobook(handler: (snapshot: IosAudiobookSnapshot) => void) {
  return listen<IosAudiobookSnapshot>('ios-audiobook-state', ({ payload }) => handler(payload));
}
