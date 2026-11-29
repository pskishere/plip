import { localizeNativeError } from '../lib/native/localizedErrors';
import { translate } from '../lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AmbientSoundType,
  BookMeta,
  ChapterData,
  EdgeTtsStatus,
  TtsSettings,
} from '../types/book';
import { getBookChapter, getChapterTranslation } from '../lib/storage/db';
import { chapterSignature, chapterSource, type TranslationLanguage } from '../lib/ai/bookTranslation';
import {
  getEdgeTtsStatus,
  synthesizeEdgeAudio,
} from '../lib/native/tauriBridge';
import { ambientEngine } from '../lib/audio/ambientNoise';
import { narrationVoice } from '../lib/audio/edgeVoices';
import { PlaybackClock } from '../lib/audio/playbackClock';
import {
  controlIosAudiobook, listenToIosAudiobook, maxAudiobookRate, nextIosAudiobookSession,
  startIosAudiobook, usesIosAudiobook,
} from '../lib/audio/iosAudiobook';

export type AudioCommandResult = { status: 'playing' | 'paused' } | { error: string };
export type AudioPlaybackStatus = 'idle' | 'playing' | 'paused' | 'loading';
export type SleepTimerOption = 0 | -1 | 10 | 20 | 30 | 45 | 60;

export interface SyncedSentence {
  index: number;
  blockIndex: number;
  text: string;
  isHeading: boolean;
}

interface NarrationChapter {
  bookId: string;
  chapter: ChapterData;
  sentences: SyncedSentence[];
  language: TranslationLanguage | null;
}

interface NarrationTarget {
  chapterIndex: number;
  sentenceIndex: number | 'last';
  blockIndex?: number;
}

const EMPTY_SENTENCES: SyncedSentence[] = [];

