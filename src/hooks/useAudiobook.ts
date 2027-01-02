import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../lib/i18n';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  localTtsQualitySteps,
  type BookMeta,
  type EdgeTtsStatus,
  type LocalTtsModelVariant,
  type TtsSettings,
} from '../types/book';
import { getComicPageBlocks } from '../lib/storage/db';
import { COMIC_FORMATS } from '../lib/parsers/bookFormats';
import type { TranslationLanguage } from '../lib/ai/translationTypes';
import {
  beginNativeBackgroundActivity,
  endNativeBackgroundActivity,
  getEdgeTtsStatus,
  isAndroidRuntime,
  isTauriApp,
  synthesizeEdgeAudio,
  synthesizeLocalAudio,
} from '../lib/native/tauriBridge';
import { resolveSentenceVoice, supportsLocalZipVoice } from '../lib/audio/edgeVoices';
import {
  claimGlobalPlayback,
  releaseGlobalPlayback,
} from '../lib/audio/globalPlaybackCoordinator';
import { resolveLocalPlaybackVoice } from '../lib/audio/localVoices';
import { PlaybackClock } from '../lib/audio/playbackClock';
import { estimateSentenceDurationSec } from '../lib/audio/narrationSegments';
import { speechModelDownload } from './useOfflineModelDownload';
import { localModelCoordinator, normalizeLocalTtsVariant } from '../lib/native/localModelResourceGuard';
import {
  controlIosAudiobook,
  iosAudiobookSourceKey,
  maxAudiobookRate,
  nextIosAudiobookSession,
  startIosAudiobook,
  usesIosAudiobook,
} from '../lib/audio/iosAudiobook';
import {
  canRequestDesktopLiveTts,
  DesktopLiveTtsError,
  requestDesktopLiveTts,
} from '../lib/media/liveDesktopTts';
import {
  DEVICE_BUS_RECONNECTED_EVENT,
  useHasLiveTtsDesktop,
} from '../lib/media/deviceEventBus';
import { readOfflineAudiobookSentence } from '../lib/audio/offlineAudiobook';
import { isHandheldDevice } from '../lib/mobilePerf';
import {
  buildChapterSentences,
  EMPTY_SENTENCES,
  findMatchingLocalPackId,
  loadNarration,
  MissingNarrationTranslation,
  nextSentenceTarget,
  offlineSentenceCacheKey,
  resolveNarrationTarget,
  sentenceTarget,
  UNKNOWN_LOCAL_TTS,
  type AudioCommandResult,
  type AudioPlaybackStatus,
  type CachedAudio,
  type NarrationChapter,
  type NarrationTarget,
  type SleepTimerOption,
  type SyncedSentence,
} from './audiobookHelpers';
import { useAudiobookRemotePacks } from './useAudiobookRemotePacks';
import { useAudiobookIosBridge, type NativeSnapshotState } from './useAudiobookIosBridge';
import { useAudiobookVoiceSettings } from './useAudiobookVoiceSettings';

export {
  buildChapterSentences,
  type AudioCommandResult,
  type AudioPlaybackStatus,
  type SleepTimerOption,
  type SyncedSentence,
};

