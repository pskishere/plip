import { localizeNativeError } from '../lib/native/localizedErrors';

// Mobile WebViews are killed aggressively under memory pressure; keep fewer
// decoded sentence clips around there.
const AUDIO_CACHE_LIMIT = typeof navigator !== 'undefined'
  && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ? 16 : 36;
import { translate } from '../lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  localTtsQualitySteps,
  type BookMeta,
  type ChapterData,
  type EdgeTtsStatus,
  type EdgeVoiceLang,
  type LocalTtsStatus,
  type TtsEngine,
  type TtsSettings,
} from '../types/book';
import { getAllBooks, getBookChapter, getChapterTranslation, getComicPageBlocks } from '../lib/storage/db';
import { COMIC_FORMATS } from '../lib/parsers/bookFormats';
import { chapterSignature, chapterSource, type TranslationLanguage } from '../lib/ai/bookTranslation';
import { detectSourceLanguage } from '../lib/ai/sourceLanguage';
import {
  getEdgeTtsStatus,
  pickAndImportLocalVoicePrompt,
  synthesizeEdgeAudio,
  synthesizeLocalAudio,
} from '../lib/native/tauriBridge';
import { resolveSentenceVoice, supportsLocalZipVoice } from '../lib/audio/edgeVoices';
import { isCustomLocalVoice, isEnglishLocalVoice, resolveLocalPlaybackVoice } from '../lib/audio/localVoices';
import { LISTENING_SAVE_INTERVAL_SECONDS, PlaybackClock } from '../lib/audio/playbackClock';
import { speechModelDownload } from './useOfflineModelDownload';
import {
  controlIosAudiobook, iosAudiobookSourceKey, listenToIosAudiobook, maxAudiobookRate, nextIosAudiobookSession,
  startIosAudiobook, usesIosAudiobook, type IosAudiobookSnapshot,
} from '../lib/audio/iosAudiobook';
import { readOfflineAudiobookSentence } from '../lib/audio/offlineAudiobook';
import { isHandheldDevice } from '../lib/mobilePerf';

export type AudioCommandResult = { status: 'playing' | 'paused' } | { error: string };
export type AudioPlaybackStatus = 'idle' | 'playing' | 'paused' | 'loading';
export type SleepTimerOption = 0 | -1 | 10 | 20 | 30 | 45 | 60;

export interface SyncedSentence {
  index: number;
  blockIndex: number;
  text: string;
  isHeading: boolean;
  startOffset?: number;
}

interface NarrationChapter {
  bookId: string;
  chapter: ChapterData;
  sentences: SyncedSentence[];
  language: TranslationLanguage | null;
  detectedLanguage?: string | null;
}

interface NarrationTarget {
  chapterIndex: number;
  sentenceIndex: number | 'last';
  blockIndex?: number;
  sentenceInBlock?: number;
  sentenceText?: string;
  textOffset?: number;
}

interface CachedAudio {
  promise: Promise<string>;
  ready?: string;
}

const EMPTY_SENTENCES: SyncedSentence[] = [];
const UNKNOWN_LOCAL_TTS: LocalTtsStatus = {
  supported: false,
  ready: false,
  installing: false,
  runtimeReady: false,
  modelReady: false,
  customPromptReady: false,
  message: '',
};

import {
  estimateSentenceDurationSec,
  hasSpeakableText,
  segmentNarration,
} from '../lib/audio/narrationSegments';

export function buildChapterSentences(chapter: ChapterData | undefined, paragraphs?: Record<number, string>): SyncedSentence[] {
  if (!chapter) return [];
  const out: SyncedSentence[] = [];
  chapter.blocks.forEach((block, blockIndex) => {
    if (!('text' in block) || (paragraphs && block.type === 'code')) return;
    const raw = paragraphs ? paragraphs[blockIndex] ?? '' : block.text;
    const clean = raw.trim();
    if (!clean || !hasSpeakableText(clean)) return;
    const leading = raw.length - raw.trimStart().length;
    if (block.type === 'heading') {
      out.push({ index: out.length, blockIndex, text: clean, isHeading: true, startOffset: leading });
      return;
    }
    const merged = segmentNarration(clean, leading);
    for (const sentence of merged) {
      out.push({ index: out.length, blockIndex, ...sentence, isHeading: false });
    }
  });
  return out;
}

class MissingNarrationTranslation extends Error {}

function isSpokenBlock(narration: NarrationChapter, index: number): boolean {
  const block = narration.chapter.blocks[index];
  return Boolean(
    block
      && 'text' in block
      && hasSpeakableText(block.text)
      && (!narration.language || block.type !== 'code')
  );
}

function firstSpokenBlock(narration: NarrationChapter, start: number): number | undefined {
  const { blocks } = narration.chapter;
  for (let i = Math.max(0, start); i < blocks.length; i += 1) {
    if (isSpokenBlock(narration, i)) return i;
  }
}

function sentenceTarget(narration: NarrationChapter, sentence: SyncedSentence): NarrationTarget {
  let first = sentence.index;
  while (first > 0 && narration.sentences[first - 1].blockIndex === sentence.blockIndex) first -= 1;
  return {
    chapterIndex: narration.chapter.index,
    sentenceIndex: sentence.index,
    blockIndex: sentence.blockIndex,
    sentenceInBlock: sentence.index - first,
    sentenceText: sentence.text,
  };
}

function nextSentenceTarget(narration: NarrationChapter, sentence: SyncedSentence): NarrationTarget {
  const next = narration.sentences[sentence.index + 1];
  if (next?.blockIndex === sentence.blockIndex) return sentenceTarget(narration, next);
  return {
    chapterIndex: narration.chapter.index,
    sentenceIndex: sentence.index + 1,
    blockIndex: sentence.blockIndex + 1,
  };
}

