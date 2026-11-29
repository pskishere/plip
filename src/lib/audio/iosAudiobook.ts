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
  status: 'idle' | 'paused' | 'loading' | 'playing';
  listeningSeconds: number;
  sleepRemainingSeconds: number;
  timerMode: number;
  error?: 'chapter' | 'audio' | 'translation';
  notice?: 'finished' | 'sleep' | 'chapter' | 'stopped';
}

let lastSession = 0;

export function nextIosAudiobookSession() {
  lastSession = Math.max(lastSession + 1, Date.now());
  return lastSession;
}

export function startIosAudiobook(session: number, book: BookMeta, cfg: TtsSettings,
  position: { chapterIndex: number; sentenceIndex: number }, timerMode: number, seconds?: number,
  translationLanguage?: TranslationLanguage | null) {
  return invoke<void>('ios_audiobook_command', {
    request: {
      kind: 'start', session, ...position, timerMode, seconds, rate: cfg.rate,
      book: {
        id: book.id, title: book.isPrivate ? 'Plip' : book.title, author: book.isPrivate ? '' : book.author,
        totalChapters: book.totalChapters, pdf: book.format === 'pdf', privateBook: Boolean(book.isPrivate),
        coverDataUrl: book.isPrivate ? undefined : book.coverDataUrl,
      },
      source: { voice: narrationVoice(cfg.edgeVoice, translationLanguage), translationLanguage },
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