// Mobile WebViews are killed aggressively under memory pressure; keep fewer
// decoded sentence clips around there.
const AUDIO_CACHE_LIMIT =
  typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ? 16 : 36;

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
  const localTtsStatusRef = useRef(localTtsStatus);
  localTtsStatusRef.current = localTtsStatus;
  const localTtsReadyRef = useRef(false);
  localTtsReadyRef.current = localTtsStatus.ready;
  const effectiveLocalVariant: LocalTtsModelVariant = isHandheldDevice()
    ? (ttsSettings.localModelVariant ?? 'fp32')
    : (localTtsStatus.modelVariant ?? ttsSettings.localModelVariant ?? 'fp32');
  const localTtsVariantRef = useRef<LocalTtsModelVariant>(effectiveLocalVariant);
  localTtsVariantRef.current = effectiveLocalVariant;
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

  const liveDesktopTtsAvailable = useHasLiveTtsDesktop();
  const liveDesktopTtsCooldownUntilRef = useRef(0);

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
  const usingLocalZipVoiceSynthRef = useRef(false);
  const previewLocalActiveRef = useRef(false);
  const syncLocalAudiobookWorkloadRef = useRef<(active: boolean) => void>(() => {});
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const prefetchCacheRef = useRef(new Map<string, CachedAudio>());
  const prefetchInFlight = useRef<Promise<string> | null>(null);
  const {
    localPacksRef,
    chapterPullInFlightRef,
    ensureRemoteChapterPackRef,
    getLocalPacksForBook,
    ensureRemoteChapterPack,
  } = useAudiobookRemotePacks({
    bookId: book?.id,
    bookRef,
    prefetchCacheRef,
  });
  const nativeSession = useRef<number | null>(null);
  const nativeVoice = useRef<string | undefined>(undefined);
  const nativeDetectedLanguage = useRef<string | null>(null);
  const nativeSnapshots = useRef(new Map<number, NativeSnapshotState>());
  const nativeRemaining = useRef<number | undefined>(undefined);
  const nativeCallbacks = useRef({ onToast, onUpdateBookProgress });
  nativeCallbacks.current = { onToast, onUpdateBookProgress };
  const pauseFromCoordinatorRef = useRef<() => void>(() => {});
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

  useAudiobookIosBridge({
    liveDesktopTtsAvailable,
    liveDesktopTtsCooldownUntilRef,
    sentencePauseMs: ttsSettings.sentencePauseMs,
    sendNative,
    setStatus,
    settingsRef,
    listeningActivityRef,
    bookRef,
    loadedRef,
    translationLanguageRef,
    targetRef,
    sleepTimerRef,
    localTtsVariantRef,
    localPacksRef,
    ensureRemoteChapterPackRef,
    nativeSession,
    nativeVoice,
    nativeDetectedLanguage,
    nativeSnapshots,
    nativeRemaining,
    nativeCallbacks,
    pauseFromCoordinatorRef,
    setBook,
    setLoaded,
    setNativeSentence,
    setChapterIndex,
    setSentenceIndex,
    setTranslationLanguage,
    setSleepTimerState,
    setSleepRemainingSec,
  });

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

  const stopPreviewAudioOnly = useCallback(() => {
    runTokenRef.current++;
    previewLocalActiveRef.current = false;
    if (previewAudioRef.current) {
      const preview = previewAudioRef.current;
      previewAudioRef.current = null;
      preview.onplaying = preview.onended = preview.onerror = null;
      preview.pause();
      preview.src = '';
    }
    syncLocalAudiobookWorkloadRef.current(false);
    releaseGlobalPlayback('tts-preview');
  }, []);

  const stopAllAudioHardware = useCallback(() => {
    runTokenRef.current++;
    if (sentencePauseTimerRef.current !== null) {
      window.clearTimeout(sentencePauseTimerRef.current);
      sentencePauseTimerRef.current = null;
    }
    usingLocalAudioRef.current = false;
    usingLocalZipVoiceSynthRef.current = false;
    previewLocalActiveRef.current = false;
    localModelCoordinator.unregisterWorkload('live-audiobook');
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
      const preview = previewAudioRef.current;
      previewAudioRef.current = null;
      preview.onplaying = preview.onended = preview.onerror = null;
      preview.pause();
      preview.src = '';
    }
    releaseGlobalPlayback('tts-preview');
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
        if (isTauriApp()) {
          // Rust `edge_tts::synthesize_native` already retries once with backoff;
          // avoid a redundant second JS retry loop that doubles error stalls.
          return synthesizeEdgeAudio(text, voice, 1.0);
        }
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

  const getLiveDesktopAudio = useCallback(
    (
      text: string,
      localVoiceId: string,
      modelVariant: LocalTtsModelVariant,
      customPromptText: string | undefined,
      numSteps: number | undefined,
      fallbackEdgeVoiceId: string,
    ): CachedAudio => {
      const normalizedVariant: 'fp32' | 'qwen3' = modelVariant === 'qwen3' ? 'qwen3' : 'fp32';
      const effectiveSteps = normalizedVariant === 'qwen3' ? undefined : numSteps;
      const effectivePrompt = normalizedVariant === 'qwen3' ? undefined : customPromptText;
      const key = `live_desktop|${normalizedVariant}|${localVoiceId}|${effectivePrompt ?? ''}|${effectiveSteps ?? ''}\0${text}`;
      return cacheAudioPromise(key, async () => {
        if (Date.now() < liveDesktopTtsCooldownUntilRef.current || !canRequestDesktopLiveTts()) {
          prefetchCacheRef.current.delete(key);
          return getEdgeAudio(text, fallbackEdgeVoiceId).promise;
        }
        try {
          const res = await requestDesktopLiveTts({
            text,
            voice: localVoiceId,
            modelVariant: normalizedVariant,
            customPromptText: effectivePrompt,
            numSteps: effectiveSteps,
          });
          return res.dataUrl;
        } catch (err) {
          if (
            err instanceof DesktopLiveTtsError
            && (err.code === 'model_not_ready' || err.code === 'unsupported' || err.code === 'offline')
          ) {
            liveDesktopTtsCooldownUntilRef.current = Date.now() + 25_000;
          }
          // Evict fallback entry from the live-desktop key so future retries can
          // hit desktop once it recovers, while the Edge clip remains cached under `edge|...`.
          prefetchCacheRef.current.delete(key);
          return getEdgeAudio(text, fallbackEdgeVoiceId).promise;
        }
      });
    },
    [cacheAudioPromise, getEdgeAudio]
  );

  const resolveOfflineSentenceUrl = useCallback(
    async (
      packId: string,
      bookId: string,
      chapterIdx: number,
      text: string,
      language: TranslationLanguage | null,
      preferredVoice: string,
      sentenceIdx: number,
      preferredEngine?: string,
      preferredQuality?: string,
    ): Promise<string | null> => {
      const key = offlineSentenceCacheKey(packId, chapterIdx, sentenceIdx, text);
      const cache = prefetchCacheRef.current;
      const existing = cache.get(key);
      if (existing) {
        cache.delete(key);
        cache.set(key, existing);
        if (existing.ready) return existing.ready;
        try {
          return await existing.promise;
        } catch {
          return null;
        }
      }
      const entry = cacheAudioPromise(key, async () => {
        const hit = await readOfflineAudiobookSentence({
          bookId,
          chapterIndex: chapterIdx,
          text,
          language,
          preferredVoice,
          preferredEngine,
          preferredQuality,
          preferredPackId: packId,
          sentenceIndex: sentenceIdx,
        });
        if (!hit?.dataUrl) throw new Error('offline_audiobook_miss');
        return hit.dataUrl;
      });
      try {
        return await entry.promise;
      } catch {
        return null;
      }
    },
    [cacheAudioPromise],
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
    const isCurrent = () => runTokenRef.current === token &&
      iosAudiobookSourceKey(settingsRef.current, narration.language, localTtsVariantRef.current, narration.detectedLanguage) === source;

    const packsOrPromise = getLocalPacksForBook(book.id);
    const localPacks = Array.isArray(packsOrPromise) ? packsOrPromise : await packsOrPromise;
    if (!isCurrent()) return;

    interface LookaheadItem {
      chapter: NarrationChapter;
      item: SyncedSentence;
      useLocalForItem: boolean;
      useLiveDesktopForItem: boolean;
      localVoiceId: string;
      edgeVoiceId: string;
      preferredVoice: string;
      preferredEngine: string;
      preferredQuality?: string;
      matchedPackId: string | null;
    }

    const upcoming: LookaheadItem[] = [];
    let chapter = narration;
    let target = nextSentenceTarget(chapter, current);
    for (let count = 0; count < 3 && isCurrent(); count += 1) {
      let index = resolveNarrationTarget(chapter, target);
      if (index >= chapter.sentences.length) {
        const nextChapter = chapter.chapter.index + 1;
        if (chapter !== narration || nextChapter >= book.totalChapters || sleepTimerRef.current === -1) break;
        chapter = await loadNarration(book, nextChapter, narration.language);
        if (!isCurrent()) return;
        target = { chapterIndex: nextChapter, sentenceIndex: 0 };
        index = resolveNarrationTarget(chapter, target);
      }
      const item = chapter.sentences[index];
      if (!item) break;
      const effectiveItemLang = chapter.language ?? chapter.detectedLanguage;
      const savedLocalForItem = cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveItemLang, item.text, localTtsVariantRef.current);
      const useLocalForItem = savedLocalForItem && !isHandheldDevice();
      const useLiveDesktopForItem =
        savedLocalForItem
        && isHandheldDevice()
        && canRequestDesktopLiveTts()
        && Date.now() >= liveDesktopTtsCooldownUntilRef.current;
      const localVoiceId = savedLocalForItem ? resolveLocalPlaybackVoice(cfg, effectiveItemLang, item.text, localTtsVariantRef.current) : cfg.localVoice;
      const edgeVoiceId = resolveSentenceVoice(cfg.edgeVoice, item.text, effectiveItemLang);
      const preferredVoice = savedLocalForItem ? localVoiceId : edgeVoiceId;
      const preferredEngine = savedLocalForItem ? 'local_zipvoice' : 'edge';
      const preferredQuality = savedLocalForItem ? cfg.localQuality : undefined;
      const matchedPackId = localPacks.length > 0
        ? findMatchingLocalPackId(
            localPacks,
            chapter.chapter.index,
            chapter.language,
            preferredVoice,
            preferredEngine,
            preferredQuality,
          )
        : null;
      if (!matchedPackId && isTauriApp() && chapter.chapter.index !== narration.chapter.index) {
        // Speculatively pull the next generated chapter in the background so
        // chapter transitions reuse the offline pack without re-running TTS.
        void ensureRemoteChapterPack(
          book.id,
          chapter.chapter.index,
          chapter.language,
          preferredVoice,
          localPacks,
          preferredEngine,
          preferredQuality,
        ).catch(() => {});
      }
      upcoming.push({
        chapter,
        item,
        useLocalForItem,
        useLiveDesktopForItem,
        localVoiceId,
        edgeVoiceId,
        preferredVoice,
        preferredEngine,
        preferredQuality,
        matchedPackId,
      });
      target = nextSentenceTarget(chapter, item);
    }

    if (!upcoming.length || !isCurrent()) return;

    const desktopAudiobookBuilding = localModelCoordinator.hasActiveWorkloadPrefix('desktop-audiobook:');
    const hasPullInFlightForChapter = (chIndex: number) => {
      const suffix = `:${chIndex}`;
      for (const key of chapterPullInFlightRef.current.keys()) {
        if (key.endsWith(suffix)) return true;
      }
      return false;
    };

    const needsSerialLocalSynth = upcoming.some(
      (entry) => (entry.useLocalForItem || entry.useLiveDesktopForItem) && !entry.matchedPackId && !desktopAudiobookBuilding,
    );

    const resolveEntryUrl = async (entry: LookaheadItem): Promise<string | null> => {
      if (entry.matchedPackId) {
        const offlineUrl = await resolveOfflineSentenceUrl(
          entry.matchedPackId,
          book.id,
          entry.chapter.chapter.index,
          entry.item.text,
          entry.chapter.language,
          entry.preferredVoice,
          entry.item.index,
          entry.preferredEngine,
          entry.preferredQuality,
        );
        if (offlineUrl) return offlineUrl;
      }
      // If this chapter's offline pack is currently downloading from desktop/cloud,
      // or desktop is actively running ZipVoice background synthesis for a pack,
      // skip speculative live TTS lookahead to avoid duplicate model work.
      if (hasPullInFlightForChapter(entry.chapter.chapter.index)) return null;
      if (entry.useLocalForItem && desktopAudiobookBuilding) return null;
      if (entry.useLocalForItem) {
        return getLocalAudio(
          entry.item.text,
          entry.localVoiceId,
          resolveLocalPromptText(cfg, entry.localVoiceId),
          localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current),
        ).promise;
      }
      if (entry.useLiveDesktopForItem) {
        return getLiveDesktopAudio(
          entry.item.text,
          entry.localVoiceId,
          localTtsVariantRef.current,
          resolveLocalPromptText(cfg, entry.localVoiceId),
          localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current),
          entry.edgeVoiceId,
        ).promise;
      }
      return fetchEdgeUrl(entry.item.text, entry.edgeVoiceId);
    };

    if (!needsSerialLocalSynth) {
      // Parallelize online Edge TTS (and offline pack) lookahead prefetches via Promise.all.
      await Promise.all(
        upcoming.map(async (entry, idx) => {
          try {
            const url = await resolveEntryUrl(entry);
            if (url && idx === 0 && isCurrent()) warmPreloadedAudio(url);
          } catch {
            // Best-effort speculative prefetch.
          }
        }),
      );
      return;
    }

    // Keep local ZipVoice synthesis strictly serial so lookahead never queues
    // multiple competing ONNX inference passes behind the active clip.
    if (prefetchInFlight.current) await prefetchInFlight.current.catch(() => {});
    for (let idx = 0; idx < upcoming.length && isCurrent(); idx += 1) {
      if (prefetchInFlight.current) return;
      const entry = upcoming[idx]!;
      if (entry.useLocalForItem && !entry.matchedPackId && desktopAudiobookBuilding) continue;
      const pending = resolveEntryUrl(entry).then((url) => url ?? '');
      prefetchInFlight.current = pending;
      try {
        const url = await pending;
        if (url && idx === 0 && isCurrent()) warmPreloadedAudio(url);
      } finally {
        if (prefetchInFlight.current === pending) prefetchInFlight.current = null;
      }
    }
  }, [
    ensureRemoteChapterPack,
    fetchEdgeUrl,
    getLiveDesktopAudio,
    getLocalAudio,
    getLocalPacksForBook,
    resolveLocalPromptText,
    resolveOfflineSentenceUrl,
    warmPreloadedAudio,
  ]);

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

      if (autoPlay) {
        claimGlobalPlayback({
          id: 'audiobook',
          stop: () => pauseFromCoordinatorRef.current(),
        });
      }

      if (!autoPlay) {
        targetRef.current = list[sentIdx] ? sentenceTarget(narration, list[sentIdx]) : target;
        setSentenceIndex(sentIdx);
        syncListeningClock(true);
        setStatus('paused');
        releaseGlobalPlayback('audiobook');
        return { status: 'paused' };
      }

      if (sentIdx >= list.length) {
        const last = list.at(-1);
        targetRef.current = last ? sentenceTarget(narration, last) : target;
        if (list.length > 0 && sleepTimerRef.current === -1) {
          syncListeningClock(true);
          setStatus('paused');
          releaseGlobalPlayback('audiobook');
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
        releaseGlobalPlayback('audiobook');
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
        releaseGlobalPlayback('audiobook');
        if (syncListeningClock(true)) {
          stopForSleepTimer();
          return;
        }
        setStatus('paused');
        onToast(message);
      };

      const savedLocal = cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLanguage, item.text, localTtsVariantRef.current);
      // A downloaded desktop pack can still play. The phone itself does not synthesize.
      const useLocalZipVoice = savedLocal && !isHandheldDevice();
      const localVoiceId = savedLocal ? resolveLocalPlaybackVoice(cfg, effectiveLanguage, item.text, localTtsVariantRef.current) : cfg.localVoice;
      const preferredVoice = savedLocal ? localVoiceId : voiceId;
      const preferredEngine = savedLocal ? 'local_zipvoice' : 'edge';
      const preferredQuality = savedLocal ? cfg.localQuality : undefined;

      const packsOrPromise = getLocalPacksForBook(targetBook.id);
      const localPacks = Array.isArray(packsOrPromise) ? packsOrPromise : await packsOrPromise;
      if (runTokenRef.current !== token) return interrupted;
      let matchedPackId = localPacks.length > 0
        ? findMatchingLocalPackId(localPacks, chIdx, language, preferredVoice, preferredEngine, preferredQuality)
        : null;

      if (!matchedPackId && isTauriApp()) {
        const pulledPackId = await ensureRemoteChapterPack(
          targetBook.id,
          chIdx,
          language,
          preferredVoice,
          localPacks,
          preferredEngine,
          preferredQuality,
        );
        if (runTokenRef.current !== token) return interrupted;
        if (pulledPackId) {
          matchedPackId = pulledPackId;
        }
      }

      let offlineDataUrl: string | null = null;
      if (matchedPackId && !usesIosAudiobook) {
        const cacheKey = offlineSentenceCacheKey(matchedPackId, chIdx, item.index, item.text);
        const cachedOffline = prefetchCacheRef.current.get(cacheKey);
        if (cachedOffline?.ready) {
          // Refresh LRU order synchronously with zero IPC.
          prefetchCacheRef.current.delete(cacheKey);
          prefetchCacheRef.current.set(cacheKey, cachedOffline);
          offlineDataUrl = cachedOffline.ready;
        } else {
          offlineDataUrl = await resolveOfflineSentenceUrl(
            matchedPackId,
            targetBook.id,
            chIdx,
            item.text,
            language,
            preferredVoice,
            item.index,
            preferredEngine,
            preferredQuality,
          );
          if (runTokenRef.current !== token) return interrupted;
        }
      }
      const hasOfflineAudio = usesIosAudiobook ? Boolean(matchedPackId) : Boolean(offlineDataUrl);

      if (!hasOfflineAudio && useLocalZipVoice && !localTtsReadyRef.current) {
        const error = translate("请先在「我的 → 设置 → 语音朗读」下载离线语音");
        pauseWithError(error);
        return { error };
      }
      const needsLocalZipVoiceSynth = !hasOfflineAudio && useLocalZipVoice;
      if (needsLocalZipVoiceSynth) {
        await localModelCoordinator.claim({
          kind: 'audiobook',
          variant: normalizeLocalTtsVariant(localTtsVariantRef.current),
          onToast,
        });
        if (runTokenRef.current !== token) return interrupted;
      }
      usingLocalAudioRef.current = hasOfflineAudio || useLocalZipVoice;
      usingLocalZipVoiceSynthRef.current = needsLocalZipVoiceSynth;
      syncLocalAudiobookWorkloadRef.current(needsLocalZipVoiceSynth);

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
          if (nativeSession.current === session && chIdx + 1 < targetBook.totalChapters) {
            // Prefetch the next generated chapter in the background while this
            // chapter plays natively on iOS so chapter transitions stay offline.
            const nextIdx = chIdx + 1;
            if (!findMatchingLocalPackId(localPacks, nextIdx, language, preferredVoice, preferredEngine, preferredQuality)) {
              void ensureRemoteChapterPack(
                targetBook.id,
                nextIdx,
                language,
                preferredVoice,
                localPacks,
                preferredEngine,
                preferredQuality,
              ).catch(() => {});
            }
          }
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
        if (offlineDataUrl) {
          audioUrl = offlineDataUrl;
        } else {
          const useLiveDesktopTts =
            savedLocal
            && isHandheldDevice()
            && canRequestDesktopLiveTts()
            && Date.now() >= liveDesktopTtsCooldownUntilRef.current;
          const cachedAudio = useLocalZipVoice
            ? getLocalAudio(item.text, localVoiceId, resolveLocalPromptText(cfg, localVoiceId), localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current))
            : useLiveDesktopTts
              ? getLiveDesktopAudio(
                  item.text,
                  localVoiceId,
                  localTtsVariantRef.current,
                  resolveLocalPromptText(cfg, localVoiceId),
                  localTtsQualitySteps(cfg.localQuality, localTtsVariantRef.current),
                  voiceId,
                )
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
      ensureRemoteChapterPack,
      getEdgeAudio,
      getLocalAudio,
      getLocalPacksForBook,
      onToast,
      onUpdateBookProgress,
      prefetchAudio,
      resolveLocalPromptText,
      resolveOfflineSentenceUrl,
      setStatus,
      stopAllAudioHardware,
      stopForSleepTimer,
      syncListeningClock,
    ]
  );

  // Keep a single heartbeat while narrating, including the loading gaps between sentences.
  const monitoringPlayback = !usesIosAudiobook && (status === 'playing' || status === 'loading');
  useEffect(() => {
    const onReconnected = () => {
      liveDesktopTtsCooldownUntilRef.current = 0;
    };
    window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, onReconnected);
    return () => {
      window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, onReconnected);
    };
  }, []);

  // Keep Android WebView & foreground service alive during audiobook narration
  // (including remote desktop TTS calls) so backgrounding never stops playback.
  useEffect(() => {
    if (!monitoringPlayback || !isAndroidRuntime()) return;
    let disposed = false;
    let token: number | null = null;
    void beginNativeBackgroundActivity(translate('后台听书'), { mediaPlayback: true })
      .then((acquired) => {
        if (disposed) {
          if (acquired != null) void endNativeBackgroundActivity(acquired);
          return;
        }
        token = acquired;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (token != null) {
        const release = token;
        token = null;
        void endNativeBackgroundActivity(release);
      }
    };
  }, [monitoringPlayback]);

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
      for (const entry of prefetchCacheRef.current.values()) {
        if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
      }
      prefetchCacheRef.current.clear();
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
    releaseGlobalPlayback('audiobook');
    previewLocalActiveRef.current = false;
    localModelCoordinator.unregisterWorkload('live-audiobook');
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

  pauseFromCoordinatorRef.current = pause;

  const pauseForResourceYield = useCallback(() => {
    releaseGlobalPlayback('audiobook');
    const wasActive = statusRef.current === 'playing' || statusRef.current === 'loading';
    sendNative('pause');
    stopAllAudioHardware();
    if (syncListeningClock(true)) {
      stopForSleepTimer();
      return;
    }
    if (wasActive) setStatus('paused');
  }, [sendNative, setStatus, stopAllAudioHardware, stopForSleepTimer, syncListeningClock]);

  syncLocalAudiobookWorkloadRef.current = (active: boolean) => {
    if (active) {
      localModelCoordinator.registerWorkload({
        id: 'live-audiobook',
        kind: 'audiobook',
        variant: normalizeLocalTtsVariant(localTtsVariantRef.current),
        pause: pauseForResourceYield,
      });
      return;
    }
    const stillActive = previewLocalActiveRef.current
      || ((statusRef.current === 'playing' || statusRef.current === 'loading') && usingLocalZipVoiceSynthRef.current);
    if (!stillActive) {
      localModelCoordinator.unregisterWorkload('live-audiobook');
    }
  };

  useEffect(() => {
    const active = previewLocalActiveRef.current
      || ((status === 'playing' || status === 'loading') && usingLocalZipVoiceSynthRef.current);
    syncLocalAudiobookWorkloadRef.current(active);
  }, [status, localTtsStatus.modelVariant]);

  useEffect(() => () => {
    localModelCoordinator.unregisterWorkload('live-audiobook');
    releaseGlobalPlayback('audiobook');
    releaseGlobalPlayback('tts-preview');
  }, []);

  const play = useCallback(async (): Promise<AudioCommandResult> => {
    if (!bookRef.current) {
      return { error: translate("请先选择要朗读的书籍。") };
    }
    claimGlobalPlayback({
      id: 'audiobook',
      stop: () => pauseFromCoordinatorRef.current(),
    });
    const sourceKey = iosAudiobookSourceKey(
      settingsRef.current,
      translationLanguageRef.current,
      localTtsVariantRef.current,
      nativeSession.current !== null ? nativeDetectedLanguage.current : loadedRef.current?.detectedLanguage,
    );
    const resumingLocalSynth = sourceKey.startsWith('local:') && usingLocalZipVoiceSynthRef.current;
    if (resumingLocalSynth) {
      await localModelCoordinator.claim({
        kind: 'audiobook',
        variant: normalizeLocalTtsVariant(localTtsVariantRef.current),
        onToast,
      });
    }
    if (nativeVoice.current === sourceKey && sendNative('play')) {
      syncLocalAudiobookWorkloadRef.current(resumingLocalSynth);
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
        syncLocalAudiobookWorkloadRef.current(resumingLocalSynth);
        return { status: 'playing' };
      } catch {
        // Fall back to a fresh synthesis/playback if the browser invalidated the paused element.
      }
    }
    return speakSentenceAt(bookRef.current, targetRef.current, true, Boolean(translationLanguageRef.current));
  }, [applyLivePlaybackRate, clock, onToast, sendNative, setStatus, speakSentenceAt]);

  const togglePlay = useCallback(async (): Promise<AudioCommandResult> => {
    if (statusRef.current === 'playing' || statusRef.current === 'loading') {
      pause();
      return { status: 'paused' };
    }
    return play();
  }, [pause, play]);

  const stop = useCallback(() => {
    releaseGlobalPlayback('audiobook');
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

  const {
    setRate,
    setEdgeVoice,
    setLocalVoice,
    setLocalQuality,
    setEngine,
    previewEdgeVoice,
    installLocalVoicePack,
    removeLocalVoicePack,
    importLocalVoicePrompt,
    previewLocalVoice,
    setSleepTimer,
  } = useAudiobookVoiceSettings({
    book,
    currentChapterTitle: currentChapter?.title,
    status,
    bookRef,
    targetRef,
    statusRef,
    settingsRef,
    runTokenRef,
    audioElRef,
    previewAudioRef,
    prefetchCacheRef,
    usingLocalAudioRef,
    previewLocalActiveRef,
    syncLocalAudiobookWorkloadRef,
    localTtsStatusRef,
    localTtsReadyRef,
    localTtsVariantRef,
    liveDesktopTtsCooldownUntilRef,
    nativeSession,
    nativeVoice,
    nativeRemaining,
    sleepTimerRef,
    clock,
    onUpdateTtsSettings,
    onToast,
    setStatus,
    setSleepTimerState,
    setSleepRemainingSec,
    sendNative,
    closeNative,
    applyLivePlaybackRate,
    stopAllAudioHardware,
    stopPreviewAudioOnly,
    syncListeningClock,
    stopForSleepTimer,
    fetchEdgeUrl,
    getLocalAudio,
    resolveLocalPromptText,
    play,
    pause,
    selectChapter,
    skipSeconds,
  });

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
    setLocalQuality,
    setEngine,
    previewEdgeVoice,
    installLocalVoicePack,
    removeLocalVoicePack,
    importLocalVoicePrompt,
    previewLocalVoice,
    setSleepTimer,
  };
}