function resolveNarrationTarget(narration: NarrationChapter, target: NarrationTarget): number {
  const { sentences } = narration;
  const startBlock = target.blockIndex ?? (narration.language && target.sentenceIndex === 0 ? 0 : undefined);
  if (startBlock === undefined) {
    if (target.sentenceIndex !== 'last') return target.sentenceIndex;
    if (!narration.language) return Math.max(0, sentences.length - 1);
    // A previous-chapter jump is anchored to its actual last translatable paragraph.
    let lastBlock = narration.chapter.blocks.length - 1;
    while (lastBlock >= 0 && !isSpokenBlock(narration, lastBlock)) lastBlock -= 1;
    if (lastBlock >= 0 && sentences.at(-1)?.blockIndex !== lastBlock) throw new MissingNarrationTranslation();
    return Math.max(0, sentences.length - 1);
  }
  const blockIndex = firstSpokenBlock(narration, startBlock);
  if (blockIndex === undefined) return sentences.length;
  const first = sentences.findIndex(sentence => sentence.blockIndex === blockIndex);
  if (first < 0) {
    if (narration.language) throw new MissingNarrationTranslation();
    return sentences.length;
  }
  if (target.sentenceText && blockIndex === target.blockIndex) {
    const preferred = first + (target.sentenceInBlock ?? 0);
    if (sentences[preferred]?.blockIndex === blockIndex && sentences[preferred]?.text === target.sentenceText) return preferred;
    for (let i = first; sentences[i]?.blockIndex === blockIndex; i += 1) {
      if (sentences[i].text === target.sentenceText) return i;
    }
  }
  if (target.textOffset !== undefined && blockIndex === target.blockIndex) {
    let index = first;
    while (sentences[index + 1]?.blockIndex === blockIndex &&
           (sentences[index + 1].startOffset ?? Infinity) <= target.textOffset) index += 1;
    return index;
  }
  return first;
}