export function buildChapterSentences(chapter: ChapterData | undefined, paragraphs?: Record<number, string>): SyncedSentence[] {
  if (!chapter) return [];
  const out: SyncedSentence[] = [];
  chapter.blocks.forEach((block, blockIndex) => {
    if (!('text' in block)) return;
    const clean = (paragraphs ? paragraphs[blockIndex] ?? '' : block.text).trim();
    if (!clean) return;
    if (block.type === 'heading') {
      out.push({ index: out.length, blockIndex, text: clean, isHeading: true });
      return;
    }
    const rawPieces = clean.match(/[^。！？!?；;\n]+[。！？!?；;”"’'）】》]*/g) ?? [clean];
    const merged: string[] = [];
    for (const piece of rawPieces) {
      const t = piece.trim();
      if (!t) continue;
      if (merged.length > 0 && merged[merged.length - 1].length < 22 && t.length < 34) {
        merged[merged.length - 1] += t;
      } else {
        merged.push(t);
      }
    }
    for (const sentence of merged) {
      out.push({ index: out.length, blockIndex, text: sentence, isHeading: false });
    }
  });
  return out;
}

class MissingNarrationTranslation extends Error {}

async function loadNarration(book: BookMeta, index: number, language: TranslationLanguage | null): Promise<NarrationChapter> {
  const chapter = await getBookChapter(book.id, index);
  if (!chapter) throw new Error('Missing audiobook chapter');
  const scansOnly = book.format === 'pdf' && chapter.blocks[0]?.type === 'heading' &&
    chapter.blocks[0].text === chapter.title && chapter.blocks.length > 1 &&
    chapter.blocks.slice(1).every(block => block.type === 'image');
  const cached = language && await getChapterTranslation(book.id, index, language);
  if (language && (!cached || cached.signature !== chapterSignature(chapterSource(chapter)))) {
    throw new MissingNarrationTranslation();
  }
  const paragraphs = cached ? cached.paragraphs : undefined;
  const sentences = scansOnly ? [] : buildChapterSentences(chapter, paragraphs);
  if (language && !sentences.length) throw new MissingNarrationTranslation();
  return { bookId: book.id, chapter, sentences, language };
}

function estimateSentenceDurationSec(text: string, rate: number): number {
  const safeRate = Math.max(0.5, Math.min(3.0, rate || 1.0));
  const chars = Math.max(4, text.replace(/\s+/g, '').length);
  return Math.max(1.2, chars / (4.4 * safeRate));
}

interface UseAudiobookOptions {
  ttsSettings: TtsSettings;
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onUpdateBookProgress: (
    book: BookMeta,
    chapterIndex: number,
    blockIndex: number
  ) => void;
  onListeningActivity: (bookId: string, seconds: number) => void;
  onToast: (msg: string) => void;
}

export function useAudiobook({
  ttsSettings,
  onUpdateTtsSettings,
  onUpdateBookProgress,
  onListeningActivity,
  onToast,
}: UseAudiobookOptions) {
  const [book, setBook] = useState<BookMeta | null>(null);
  const [loaded, setLoaded] = useState<NarrationChapter | null>(null);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [sentenceIndex, setSentenceIndex] = useState(0);
  const [status, setStatusState] = useState<AudioPlaybackStatus>('idle');
  const [translationLanguage, setTranslationLanguage] = useState<TranslationLanguage | null>(null);
  const [edgeStatus, setEdgeStatus] = useState<EdgeTtsStatus>({
    ready: false,
    message: "正在检测微软神经语音引擎...",
  });
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerOption>(0);
  const [sleepRemainingSec, setSleepRemainingSec] = useState(0);
  const [clock] = useState(() => new PlaybackClock());

  const settingsRef = useRef(ttsSettings);
  settingsRef.current = ttsSettings;
  const listeningActivityRef = useRef(onListeningActivity);
  listeningActivityRef.current = onListeningActivity;
  const bookRef = useRef<BookMeta | null>(null);
  const loadedRef = useRef<NarrationChapter | null>(null);
  const translationLanguageRef = useRef<TranslationLanguage | null>(null);
  const languageRequest = useRef(0);
  const targetRef = useRef<NarrationTarget>({ chapterIndex: 0, sentenceIndex: 0 });
  const sleepTimerRef = useRef<SleepTimerOption>(0);
  const runTokenRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const prefetchCacheRef = useRef<Map<string, Promise<string>>>(new Map());
  const nativeSession = useRef<number | null>(null);
  const nativeVoice = useRef<string | undefined>(undefined);
  const nativeSnapshots = useRef(new Map<number, { revision: number; listeningSeconds: number; blockIndex?: number }>());
  const nativeRemaining = useRef<number | undefined>(undefined);
  const nativeCallbacks = useRef({ onToast, onUpdateBookProgress });
  nativeCallbacks.current = { onToast, onUpdateBookProgress };
  const statusRef = useRef<AudioPlaybackStatus>('idle');
  const setStatus = useCallback((next: AudioPlaybackStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const currentChapter = loaded?.chapter;
  const sentences = loaded?.sentences ?? EMPTY_SENTENCES;
  const rate = Math.min(ttsSettings.rate, maxAudiobookRate);

  const sendNative = useCallback((kind: Parameters<typeof controlIosAudiobook>[1],
    options?: Parameters<typeof controlIosAudiobook>[2]) => {
    const session = nativeSession.current;
    if (session === null) return false;
    void controlIosAudiobook(session, kind, options).catch(error => console.error('Could not control iOS audiobook', error));
    return true;
  }, []);

  const closeNative = useCallback(() => {
    sendNative('stop');
    nativeSession.current = null;
  }, [sendNative]);

  useEffect(() => {
    if (!usesIosAudiobook) return;
    let disposed = false;
    const subscription = listenToIosAudiobook(snapshot => {
      if (disposed) return;
      const previous = nativeSnapshots.current.get(snapshot.session);
      if (!previous || snapshot.revision <= previous.revision) return;
      nativeSnapshots.current.set(snapshot.session, snapshot);
      const delta = snapshot.listeningSeconds - previous.listeningSeconds;
      if (delta > 0) listeningActivityRef.current(snapshot.bookId, delta);
      const currentBook = bookRef.current;
      if (snapshot.session !== nativeSession.current || !currentBook || currentBook.id !== snapshot.bookId) return;
      const { onToast, onUpdateBookProgress } = nativeCallbacks.current;
      setStatus(snapshot.status);
      nativeRemaining.current = snapshot.sleepRemainingSeconds;
      sleepTimerRef.current = snapshot.timerMode as SleepTimerOption;
      setSleepTimerState(sleepTimerRef.current);
      setSleepRemainingSec(snapshot.sleepRemainingSeconds);
      if (snapshot.notice === 'stopped') {
        nativeSession.current = null;
        bookRef.current = null;
        loadedRef.current = null;
        translationLanguageRef.current = null;
        setTranslationLanguage(null);
        targetRef.current = { chapterIndex: 0, sentenceIndex: 0 };
        setBook(null);
        setLoaded(null);
        setChapterIndex(0);
        setSentenceIndex(0);
        ambientEngine.stop();
        return;
      }
      if (snapshot.status === 'paused' || snapshot.status === 'idle') ambientEngine.stop();
      if (snapshot.error) {
        onToast(snapshot.error === 'translation' ? translate("本章译文尚未准备好")
          : snapshot.error === 'chapter' ? translate("无法加载书籍正文。")
            : translate("微软神经语音播放失败，已暂停"));
      }
      if (snapshot.notice === 'finished') onToast(translate("全书已听完"));
      if (snapshot.notice === 'sleep') onToast(translate("睡前定时已到，已柔声停止听书"));
      if (snapshot.notice === 'chapter') onToast(translate("本章听书已播完，已按定时自动停止"));
      if (snapshot.blockIndex === undefined) {
        if (snapshot.error === 'translation') {
          targetRef.current = { chapterIndex: snapshot.chapterIndex, sentenceIndex: 0 };
          setChapterIndex(snapshot.chapterIndex);
          setSentenceIndex(0);
          loadedRef.current = null;
          setLoaded(null);
        }
        return;
      }
      const { chapterIndex, sentenceIndex, blockIndex } = snapshot;
      const previousTarget = targetRef.current;
      setChapterIndex(chapterIndex);
      setSentenceIndex(sentenceIndex);
      targetRef.current = { chapterIndex, sentenceIndex };
      if (previousTarget.chapterIndex !== chapterIndex || previousTarget.sentenceIndex !== sentenceIndex) {
        onUpdateBookProgress(currentBook, chapterIndex, blockIndex);
      }
      if (loadedRef.current?.chapter.index === chapterIndex) return;
      if (previousTarget.chapterIndex === chapterIndex && previous?.blockIndex !== undefined) return;
      void loadNarration(currentBook, chapterIndex, translationLanguageRef.current).then(next => {
        if (nativeSession.current !== snapshot.session || targetRef.current.chapterIndex !== chapterIndex) return;
        loadedRef.current = next;
        setLoaded(next);
      }).catch(error => console.error('Could not sync the current narrated chapter', error));
    });
    void subscription.catch(error => console.error('Could not observe iOS audiobook playback', error));
    const sync = () => {
      if (document.visibilityState === 'visible') sendNative('publish');
    };
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    return () => {
      disposed = true;
      void subscription.then(unlisten => unlisten()).catch(() => {});
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
    };
  }, [sendNative, setStatus]);

  // Estimate the remaining narration time for this chapter.
  const { sentenceStartsSec, totalChapterSec } = useMemo(() => {
    const starts: number[] = [];
    let acc = 0;
    for (const s of sentences) {
      starts.push(acc);
      acc += estimateSentenceDurationSec(s.text, rate);
    }
    return { sentenceStartsSec: starts, totalChapterSec: Math.max(1, Math.round(acc)) };
  }, [sentences, rate]);

  const elapsedChapterSec = useMemo(() => {
    if (sentences.length === 0) return 0;
    return Math.round(sentenceStartsSec[Math.min(sentenceIndex, sentences.length - 1)] ?? 0);
  }, [sentenceStartsSec, sentenceIndex, sentences.length]);

  useEffect(() => {
    getEdgeTtsStatus().then((st) => {
      setEdgeStatus(st);
    });
  }, []);

  const stopAllAudioHardware = useCallback(() => {
    runTokenRef.current++;
    clock.pause();
    if (audioElRef.current) {
      audioElRef.current.onplaying = null;
      audioElRef.current.onwaiting = null;
      audioElRef.current.onpause = null;
      audioElRef.current.pause();
      audioElRef.current.volume = 1.0;
      audioElRef.current.onended = null;
      audioElRef.current.onerror = null;
      audioElRef.current.src = '';
    }
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.src = '';
    }
  }, [clock]);

  const syncListeningClock = useCallback((flush = false) => {
    const { readingSeconds, sleepRemainingSeconds, sleepExpired } = clock.read(flush);
    const bookId = bookRef.current?.id;
    if (bookId && readingSeconds > 0) listeningActivityRef.current(bookId, readingSeconds);
    if (sleepRemainingSeconds !== null) {
      setSleepRemainingSec(sleepRemainingSeconds);
      if (audioElRef.current) audioElRef.current.volume = clock.volume;
    }
    return sleepExpired;
  }, [clock]);

  const stopForSleepTimer = useCallback(() => {
    stopAllAudioHardware();
    ambientEngine.stop();
    setStatus('paused');
    sleepTimerRef.current = 0;
    clock.setSleepSeconds(null);
    setSleepTimerState(0);
    onToast(translate("睡前定时已到，已柔声停止听书"));
  }, [clock, onToast, setStatus, stopAllAudioHardware]);

  const cacheAudioPromise = useCallback((key: string, factory: () => Promise<string>) => {
    const existing = prefetchCacheRef.current.get(key);
    if (existing) return existing;
    const p = factory().catch((err) => {
      prefetchCacheRef.current.delete(key);
      throw err;
    });
    prefetchCacheRef.current.set(key, p);
    if (prefetchCacheRef.current.size > 36) {
      const firstKey = prefetchCacheRef.current.keys().next().value;
      if (firstKey) prefetchCacheRef.current.delete(firstKey);
    }
    return p;
  }, []);

  const fetchEdgeUrl = useCallback(
    (text: string, voice: string, rate: number): Promise<string> => {
      const synthesisRate = Math.max(0.5, Math.min(2.2, rate));
      const key = `edge|${voice}|${Math.round(synthesisRate * 100)}|${text}`;
      return cacheAudioPromise(key, () => synthesizeEdgeAudio(text, voice, synthesisRate));
    },
    [cacheAudioPromise]
  );

  const speakSentenceAt = useCallback(
    async function speak(
      targetBook: BookMeta,
      target: NarrationTarget,
      autoPlay = true,
    ): Promise<AudioCommandResult> {
      const switchingBook = bookRef.current?.id !== targetBook.id;
      stopAllAudioHardware();
      if (usesIosAudiobook) closeNative();
      if (syncListeningClock(switchingBook)) {
        stopForSleepTimer();
        if (!switchingBook) return { status: 'paused' };
      }
      if (switchingBook) clock.clearReadingRemainder();
      const token = runTokenRef.current;
      const language = translationLanguageRef.current;
      const interrupted = { error: translate("播放请求已中断。") };

      bookRef.current = targetBook;
      targetRef.current = target;
      setBook(targetBook);
      const chIdx = target.chapterIndex;
      setChapterIndex(chIdx);

      let narration = loadedRef.current;
      if (narration?.bookId !== targetBook.id || narration.chapter.index !== chIdx || narration.language !== language) {
        loadedRef.current = null;
        setLoaded(null);
        setSentenceIndex(0);
        setStatus('loading');
        try {
          narration = await loadNarration(targetBook, chIdx, language);
          if (runTokenRef.current !== token) return interrupted;
        } catch (error) {
          if (runTokenRef.current !== token) return interrupted;
          ambientEngine.stop();
          syncListeningClock(true);
          setStatus('paused');
          const message = error instanceof MissingNarrationTranslation ? translate("本章译文尚未准备好") : translate("无法加载书籍正文。");
          onToast(message);
          return { error: message };
        }
        loadedRef.current = narration;
        setLoaded(narration);
      }

      const list = narration.sentences;
      const { blockIndex } = target;
      const sentIdx = blockIndex !== undefined
        ? Math.max(0, list.findIndex(sentence => sentence.blockIndex >= blockIndex))
        : target.sentenceIndex === 'last' ? Math.max(0, list.length - 1) : target.sentenceIndex;

      if (!autoPlay) {
        targetRef.current = { chapterIndex: chIdx, sentenceIndex: sentIdx };
        setSentenceIndex(sentIdx);
        ambientEngine.stop();
        syncListeningClock(true);
        setStatus('paused');
        return { status: 'paused' };
      }

      if (sentIdx >= list.length) {
        targetRef.current = { chapterIndex: chIdx, sentenceIndex: Math.max(0, list.length - 1) };
        if (list.length > 0 && sleepTimerRef.current === -1) {
          ambientEngine.stop();
          syncListeningClock(true);
          setStatus('paused');
          sleepTimerRef.current = 0;
          setSleepTimerState(0);
          onToast(translate("本章听书已播完，已按定时自动停止"));
          return { status: 'paused' };
        }
        if (chIdx + 1 < targetBook.totalChapters) {
          return speak(targetBook, { chapterIndex: chIdx + 1, sentenceIndex: 0 });
        }
        ambientEngine.stop();
        syncListeningClock(true);
        setStatus('idle');
        const message = list.length === 0 && targetBook.format === 'pdf'
          ? translate("该书没有可朗读的正文内容") : translate("全书已听完");
        onToast(message);
        return { error: message };
      }

      const item = list[Math.max(0, sentIdx)];
      if (!item) return { error: translate("该书没有可朗读的正文内容") };

      setSentenceIndex(item.index);
      targetRef.current = { chapterIndex: chIdx, sentenceIndex: item.index };
      onUpdateBookProgress(targetBook, chIdx, item.blockIndex);

      const cfg = settingsRef.current;
      const voiceId = narrationVoice(cfg.edgeVoice, language);
      if (cfg.ambientType !== 'none') {
        ambientEngine.start(cfg.ambientType, cfg.ambientVolume);
      }

      const pauseWithError = (message: string) => {
        if (runTokenRef.current !== token) return;
        stopAllAudioHardware();
        ambientEngine.stop();
        if (syncListeningClock(true)) {
          stopForSleepTimer();
          return;
        }
        setStatus('paused');
        onToast(message);
      };

      if (usesIosAudiobook) {
        setStatus('loading');
        const session = nextIosAudiobookSession();
        nativeSession.current = session;
        nativeVoice.current = voiceId;
        nativeSnapshots.current.set(session, { revision: 0, listeningSeconds: 0 });
        if (nativeSnapshots.current.size > 8) {
          const oldest = nativeSnapshots.current.keys().next().value;
          if (oldest !== undefined) nativeSnapshots.current.delete(oldest);
        }
        try {
          await startIosAudiobook(session, targetBook, cfg, { chapterIndex: chIdx, sentenceIndex: item.index },
            sleepTimerRef.current, nativeRemaining.current, language);
          return nativeSession.current === session ? { status: 'playing' } : interrupted;
        } catch (err) {
          if (nativeSession.current !== session) return interrupted;
          nativeSession.current = null;
          const error = localizeNativeError(err) || translate("微软神经语音播放失败，已暂停");
          pauseWithError(error);
          return { error };
        }
      }

      setStatus('loading');
      try {
        const audioUrl = await fetchEdgeUrl(item.text, voiceId, cfg.rate);
        if (runTokenRef.current !== token) return interrupted;

        // Prefetch the next two sentences for continuous playback.
        const next1 = list[item.index + 1];
        const next2 = list[item.index + 2];
        if (next1) {
          fetchEdgeUrl(next1.text, voiceId, cfg.rate)
            .then(() => {
              if (next2 && runTokenRef.current === token) {
                fetchEdgeUrl(next2.text, voiceId, cfg.rate).catch(() => {});
              }
            })
            .catch(() => {});
        }

        if (!audioElRef.current) audioElRef.current = new Audio();
        const audio = audioElRef.current;
        audio.src = audioUrl;
        audio.onplaying = () => {
          if (runTokenRef.current === token) clock.start();
        };
        audio.onwaiting = audio.onpause = () => {
          if (runTokenRef.current === token) clock.pause();
        };
        audio.volume = clock.volume;
        // Edge handles up to 2.2× in synthesis.
        audio.playbackRate = Math.max(1, cfg.rate / 2.2);
        audio.onended = () => {
          if (runTokenRef.current !== token) return;
          void speak(targetBook, { chapterIndex: chIdx, sentenceIndex: item.index + 1 });
        };
        audio.onerror = () => {
          pauseWithError(translate("微软神经语音播放失败，已暂停"));
        };
        await audio.play();
        if (runTokenRef.current !== token) return interrupted;
        setStatus('playing');
        return { status: 'playing' };
      } catch (err) {
        if (runTokenRef.current !== token) return interrupted;
        const error = translate("微软神经语音暂不可用，已暂停：{value1}", { value1: localizeNativeError(err).slice(0, 100) });
        pauseWithError(error);
        return { error };
      }
    },
    [
      clock,
      closeNative,
      fetchEdgeUrl,
      onToast,
      onUpdateBookProgress,
      setStatus,
      stopAllAudioHardware,
      stopForSleepTimer,
      syncListeningClock,
    ]
  );

  // Keep a single heartbeat while narrating, including the loading gaps between sentences.
  const monitoringPlayback = !usesIosAudiobook && (status === 'playing' || status === 'loading');
  useEffect(() => {
    if (!monitoringPlayback) return;
    const tick = () => {
      if (syncListeningClock()) stopForSleepTimer();
    };
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden' && syncListeningClock(true)) stopForSleepTimer();
    };
    const id = window.setInterval(tick, 500);
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', flushWhenHidden);
    };
  }, [monitoringPlayback, stopForSleepTimer, syncListeningClock]);

  useEffect(() => {
    return () => {
      closeNative();
      stopAllAudioHardware();
      ambientEngine.stop();
      syncListeningClock(true);
    };
  }, [closeNative, stopAllAudioHardware, syncListeningClock]);

  const openBookForListening = useCallback(
    async (
      targetBook: BookMeta,
      options?: { chapterIndex?: number; blockIndex?: number; autoPlay?: boolean; translationLanguage?: TranslationLanguage | null }
    ): Promise<AudioCommandResult> => {
      if (targetBook.totalChapters <= 0) {
        const error = translate("该书没有可朗读的正文内容");
        onToast(error);
        return { error };
      }
      const chapterIndex = Math.max(
        0,
        Math.min(
          targetBook.totalChapters - 1,
          options?.chapterIndex ?? targetBook.progress.chapterIndex ?? 0
        )
      );
      const blockIndex = options?.blockIndex ??
        (options?.chapterIndex === undefined ? targetBook.progress.blockIndex : undefined);
      languageRequest.current++;
      translationLanguageRef.current = options?.translationLanguage ?? null;
      setTranslationLanguage(translationLanguageRef.current);
      return speakSentenceAt(targetBook, {
        chapterIndex, sentenceIndex: 0, blockIndex,
      }, options?.autoPlay);
    },
    [onToast, speakSentenceAt]
  );

  const switchNarrationLanguage = useCallback(async (language: TranslationLanguage | null) => {
    const currentBook = bookRef.current;
    const request = ++languageRequest.current;
    if (!currentBook || language === translationLanguageRef.current) return;
    const isCurrent = () => request === languageRequest.current && bookRef.current?.id === currentBook.id;
    const chapterIndex = targetRef.current.chapterIndex;
    if (language) {
      try {
        await loadNarration(currentBook, chapterIndex, language);
        if (isCurrent() && targetRef.current.chapterIndex !== chapterIndex) {
          await loadNarration(currentBook, targetRef.current.chapterIndex, language);
        }
      } catch {
        if (isCurrent()) onToast(translate("本章译文尚未准备好"));
        return;
      }
    }
    if (!isCurrent()) return;
    const { chapterIndex: nextChapter, sentenceIndex } = targetRef.current;
    const block = loadedRef.current?.chapter.index === nextChapter && typeof sentenceIndex === 'number'
      ? loadedRef.current.sentences[sentenceIndex]?.blockIndex
      : undefined;
    await openBookForListening(currentBook, {
      chapterIndex: nextChapter, blockIndex: block, translationLanguage: language,
      autoPlay: statusRef.current === 'playing' || statusRef.current === 'loading',
    });
  }, [onToast, openBookForListening]);

  const pause = useCallback(() => {
    sendNative('pause');
    stopAllAudioHardware();
    ambientEngine.stop();
    if (syncListeningClock(true)) {
      stopForSleepTimer();
      return;
    }
    setStatus('paused');
  }, [sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]);

  const play = useCallback(async (): Promise<AudioCommandResult> => {
    if (!bookRef.current) {
      return { error: translate("请先选择要朗读的书籍。") };
    }
    if (nativeVoice.current === narrationVoice(settingsRef.current.edgeVoice, translationLanguageRef.current) && sendNative('play')) {
      return { status: 'playing' };
    }
    return speakSentenceAt(bookRef.current, targetRef.current);
  }, [sendNative, speakSentenceAt]);

  const togglePlay = useCallback(async (): Promise<AudioCommandResult> => {
    if (statusRef.current === 'playing' || statusRef.current === 'loading') {
      pause();
      return { status: 'paused' };
    }
    return play();
  }, [pause, play]);

  const stop = useCallback(() => {
    languageRequest.current++;
    closeNative();
    stopAllAudioHardware();
    ambientEngine.stop();
    if (syncListeningClock(true)) stopForSleepTimer();
    clock.clearReadingRemainder();
    setStatus('idle');
    bookRef.current = null;
    loadedRef.current = null;
    translationLanguageRef.current = null;
    setTranslationLanguage(null);
    targetRef.current = { chapterIndex: 0, sentenceIndex: 0 };
    setBook(null);
    setLoaded(null);
    setChapterIndex(0);
    setSentenceIndex(0);
  }, [clock, closeNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]);

  const jumpToSentence = useCallback(
    (idx: number) => {
      const targetBook = bookRef.current;
      const narration = loadedRef.current;
      if (!targetBook || !narration?.sentences.length) return;
      const clamped = Math.max(0, Math.min(narration.sentences.length - 1, idx));
      void speakSentenceAt(targetBook, { chapterIndex: narration.chapter.index, sentenceIndex: clamped });
    },
    [speakSentenceAt]
  );

  const prevSentence = useCallback(() => {
    const targetBook = bookRef.current;
    const { chapterIndex, sentenceIndex } = targetRef.current;
    if (!targetBook || typeof sentenceIndex !== 'number') return;
    if (sentenceIndex > 0) {
      jumpToSentence(sentenceIndex - 1);
    } else if (chapterIndex > 0) {
      void speakSentenceAt(targetBook, { chapterIndex: chapterIndex - 1, sentenceIndex: 'last' });
    }
  }, [jumpToSentence, speakSentenceAt]);

  const nextSentence = useCallback(() => {
    const targetBook = bookRef.current;
    const { chapterIndex, sentenceIndex } = targetRef.current;
    if (targetBook && typeof sentenceIndex === 'number') {
      void speakSentenceAt(targetBook, { chapterIndex, sentenceIndex: sentenceIndex + 1 });
    }
  }, [speakSentenceAt]);

  // Skip 15 seconds, crossing sentence boundaries when necessary.
  const skipSeconds = useCallback(
    (deltaSec: number) => {
      if (sendNative('skip', { seconds: deltaSec })) return;
      const list = loadedRef.current?.sentences;
      const { sentenceIndex } = targetRef.current;
      if (!list?.length || typeof sentenceIndex !== 'number') return;
      const rate = settingsRef.current.rate || 1.0;
      let idx = sentenceIndex;
      let budget = Math.abs(deltaSec);

      if (deltaSec > 0) {
        while (idx < list.length - 1 && budget > 0) {
          budget -= estimateSentenceDurationSec(list[idx].text, rate);
          idx++;
        }
        jumpToSentence(idx);
      } else {
        while (idx > 0 && budget > 0) {
          idx--;
          budget -= estimateSentenceDurationSec(list[idx].text, rate);
        }
        jumpToSentence(idx);
      }
    },
    [jumpToSentence, sendNative]
  );

  const selectChapter = useCallback(
    (chIdx: number, autoPlay = true) => {
      const targetBook = bookRef.current;
      if (!targetBook) return;
      const chapterIndex = Math.max(0, Math.min(targetBook.totalChapters - 1, chIdx));
      void speakSentenceAt(targetBook, { chapterIndex, sentenceIndex: 0 }, autoPlay);
    },
    [speakSentenceAt]
  );

  // Native macOS Control Center / AirPods / Media Keyboard integration
  useEffect(() => {
    if (usesIosAudiobook || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (!book) {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }
    try {
      ms.metadata = new MediaMetadata({
        title: currentChapter?.title || book.title,
        artist: `${book.title} · ${book.author}`,
        album: "Plip",
        artwork: book.coverDataUrl
          ? [{ src: book.coverDataUrl, sizes: '512x512', type: 'image/jpeg' }]
          : [],
      });
      ms.playbackState = status === 'playing' ? 'playing' : 'paused';
      ms.setActionHandler('play', () => play());
      ms.setActionHandler('pause', () => pause());
      ms.setActionHandler('previoustrack', () =>
        selectChapter(targetRef.current.chapterIndex - 1)
      );
      ms.setActionHandler('nexttrack', () =>
        selectChapter(targetRef.current.chapterIndex + 1)
      );
      ms.setActionHandler('seekbackward', () => skipSeconds(-15));
      ms.setActionHandler('seekforward', () => skipSeconds(15));
    } catch {
      // ignore unsupported MediaSession actions
    }
  }, [book, currentChapter?.title, pause, play, selectChapter, skipSeconds, status]);

  const setRate = useCallback(
    (newRate: number) => {
      const clamped = Math.max(0.5, Math.min(maxAudiobookRate, Number(newRate.toFixed(2))));
      onUpdateTtsSettings({ rate: clamped });
      settingsRef.current = { ...settingsRef.current, rate: clamped };
      if (!sendNative('rate', { rate: clamped }) && statusRef.current === 'playing') void play();
    },
    [onUpdateTtsSettings, play, sendNative]
  );

  const setEdgeVoice = useCallback(
    (voiceId: string) => {
      onUpdateTtsSettings({ edgeVoice: voiceId });
      settingsRef.current = { ...settingsRef.current, edgeVoice: voiceId };
      if (statusRef.current === 'playing') void play();
    },
    [onUpdateTtsSettings, play]
  );

  const previewEdgeVoice = useCallback(
    async (voiceId: string, lang: 'zh' | 'en' = 'zh') => {
      stopAllAudioHardware();
      sendNative('pause');
      ambientEngine.stop();
      if (syncListeningClock(true)) stopForSleepTimer();
      const token = runTokenRef.current;
      if (statusRef.current === 'playing' || statusRef.current === 'loading') setStatus('paused');
      const sample =
        lang === 'en'
          ? 'Reading deeply opens a quiet door into another world of ideas and calm reflection.'
          : '真正的阅读是一场跨越时间与空间的深度对话，欢迎使用 Plip。';
      try {
        onToast(translate("正在播放主播试听..."));
        const url = await fetchEdgeUrl(sample, voiceId, settingsRef.current.rate);
        if (runTokenRef.current !== token) return;
        if (!previewAudioRef.current) previewAudioRef.current = new Audio();
        previewAudioRef.current.src = url;
        previewAudioRef.current.playbackRate = Math.max(1, settingsRef.current.rate / 2.2);
        await previewAudioRef.current.play();
      } catch (err) {
        if (runTokenRef.current !== token) return;
        onToast(translate("试听失败：{message}", { message: localizeNativeError(err) }));
      }
    },
    [fetchEdgeUrl, onToast, sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]
  );

  const setAmbient = useCallback(
    (type: AmbientSoundType, volume?: number) => {
      const vol = volume ?? settingsRef.current.ambientVolume;
      onUpdateTtsSettings({ ambientType: type, ambientVolume: vol });
      settingsRef.current = { ...settingsRef.current, ambientType: type, ambientVolume: vol };
      if (type === 'none') ambientEngine.stop();
      else if (statusRef.current === 'playing') ambientEngine.start(type, vol);
    },
    [onUpdateTtsSettings]
  );

  const setSleepTimer = useCallback((mode: SleepTimerOption) => {
    setSleepTimerState(mode);
    sleepTimerRef.current = mode;
    clock.setSleepSeconds(mode > 0 ? mode * 60 : null);
    setSleepRemainingSec(mode > 0 ? mode * 60 : 0);
    nativeRemaining.current = mode > 0 ? mode * 60 : undefined;
    sendNative('timer', { timerMode: mode });
    if (audioElRef.current) audioElRef.current.volume = 1.0;
  }, [clock, sendNative]);

  const currentSentence = sentences[sentenceIndex] ?? null;

  return {
    book,
    currentChapter,
    chapterIndex,
    sentences,
    sentenceIndex,
    currentSentence,
    translationLanguage,
    rate,
    elapsedChapterSec,
    totalChapterSec,
    status,
    edgeStatus,
    sleepTimer,
    sleepRemainingSec,
    openBookForListening,
    switchNarrationLanguage,
    play,
    pause,
    togglePlay,
    stop,
    jumpToSentence,
    prevSentence,
    nextSentence,
    skipSeconds,
    selectChapter,
    setRate,
    setEdgeVoice,
    previewEdgeVoice,
    setAmbient,
    setSleepTimer,
  };
}