async function loadNarration(book: BookMeta, index: number, language: TranslationLanguage | null): Promise<NarrationChapter> {
  const chapter = await getBookChapter(book.id, index);
  if (!chapter) throw new Error('Missing audiobook chapter');
  let paragraphs: Record<number, string> | undefined;
  if (language) {
    const source = chapterSource(chapter);
    if (!source.length) return { bookId: book.id, chapter, sentences: [], language };
    const cached = await getChapterTranslation(book.id, index, language);
    if (!cached || cached.signature !== chapterSignature(source)) throw new MissingNarrationTranslation();
    paragraphs = cached.paragraphs;
  }
  const sentences = buildChapterSentences(chapter, paragraphs);
  if (language && !sentences.length) throw new MissingNarrationTranslation();
  const sample = sentences
    .slice(0, 24)
    .map((s) => s.text)
    .join(' ')
    .slice(0, 1200);
  const detectedLanguage =
    (await detectSourceLanguage(language ?? book.language, sample).catch(() => undefined)) ?? null;
  return { bookId: book.id, chapter, sentences, language, detectedLanguage };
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
  const [nativeSentence, setNativeSentence] = useState<SyncedSentence | null>(null);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [sentenceIndex, setSentenceIndex] = useState(0);
  const [status, setStatusState] = useState<AudioPlaybackStatus>('idle');
  const [translationLanguage, setTranslationLanguage] = useState<TranslationLanguage | null>(null);
  const [edgeStatus, setEdgeStatus] = useState<EdgeTtsStatus>({
    ready: false,
    message: "正在连接在线语音...",
  });
  const { status: speechStatus, progress: localTtsProgress, error: localTtsError } = speechModelDownload.useDownloadStatus();
  const localTtsStatus = speechStatus ?? UNKNOWN_LOCAL_TTS;
  const localTtsReadyRef = useRef(false);
  localTtsReadyRef.current = localTtsStatus.ready;
  const localTtsVariantRef = useRef(localTtsStatus.modelVariant ?? 'compact');
  localTtsVariantRef.current = localTtsStatus.modelVariant ?? 'compact';
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerOption>(0);
  const [sleepRemainingSec, setSleepRemainingSecState] = useState(0);
  // MiniPlayerBar displays remaining sleep time in minutes; avoid re-rendering App every second.
  const setSleepRemainingSec = useCallback((next: number) => {
    setSleepRemainingSecState((prev) => {
      if (prev === next) return prev;
      if (prev > 0 && next > 0 && Math.ceil(prev / 60) === Math.ceil(next / 60)) return prev;
      return next;
    });
  }, []);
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
  const audioSourceKeyRef = useRef<string | null>(null);
  const preloadedAudioRef = useRef<{ url: string; audio: HTMLAudioElement } | null>(null);
  const sentencePauseTimerRef = useRef<number | null>(null);
  const usingLocalAudioRef = useRef(false);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const prefetchCacheRef = useRef(new Map<string, CachedAudio>());
  const prefetchInFlight = useRef<Promise<string> | null>(null);
  const nativeSession = useRef<number | null>(null);
  const nativeVoice = useRef<string | undefined>(undefined);
  const nativeDetectedLanguage = useRef<string | null>(null);
  const nativeSnapshots = useRef(new Map<number, {
    revision: number;
    savedListeningSeconds: number;
    blockIndex?: number;
    feedbackRevision?: number;
  }>());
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
    if (!sendNative('stop') && usesIosAudiobook) {
      void controlIosAudiobook(0, 'stop').catch(() => {});
    }
    nativeSession.current = null;
    setNativeSentence(null);
  }, [sendNative]);

  useEffect(() => {
    if (!usesIosAudiobook) return;
    sendNative('sentencePause', { sentencePauseMs: ttsSettings.sentencePauseMs ?? 0 });
  }, [sendNative, ttsSettings.sentencePauseMs]);

  useEffect(() => {
    if (!usesIosAudiobook) return;
    let disposed = false;
    let attachment: { snapshot: IosAudiobookSnapshot } | null = null;
    const onSnapshot = (snapshot: IosAudiobookSnapshot) => {
      if (disposed) return;
      let previous = nativeSnapshots.current.get(snapshot.session);
      if (!previous) {
        // Reattach to an already-running native session after an iOS WebView reload
        // (e.g. returning from Dynamic Island), so the UI stays in sync and never
        // starts a duplicate playback stream on top of the live background audio.
        if (nativeSession.current === null && snapshot.status !== 'idle' && snapshot.notice !== 'stopped') {
          nativeSession.current = snapshot.session;
          translationLanguageRef.current = snapshot.translationLanguage ?? null;
          setTranslationLanguage(translationLanguageRef.current);
          nativeDetectedLanguage.current = snapshot.detectedLanguage ?? null;
          nativeVoice.current = snapshot.sourceKey ?? iosAudiobookSourceKey(
            settingsRef.current, translationLanguageRef.current, localTtsVariantRef.current, nativeDetectedLanguage.current,
          );
          previous = { revision: 0, savedListeningSeconds: snapshot.listeningSeconds };
          nativeSnapshots.current.set(snapshot.session, previous);
        } else {
          return;
        }
      }
      if (snapshot.revision <= previous.revision) return;
      const currentBook = bookRef.current;
      if (snapshot.session === nativeSession.current && snapshot.notice !== 'stopped' && currentBook?.id !== snapshot.bookId) {
        // Keep the newest position while resolving the book after a WebView reload.
        if (attachment?.snapshot.session === snapshot.session) {
          if (snapshot.revision <= attachment.snapshot.revision) return;
          attachment.snapshot = snapshot;
        } else {
          const pending = { snapshot };
          attachment = pending;
          void getAllBooks().then(all => {
            if (disposed || attachment !== pending || nativeSession.current !== snapshot.session) return;
            const matched = all.find(item => item.id === snapshot.bookId);
            if (!matched) return;
            bookRef.current = matched;
            setBook(matched);
            const latest = pending.snapshot;
            if (latest.blockIndex === undefined || (latest.status === 'loading' && latest.sentenceText === undefined)) {
              // An initial state can arrive while the next native clip is being prepared.
              targetRef.current = { chapterIndex: latest.chapterIndex, sentenceIndex: latest.sentenceIndex, blockIndex: latest.blockIndex };
              setChapterIndex(latest.chapterIndex);
              setSentenceIndex(latest.sentenceIndex);
              void loadNarration(matched, latest.chapterIndex, translationLanguageRef.current).then(next => {
                if (disposed || nativeSession.current !== latest.session || targetRef.current.chapterIndex !== latest.chapterIndex) return;
                loadedRef.current = next;
                setLoaded(next);
              }).catch(() => {});
            }
            onSnapshot(latest);
          }).catch(error => console.error('Could not reattach to iOS audiobook', error)).finally(() => {
            if (attachment === pending) attachment = null;
          });
        }
        setStatus(snapshot.status);
        return;
      }
      const delta = snapshot.listeningSeconds - previous.savedListeningSeconds;
      const flush = snapshot.checkpoint || snapshot.status === 'paused' || snapshot.status === 'idle';
      const saveActivity = delta > 0 && (flush || delta >= LISTENING_SAVE_INTERVAL_SECONDS);
      const newFeedback = (snapshot.error || snapshot.notice) &&
        (snapshot.feedbackRevision ?? snapshot.revision) !== previous.feedbackRevision;
      nativeSnapshots.current.set(snapshot.session, {
        revision: snapshot.revision,
        savedListeningSeconds: saveActivity ? snapshot.listeningSeconds : previous.savedListeningSeconds,
        blockIndex: snapshot.blockIndex ?? previous.blockIndex,
        feedbackRevision: newFeedback ? snapshot.feedbackRevision ?? snapshot.revision : previous.feedbackRevision,
      });
      if (saveActivity) listeningActivityRef.current(snapshot.bookId, delta);
      if (snapshot.session !== nativeSession.current) return;
      setStatus(snapshot.status);
      nativeRemaining.current = snapshot.sleepRemainingSeconds;
      sleepTimerRef.current = snapshot.timerMode as SleepTimerOption;
      setSleepTimerState(sleepTimerRef.current);
      setSleepRemainingSec(snapshot.sleepRemainingSeconds);
      if (newFeedback && snapshot.notice === 'stopped') {
        nativeSession.current = null;
        bookRef.current = null;
        loadedRef.current = null;
        translationLanguageRef.current = null;
        setTranslationLanguage(null);
        targetRef.current = { chapterIndex: 0, sentenceIndex: 0 };
        setBook(null);
        setLoaded(null);
        setNativeSentence(null);
        setChapterIndex(0);
        setSentenceIndex(0);
        return;
      }
      if (!currentBook || currentBook.id !== snapshot.bookId) return;
      const { onToast, onUpdateBookProgress } = nativeCallbacks.current;
      if (newFeedback && snapshot.error) {
        onToast(snapshot.error === 'translation' ? translate("本章译文尚未准备好")
          : snapshot.error === 'chapter' ? translate("无法加载书籍正文。")
            : settingsRef.current.engine === 'local_zipvoice'
              ? translate("本地离线语音播放失败，已暂停")
              : translate("微软在线语音播放失败，已暂停"));
      }
      if (newFeedback && snapshot.notice === 'finished') onToast(translate("全书已听完"));
      if (newFeedback && snapshot.notice === 'sleep') onToast(translate("睡前定时已到，已柔声停止听书"));
      if (newFeedback && snapshot.notice === 'chapter') onToast(translate("本章听书已播完，已按定时自动停止"));
      if (snapshot.error === 'translation' && !snapshot.sentenceText) {
        targetRef.current = { chapterIndex: snapshot.chapterIndex, sentenceIndex: 0, blockIndex: snapshot.blockIndex };
        setChapterIndex(snapshot.chapterIndex);
        setSentenceIndex(0);
        setNativeSentence(null);
        loadedRef.current = null;
        setLoaded(null);
        return;
      }
      if (snapshot.blockIndex === undefined) return;
      if (snapshot.status === 'loading' && snapshot.sentenceText === undefined) return;
      const { chapterIndex, sentenceIndex, blockIndex, sentenceText, sentenceInBlock } = snapshot;
      const previousTarget = targetRef.current;
      setChapterIndex(chapterIndex);
      setSentenceIndex(sentenceIndex);
      targetRef.current = { chapterIndex, sentenceIndex, blockIndex, sentenceText, sentenceInBlock };
      const loaded = loadedRef.current;
      if (sentenceText !== undefined) {
        const isHeading = loaded?.chapter.index === chapterIndex && loaded.chapter.blocks[blockIndex]?.type === 'heading';
        setNativeSentence(previous => previous?.index === sentenceIndex && previous.blockIndex === blockIndex &&
          previous.text === sentenceText && previous.isHeading === isHeading
          ? previous : { index: sentenceIndex, blockIndex, text: sentenceText, isHeading });
      }
      if (previousTarget.chapterIndex !== chapterIndex || previous.blockIndex !== blockIndex) {
        onUpdateBookProgress(currentBook, chapterIndex, blockIndex);
      }
      const cached = loaded?.chapter.index === chapterIndex ? loaded.sentences[sentenceIndex] : undefined;
      if (cached && cached.blockIndex === blockIndex && (sentenceText === undefined || cached.text === sentenceText)) return;
      if (previousTarget.chapterIndex === chapterIndex && previousTarget.sentenceIndex === sentenceIndex &&
          previousTarget.sentenceText === sentenceText && previous?.blockIndex !== undefined) return;
      void loadNarration(currentBook, chapterIndex, translationLanguageRef.current).then(next => {
        if (disposed || nativeSession.current !== snapshot.session || targetRef.current.chapterIndex !== chapterIndex) return;
        loadedRef.current = next;
        setLoaded(next);
      }).catch(error => console.error('Could not sync the current narrated chapter', error));
    };
    const subscription = listenToIosAudiobook(onSnapshot);
    const sync = () => {
      if (disposed) return;
      if (!sendNative('publish')) {
        void controlIosAudiobook(0, 'publish').catch(() => {});
      }
    };
    void subscription.then(sync).catch(error => console.error('Could not observe iOS audiobook playback', error));
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    window.addEventListener('pageshow', sync);
    return () => {
      disposed = true;
      void subscription.then(unlisten => unlisten()).catch(() => {});
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
      window.removeEventListener('pageshow', sync);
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

  const applyLivePlaybackRate = useCallback((audio: HTMLAudioElement, targetRate: number) => {
    const playbackRate = Math.max(0.5, Math.min(maxAudiobookRate, targetRate));
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    audio.defaultPlaybackRate = playbackRate;
    audio.playbackRate = playbackRate;
  }, []);

  const clearPreloadedAudio = useCallback(() => {
    const preloaded = preloadedAudioRef.current;
    if (!preloaded) return;
    preloadedAudioRef.current = null;
    preloaded.audio.removeAttribute('src');
    preloaded.audio.load();
  }, []);

  const warmPreloadedAudio = useCallback((url: string) => {
    if (!url || preloadedAudioRef.current?.url === url) return;
    clearPreloadedAudio();
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = url;
    audio.load();
    preloadedAudioRef.current = { url, audio };
  }, [clearPreloadedAudio]);

  const stopAllAudioHardware = useCallback(() => {
    runTokenRef.current++;
    if (sentencePauseTimerRef.current !== null) {
      window.clearTimeout(sentencePauseTimerRef.current);
      sentencePauseTimerRef.current = null;
    }
    usingLocalAudioRef.current = false;
    audioSourceKeyRef.current = null;
    clock.pause();
    if (audioElRef.current) {
      const audio = audioElRef.current;
      audioElRef.current = null;
      audio.onplaying = audio.onwaiting = audio.onpause = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    clearPreloadedAudio();
    if (previewAudioRef.current) {
      previewAudioRef.current.onplaying = null;
      previewAudioRef.current.pause();
      previewAudioRef.current.src = '';
      previewAudioRef.current = null;
    }
  }, [clearPreloadedAudio, clock]);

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
    setStatus('paused');
    sleepTimerRef.current = 0;
    clock.setSleepSeconds(null);
    setSleepTimerState(0);
    onToast(translate("睡前定时已到，已柔声停止听书"));
  }, [clock, onToast, setStatus, stopAllAudioHardware]);

  const cacheAudioPromise = useCallback((key: string, factory: () => Promise<string>) => {
    const cache = prefetchCacheRef.current;
    const existing = cache.get(key);
    if (existing) {
      // Refresh LRU order so replayed sentences stay hot in the cache.
      cache.delete(key);
      cache.set(key, existing);
      return existing;
    }
    const entry: CachedAudio = {
      promise: factory().then((url) => {
        entry.ready = url;
        // Finished after being evicted while pending: nobody reads it from the
        // cache any more, so release it once the current consumer is done.
        if (cache.get(key) !== entry && url.startsWith('blob:')) {
          window.setTimeout(() => URL.revokeObjectURL(url), 120_000);
        }
        return url;
      }, (error) => {
        if (cache.get(key) === entry) cache.delete(key);
        throw error;
      }),
    };
    cache.set(key, entry);
    if (cache.size > AUDIO_CACHE_LIMIT) {
      const firstKey = cache.keys().next().value;
      if (firstKey) {
        const evicted = cache.get(firstKey);
        cache.delete(firstKey);
        if (evicted?.ready?.startsWith('blob:')) URL.revokeObjectURL(evicted.ready);
      }
    }
    return entry;
  }, []);

  const getEdgeAudio = useCallback(
    (text: string, voice: string): CachedAudio => {
      const key = `edge|${voice}\0${text}`;
      return cacheAudioPromise(key, async () => {
        try {
          return await synthesizeEdgeAudio(text, voice, 1.0);
        } catch (firstError) {
          // Retry once after a short backoff for transient Edge TTS WebSocket/network blips.
          await new Promise<void>((resolve) => window.setTimeout(resolve, 350));
          return synthesizeEdgeAudio(text, voice, 1.0).catch(() => {
            throw firstError;
          });
        }
      });
    },
    [cacheAudioPromise]
  );

  const fetchEdgeUrl = useCallback(
    (text: string, voice: string): Promise<string> => getEdgeAudio(text, voice).promise,
    [getEdgeAudio]
  );

  const resolveLocalPromptText = useCallback((cfg: TtsSettings, voiceId: string): string | undefined => {
    if (voiceId.startsWith('custom_')) {
      return cfg.customLocalVoices?.find((v) => v.id === voiceId)?.promptText ?? '';
    }
    if (voiceId === 'custom') return cfg.localPromptText;
    return undefined;
  }, []);

  const getLocalAudio = useCallback(
    (text: string, voice: string, promptText?: string, steps?: number): CachedAudio => {
      // Always synthesize ZipVoice at 1.0x for natural duration & prosody; apply playbackRate on Audio element.
      const promptKey = (promptText ?? '').trim();
      const variant = localTtsVariantRef.current;
      const numSteps = steps ?? localTtsQualitySteps(settingsRef.current.localQuality, variant);
      const key = `local|${JSON.stringify([variant, voice, promptKey, numSteps, text])}`;
      return cacheAudioPromise(key, () => synthesizeLocalAudio(text, voice, 1.0, promptText, numSteps));
    },
    [cacheAudioPromise]
  );

  const prefetchAudio = useCallback(async (
    narration: NarrationChapter,
    book: BookMeta,
    current: SyncedSentence,
    token: number,
  ) => {
    const cfg = settingsRef.current;
    const source = iosAudiobookSourceKey(cfg, narration.language, localTtsVariantRef.current, narration.detectedLanguage);
    const local = !isHandheldDevice() && cfg.engine === 'local_zipvoice';
    const isCurrent = () => runTokenRef.current === token &&
      iosAudiobookSourceKey(settingsRef.current, narration.language, localTtsVariantRef.current, narration.detectedLanguage) === source;

    // Let a previous speculative request finish without adding to the synthesis queue.
    if (prefetchInFlight.current) await prefetchInFlight.current.catch(() => {});
    let chapter = narration;
    let target = nextSentenceTarget(chapter, current);
    for (let count = 0; count < 3 && isCurrent(); count += 1) {
      let index = resolveNarrationTarget(chapter, target);
      if (index >= chapter.sentences.length) {
        const nextChapter = chapter.chapter.index + 1;
        if (chapter !== narration || nextChapter >= book.totalChapters || sleepTimerRef.current === -1) return;
        chapter = await loadNarration(book, nextChapter, narration.language);
        target = { chapterIndex: nextChapter, sentenceIndex: 0 };
        index = resolveNarrationTarget(chapter, target);
      }
      const item = chapter.sentences[index];
      if (!item || !isCurrent() || prefetchInFlight.current) return;
      const effectiveItemLang = chapter.language ?? chapter.detectedLanguage;
      const useLocalForItem = local && supportsLocalZipVoice(effectiveItemLang, item.text);
      const localVoiceId = useLocalForItem ? resolveLocalPlaybackVoice(cfg, effectiveItemLang, item.text) : cfg.localVoice;
      const preferredVoice = useLocalForItem ? localVoiceId : resolveSentenceVoice(cfg.edgeVoice, item.text, effectiveItemLang);
      const pending = readOfflineAudiobookSentence({
        bookId: book.id,
        chapterIndex: chapter.chapter.index,
        text: item.text,
        language: chapter.language,
        preferredVoice,
        sentenceIndex: item.index,
      }).then((hit) => {
        if (hit?.dataUrl) return hit.dataUrl;
        return useLocalForItem
          ? getLocalAudio(item.text, localVoiceId, resolveLocalPromptText(cfg, localVoiceId), localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current)).promise
          : fetchEdgeUrl(item.text, preferredVoice);
      });
      prefetchInFlight.current = pending;
      try {
        const url = await pending;
        if (count === 0 && isCurrent()) warmPreloadedAudio(url);
      } finally {
        if (prefetchInFlight.current === pending) prefetchInFlight.current = null;
      }
      target = nextSentenceTarget(chapter, item);
    }
  }, [fetchEdgeUrl, getLocalAudio, resolveLocalPromptText, warmPreloadedAudio]);

  const speakSentenceAt = useCallback(
    async function speak(
      targetBook: BookMeta,
      target: NarrationTarget,
      autoPlay = true,
      refresh = false,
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

      const previous = loadedRef.current;
      const sameChapter = previous?.bookId === targetBook.id && previous.chapter.index === chIdx && previous.language === language;
      let narration: NarrationChapter;
      let sentIdx: number;
      try {
        if (!sameChapter || refresh) {
          if (!sameChapter) {
            loadedRef.current = null;
            setLoaded(null);
            setSentenceIndex(0);
          }
          setStatus('loading');
          narration = await loadNarration(targetBook, chIdx, language);
        } else {
          narration = previous;
        }
        if (runTokenRef.current !== token) return interrupted;
        try {
          sentIdx = resolveNarrationTarget(narration, target);
        } catch (error) {
          if (!(error instanceof MissingNarrationTranslation) || narration !== previous) throw error;
          // The reader may have saved the next paragraph's translation while this clip played.
          narration = await loadNarration(targetBook, chIdx, language);
          if (runTokenRef.current !== token) return interrupted;
          sentIdx = resolveNarrationTarget(narration, target);
        }
      } catch (error) {
        if (runTokenRef.current !== token) return interrupted;
        syncListeningClock(true);
        setSentenceIndex(-1);
        setStatus('paused');
        const message = error instanceof MissingNarrationTranslation ? translate("本章译文尚未准备好") : translate("无法加载书籍正文。");
        onToast(message);
        return { error: message };
      }

      loadedRef.current = narration;
      setLoaded(narration);
      const list = narration.sentences;

      if (!autoPlay) {
        targetRef.current = list[sentIdx] ? sentenceTarget(narration, list[sentIdx]) : target;
        setSentenceIndex(sentIdx);
        syncListeningClock(true);
        setStatus('paused');
        return { status: 'paused' };
      }

      if (sentIdx >= list.length) {
        const last = list.at(-1);
        targetRef.current = last ? sentenceTarget(narration, last) : target;
        if (list.length > 0 && sleepTimerRef.current === -1) {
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
        syncListeningClock(true);
        setStatus('idle');
        const message = list.length === 0
          ? translate("该书没有可朗读的正文内容") : translate("全书已听完");
        onToast(message);
        return { error: message };
      }

      const item = list[Math.max(0, sentIdx)];
      if (!item) return { error: translate("该书没有可朗读的正文内容") };

      setSentenceIndex(item.index);
      const position = sentenceTarget(narration, item);
      targetRef.current = position;

      const cfg = settingsRef.current;
      const effectiveLanguage = language ?? narration.detectedLanguage ?? null;
      const voiceId = resolveSentenceVoice(cfg.edgeVoice, item.text, effectiveLanguage);

      const pauseWithError = (message: string) => {
        if (runTokenRef.current !== token) return;
        stopAllAudioHardware();
        if (syncListeningClock(true)) {
          stopForSleepTimer();
          return;
        }
        setStatus('paused');
        onToast(message);
      };

      const savedLocal = cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLanguage, item.text);
      // A downloaded desktop pack can still play. The phone itself does not synthesize.
      const useLocalZipVoice = savedLocal && !isHandheldDevice();
      const localVoiceId = savedLocal ? resolveLocalPlaybackVoice(cfg, effectiveLanguage, item.text) : cfg.localVoice;
      const preferredVoice = savedLocal ? localVoiceId : voiceId;
      const offlineHit = await readOfflineAudiobookSentence({
        bookId: targetBook.id,
        chapterIndex: chIdx,
        text: item.text,
        language,
        preferredVoice,
        sentenceIndex: item.index,
      });
      if (runTokenRef.current !== token) return interrupted;

      if (!offlineHit && useLocalZipVoice && !localTtsReadyRef.current) {
        const error = translate("请先在「我的 → 设置 → 语音朗读」下载离线语音");
        pauseWithError(error);
        return { error };
      }
      usingLocalAudioRef.current = Boolean(offlineHit) || useLocalZipVoice;

      if (usesIosAudiobook) {
        setStatus('loading');
        const session = nextIosAudiobookSession();
        nativeSession.current = session;
        nativeDetectedLanguage.current = narration.detectedLanguage ?? null;
        nativeVoice.current = iosAudiobookSourceKey(cfg, language, localTtsVariantRef.current, narration.detectedLanguage);
        nativeSnapshots.current.set(session, { revision: 0, savedListeningSeconds: 0 });
        if (nativeSnapshots.current.size > 8) {
          const oldest = nativeSnapshots.current.keys().next().value;
          if (oldest !== undefined) nativeSnapshots.current.delete(oldest);
        }
        try {
          await startIosAudiobook(session, targetBook, cfg, { ...position, sentenceIndex: item.index },
            sleepTimerRef.current, nativeRemaining.current, language, localTtsVariantRef.current, narration.detectedLanguage);
          return nativeSession.current === session ? { status: 'playing' } : interrupted;
        } catch (err) {
          if (nativeSession.current !== session) return interrupted;
          nativeSession.current = null;
          const error = localizeNativeError(err) || (cfg.engine === 'local_zipvoice'
            ? translate("本地离线语音播放失败，已暂停")
            : translate("微软在线语音播放失败，已暂停"));
          pauseWithError(error);
          return { error };
        }
      }

      try {
        let audioUrl: string;
        if (offlineHit?.dataUrl) {
          audioUrl = offlineHit.dataUrl;
        } else {
          const cachedAudio = useLocalZipVoice
            ? getLocalAudio(item.text, localVoiceId, resolveLocalPromptText(cfg, localVoiceId), localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current))
            : getEdgeAudio(item.text, voiceId);
          if (!cachedAudio.ready) setStatus('loading');
          audioUrl = cachedAudio.ready ?? await cachedAudio.promise;
        }
        if (runTokenRef.current !== token) return interrupted;

        // Always read the latest desired rate in case the user adjusted speed while loading.
        const liveRate = Math.min(settingsRef.current.rate, maxAudiobookRate);
        // Reuse the pre-decoded Audio element when it matches this clip to eliminate inter-sentence decode gaps.
        let audio: HTMLAudioElement;
        if (preloadedAudioRef.current?.url === audioUrl) {
          audio = preloadedAudioRef.current.audio;
          preloadedAudioRef.current = null;
          audio.currentTime = 0;
        } else {
          clearPreloadedAudio();
          audio = new Audio();
          audio.src = audioUrl;
        }
        audioElRef.current = audio;
        audioSourceKeyRef.current = iosAudiobookSourceKey(cfg, language, localTtsVariantRef.current, narration.detectedLanguage);
        let hasPrefetched = false;
        applyLivePlaybackRate(audio, liveRate);
        audio.onplaying = () => {
          if (runTokenRef.current === token) {
            applyLivePlaybackRate(audio, settingsRef.current.rate);
            clock.start();
            if (!hasPrefetched) {
              hasPrefetched = true;
              onUpdateBookProgress(targetBook, chIdx, item.blockIndex);
              void prefetchAudio(narration, targetBook, item, token).catch(() => {});
            }
          }
        };
        audio.onwaiting = audio.onpause = () => {
          if (runTokenRef.current === token) clock.pause();
        };
        audio.volume = clock.volume;
        audio.onended = () => {
          if (runTokenRef.current !== token) return;
          const next = nextSentenceTarget(narration, item);
          const pauseMs = settingsRef.current.sentencePauseMs ?? 0;
          if (pauseMs > 0) {
            sentencePauseTimerRef.current = window.setTimeout(() => {
              sentencePauseTimerRef.current = null;
              if (runTokenRef.current === token) {
                void speak(targetBook, next);
              }
            }, pauseMs);
          } else {
            void speak(targetBook, next);
          }
        };
        audio.onerror = () => {
          pauseWithError(useLocalZipVoice
            ? translate("本地离线语音播放失败，已暂停")
            : translate("微软在线语音播放失败，已暂停"));
        };
        await audio.play();
        if (runTokenRef.current !== token) return interrupted;
        applyLivePlaybackRate(audio, settingsRef.current.rate);
        setStatus('playing');
        return { status: 'playing' };
      } catch (err) {
        if (runTokenRef.current !== token) return interrupted;
        const error = useLocalZipVoice
          ? translate("本地离线语音暂不可用，已暂停：{value1}", { value1: localizeNativeError(err).slice(0, 100) })
          : translate("微软在线语音暂不可用，已暂停：{value1}", { value1: localizeNativeError(err).slice(0, 100) });
        pauseWithError(error);
        return { error };
      }
    },
    [
      applyLivePlaybackRate,
      clearPreloadedAudio,
      clock,
      closeNative,
      getEdgeAudio,
      getLocalAudio,
      onToast,
      onUpdateBookProgress,
      prefetchAudio,
      resolveLocalPromptText,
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
    const clearIdleAudioCache = () => {
      if (statusRef.current === 'playing' || statusRef.current === 'loading') return;
      const cache = prefetchCacheRef.current;
      for (const entry of cache.values()) {
        if (entry.ready?.startsWith('blob:')) {
          URL.revokeObjectURL(entry.ready);
        }
      }
      cache.clear();
      if (preloadedAudioRef.current) {
        const { audio } = preloadedAudioRef.current;
        preloadedAudioRef.current = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && AUDIO_CACHE_LIMIT <= 16) {
        clearIdleAudioCache();
      }
    };
    window.addEventListener('plip:memory-pressure', clearIdleAudioCache);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('plip:memory-pressure', clearIdleAudioCache);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    return () => {
      // The native iOS player owns the background session across WebView
      // reloads. Only user playback commands should close it.
      languageRequest.current++;
      stopAllAudioHardware();
      syncListeningClock(true);
    };
  }, [stopAllAudioHardware, syncListeningClock]);

  const openBookForListening = useCallback(
    async (
      targetBook: BookMeta,
      options?: { chapterIndex?: number; blockIndex?: number; textOffset?: number; autoPlay?: boolean; translationLanguage?: TranslationLanguage | null }
    ): Promise<AudioCommandResult> => {
      const request = ++languageRequest.current;
      const hasNoNarration = targetBook.totalChapters <= 0 || COMIC_FORMATS.has(targetBook.format) ||
        Boolean(await getComicPageBlocks(targetBook));
      if (request !== languageRequest.current) return { error: translate("播放请求已中断。") };
      if (hasNoNarration) {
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
      translationLanguageRef.current = options?.translationLanguage ?? null;
      setTranslationLanguage(translationLanguageRef.current);
      return speakSentenceAt(targetBook, {
        chapterIndex, sentenceIndex: 0, blockIndex, textOffset: options?.textOffset,
      }, options?.autoPlay, true);
    },
    [onToast, speakSentenceAt]
  );

  const switchNarrationLanguage = useCallback(async (language: TranslationLanguage | null) => {
    const currentBook = bookRef.current;
    const request = ++languageRequest.current;
    if (!currentBook || language === translationLanguageRef.current) return;
    const isCurrent = () => request === languageRequest.current && bookRef.current?.id === currentBook.id;
    let position = targetRef.current;
    if (language) {
      try {
        let narration = await loadNarration(currentBook, position.chapterIndex, language);
        while (isCurrent() && narration.chapter.index !== targetRef.current.chapterIndex) {
          narration = await loadNarration(currentBook, targetRef.current.chapterIndex, language);
        }
        if (!isCurrent()) return;
        position = targetRef.current;
        resolveNarrationTarget(narration, { chapterIndex: position.chapterIndex, sentenceIndex: 0, blockIndex: position.blockIndex });
      } catch {
        if (isCurrent()) onToast(translate("本章译文尚未准备好"));
        return;
      }
    }
    if (!isCurrent()) return;
    await openBookForListening(currentBook, {
      chapterIndex: position.chapterIndex, blockIndex: position.blockIndex, translationLanguage: language,
      autoPlay: statusRef.current === 'playing' || statusRef.current === 'loading',
    });
  }, [onToast, openBookForListening]);

  const pause = useCallback(() => {
    sendNative('pause');
    if (audioElRef.current && !audioElRef.current.ended && statusRef.current === 'playing') {
      audioElRef.current.pause();
      clock.pause();
    } else {
      stopAllAudioHardware();
    }
    if (syncListeningClock(true)) {
      stopForSleepTimer();
      return;
    }
    setStatus('paused');
  }, [clock, sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]);

  const play = useCallback(async (): Promise<AudioCommandResult> => {
    if (!bookRef.current) {
      return { error: translate("请先选择要朗读的书籍。") };
    }
    const sourceKey = iosAudiobookSourceKey(
      settingsRef.current,
      translationLanguageRef.current,
      localTtsVariantRef.current,
      nativeSession.current !== null ? nativeDetectedLanguage.current : loadedRef.current?.detectedLanguage,
    );
    if (nativeVoice.current === sourceKey && sendNative('play')) {
      return { status: 'playing' };
    }
    const pausedAudio = audioElRef.current;
    if (pausedAudio && !pausedAudio.ended && audioSourceKeyRef.current === sourceKey) {
      const cfg = settingsRef.current;
      applyLivePlaybackRate(pausedAudio, cfg.rate);
      pausedAudio.volume = clock.volume;
      try {
        await pausedAudio.play();
        setStatus('playing');
        return { status: 'playing' };
      } catch {
        // Fall back to a fresh synthesis/playback if the browser invalidated the paused element.
      }
    }
    return speakSentenceAt(bookRef.current, targetRef.current, true, Boolean(translationLanguageRef.current));
  }, [applyLivePlaybackRate, clock, sendNative, setStatus, speakSentenceAt]);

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
      if (!targetBook || narration?.chapter.index !== targetRef.current.chapterIndex || !narration.sentences.length) return;
      const clamped = Math.max(0, Math.min(narration.sentences.length - 1, idx));
      void speakSentenceAt(targetBook, sentenceTarget(narration, narration.sentences[clamped]), true, Boolean(narration.language));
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
      const narration = loadedRef.current;
      if (targetBook && narration?.chapter.index === chapterIndex && typeof sentenceIndex === 'number') {
        const current = narration.sentences[sentenceIndex];
        if (current) void speakSentenceAt(targetBook, nextSentenceTarget(narration, current));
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
      if (sendNative('rate', { rate: clamped })) return;
      if (statusRef.current === 'playing' && audioElRef.current && audioElRef.current.src) {
        // Instantly adjust the currently playing sentence without stalling or restarting it.
        applyLivePlaybackRate(audioElRef.current, clamped);
      }
    },
    [applyLivePlaybackRate, onUpdateTtsSettings, sendNative]
  );

  const setEdgeVoice = useCallback(
    (voiceId: string) => {
      onUpdateTtsSettings({ edgeVoice: voiceId });
      settingsRef.current = { ...settingsRef.current, edgeVoice: voiceId };
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [onUpdateTtsSettings, play]
  );

  const setLocalVoice = useCallback(
    (voiceId: string) => {
      const patch: Partial<TtsSettings> = isEnglishLocalVoice(voiceId)
        ? (isCustomLocalVoice(settingsRef.current.localVoice)
            ? { localVoice: 'gentle-female', localEnglishVoice: voiceId }
            : { localEnglishVoice: voiceId })
        : { localVoice: voiceId };
      onUpdateTtsSettings(patch);
      settingsRef.current = { ...settingsRef.current, ...patch };
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [onUpdateTtsSettings, play]
  );

  const setEngine = useCallback(
    (engine: TtsEngine) => {
      if (isHandheldDevice()) return;
      if (engine === 'local_zipvoice' && !localTtsReadyRef.current) {
        onToast(translate("请先在「我的 → 设置 → 语音朗读」下载离线语音"));
        return;
      }
      onUpdateTtsSettings({ engine });
      settingsRef.current = { ...settingsRef.current, engine };
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [onToast, onUpdateTtsSettings, play]
  );

  const previewEdgeVoice = useCallback(
    async (voiceId: string, lang: EdgeVoiceLang = 'zh') => {
      stopAllAudioHardware();
      sendNative('pause');
      if (syncListeningClock(true)) stopForSleepTimer();
      const token = runTokenRef.current;
      if (statusRef.current === 'playing' || statusRef.current === 'loading') setStatus('paused');
      const samples: Record<EdgeVoiceLang, string> = {
        zh: '真正的阅读是一场跨越时间与空间的深度对话，欢迎使用 Plip。',
        en: 'Reading deeply opens a quiet door into another world of ideas and calm reflection.',
        ja: '深く読むことは、新しい世界へと続く静かな扉を開きます。Plip へようこそ。',
        ko: '깊이 있는 독서는 새로운 세계로 향하는 조용한 문을 열어 줍니다. Plip에 오신 것을 환영합니다.',
        fr: 'La lecture ouvre une porte tranquille vers un autre monde d’idées et de réflexion. Bienvenue sur Plip.',
        de: 'Tiefes Lesen öffnet eine ruhige Tür in eine andere Welt voller Gedanken. Willkommen bei Plip.',
        es: 'Leer con calma abre una puerta tranquila hacia otro mundo de ideas. Bienvenido a Plip.',
      };
      const sample = samples[lang] ?? samples.zh;
      try {
        onToast(translate("正在播放主播试听..."));
        const url = await fetchEdgeUrl(sample, voiceId);
        if (runTokenRef.current !== token) return;
        const preview = new Audio();
        previewAudioRef.current = preview;
        preview.src = url;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
        preview.onplaying = () => {
          if (runTokenRef.current === token) {
            applyLivePlaybackRate(preview, settingsRef.current.rate);
          }
        };
        await preview.play();
        if (runTokenRef.current !== token) return;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
      } catch (err) {
        if (runTokenRef.current !== token) return;
        onToast(translate("试听失败：{message}", { message: localizeNativeError(err) }));
      }
    },
    [fetchEdgeUrl, onToast, sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]
  );

  const installLocalVoicePack = useCallback(async () => {
    try {
      const status = await speechModelDownload.install();
      if (status.ready) onToast(translate("离线语音已下载好"));
    } catch (err) {
      onToast(translate("离线语音下载失败：{message}", { message: localizeNativeError(err) }));
    }
  }, [onToast]);

  const removeLocalVoicePack = useCallback(async () => {
    if (usingLocalAudioRef.current || (nativeSession.current !== null && nativeVoice.current?.startsWith('local:'))) {
      closeNative();
      pause();
    }
    const cache = prefetchCacheRef.current;
    for (const [key, entry] of cache.entries()) {
      if (key.startsWith('local|')) {
        if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
        cache.delete(key);
      }
    }
    await speechModelDownload.remove();
  }, [closeNative, pause]);

  const importLocalVoicePrompt = useCallback(async () => {
    try {
      const fileName = await pickAndImportLocalVoicePrompt();
      if (!fileName) return;
      for (const [key, entry] of prefetchCacheRef.current.entries()) {
        if (key.startsWith('local|["custom",')) {
          if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
          prefetchCacheRef.current.delete(key);
        }
      }
      onUpdateTtsSettings({ localVoice: 'custom', localPromptName: fileName });
      settingsRef.current = { ...settingsRef.current, localVoice: 'custom', localPromptName: fileName };
      await speechModelDownload.refresh();
      onToast(translate("已导入参考音频：{name}", { name: fileName }));
    } catch (err) {
      onToast(translate("导入参考音频失败：{message}", { message: localizeNativeError(err) }));
    }
  }, [onToast, onUpdateTtsSettings]);

  const previewLocalVoice = useCallback(
    async (voiceId: string, lang: 'zh' | 'en' = 'zh') => {
      stopAllAudioHardware();
      usingLocalAudioRef.current = true;
      sendNative('pause');
      if (syncListeningClock(true)) stopForSleepTimer();
      const token = runTokenRef.current;
      if (statusRef.current === 'playing' || statusRef.current === 'loading') setStatus('paused');
      const sample =
        lang === 'en'
          ? 'Reading deeply opens a quiet door into another world of ideas and calm reflection.'
          : '真正的阅读是一场跨越时间与空间的深度对话，欢迎使用 Plip 本地离线语音。';
      try {
        onToast(translate("正在准备离线试听..."));
        const url = await getLocalAudio(
          sample,
          voiceId,
          resolveLocalPromptText(settingsRef.current, voiceId),
        ).promise;
        if (runTokenRef.current !== token) return;
        const preview = new Audio();
        previewAudioRef.current = preview;
        preview.src = url;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
        preview.onplaying = () => {
          if (runTokenRef.current === token) {
            applyLivePlaybackRate(preview, settingsRef.current.rate);
          }
        };
        await preview.play();
        if (runTokenRef.current !== token) return;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
      } catch (err) {
        if (runTokenRef.current !== token) return;
        onToast(translate("试听失败：{message}", { message: localizeNativeError(err) }));
      }
    },
    [getLocalAudio, onToast, resolveLocalPromptText, sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]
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

  const currentSentence = nativeSentence ?? (loaded?.chapter.index === chapterIndex ? sentences[sentenceIndex] ?? null : null);

  return {
    book,
    currentChapter,
    chapterIndex,
    sentences,
    sentenceIndex,
    currentSentence,
    translationLanguage,
    effectiveLanguage: translationLanguage ?? loaded?.detectedLanguage ?? null,
    rate,
    elapsedChapterSec,
    totalChapterSec,
    status,
    edgeStatus,
    localTtsStatus,
    localTtsProgress,
    localTtsError,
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
    setLocalVoice,
    setEngine,
    previewEdgeVoice,
    installLocalVoicePack,
    removeLocalVoicePack,
    importLocalVoicePrompt,
    previewLocalVoice,
    setSleepTimer,
  };
}
