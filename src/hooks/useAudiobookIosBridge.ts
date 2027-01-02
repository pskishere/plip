import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { translate } from '../lib/i18n';
import type { BookMeta, LocalTtsModelVariant, TtsSettings } from '../types/book';
import { getBook } from '../lib/storage/db';
import type { TranslationLanguage } from '../lib/ai/translationTypes';
import { resolveSentenceVoice, supportsLocalZipVoice } from '../lib/audio/edgeVoices';
import {
  claimGlobalPlayback,
  releaseGlobalPlayback,
} from '../lib/audio/globalPlaybackCoordinator';
import { resolveLocalPlaybackVoice } from '../lib/audio/localVoices';
import { LISTENING_SAVE_INTERVAL_SECONDS } from '../lib/audio/playbackClock';
import {
  ackIosLiveTts,
  controlIosAudiobook,
  iosAudiobookSourceKey,
  listenIosLiveTtsRequests,
  listenToIosAudiobook,
  replyIosLiveTts,
  usesIosAudiobook,
  type IosAudiobookSnapshot,
} from '../lib/audio/iosAudiobook';
import { DEVICE_BUS_RECONNECTED_EVENT } from '../lib/media/deviceEventBus';
import {
  canRequestDesktopLiveTts,
  DesktopLiveTtsError,
  requestDesktopLiveTts,
} from '../lib/media/liveDesktopTts';
import type { LocalAudiobookPackSummary } from '../lib/audio/offlineAudiobook';
import { isHandheldDevice } from '../lib/mobilePerf';
import {
  findMatchingLocalPackId,
  loadNarration,
  type AudioPlaybackStatus,
  type NarrationChapter,
  type NarrationTarget,
  type SleepTimerOption,
  type SyncedSentence,
} from './audiobookHelpers';
import type { EnsureRemoteChapterPackFn } from './useAudiobookRemotePacks';

export interface NativeSnapshotState {
  revision: number;
  savedListeningSeconds: number;
  blockIndex?: number;
  feedbackRevision?: number;
}

/**
 * Coordinates iOS native background audiobook playback events:
 * - relays lock-screen live desktop TTS requests over the encrypted device bus
 * - syncs sentence-pause preference to native AVAudioPlayer
 * - listens to native playback snapshots, reattaches after WebView reload,
 *   flushes listening stats & reading progress, and prefetches next-chapter packs.
 */
export function useAudiobookIosBridge({
  liveDesktopTtsAvailable,
  liveDesktopTtsCooldownUntilRef,
  sentencePauseMs,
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
}: {
  liveDesktopTtsAvailable: boolean;
  liveDesktopTtsCooldownUntilRef: RefObject<number>;
  sentencePauseMs: number | undefined;
  sendNative: (
    kind: Parameters<typeof controlIosAudiobook>[1],
    options?: Parameters<typeof controlIosAudiobook>[2],
  ) => boolean;
  setStatus: (next: AudioPlaybackStatus) => void;
  settingsRef: RefObject<TtsSettings>;
  listeningActivityRef: RefObject<(bookId: string, seconds: number) => void>;
  bookRef: RefObject<BookMeta | null>;
  loadedRef: RefObject<NarrationChapter | null>;
  translationLanguageRef: RefObject<TranslationLanguage | null>;
  targetRef: RefObject<NarrationTarget>;
  sleepTimerRef: RefObject<SleepTimerOption>;
  localTtsVariantRef: RefObject<LocalTtsModelVariant>;
  localPacksRef: RefObject<{
    bookId: string;
    loaded: boolean;
    packs: LocalAudiobookPackSummary[];
  }>;
  ensureRemoteChapterPackRef: RefObject<EnsureRemoteChapterPackFn>;
  nativeSession: RefObject<number | null>;
  nativeVoice: RefObject<string | undefined>;
  nativeDetectedLanguage: RefObject<string | null>;
  nativeSnapshots: RefObject<Map<number, NativeSnapshotState>>;
  nativeRemaining: RefObject<number | undefined>;
  nativeCallbacks: RefObject<{
    onToast: (msg: string) => void;
    onUpdateBookProgress: (book: BookMeta, chapterIndex: number, blockIndex: number) => void;
  }>;
  pauseFromCoordinatorRef: RefObject<() => void>;
  setBook: Dispatch<SetStateAction<BookMeta | null>>;
  setLoaded: Dispatch<SetStateAction<NarrationChapter | null>>;
  setNativeSentence: Dispatch<SetStateAction<SyncedSentence | null>>;
  setChapterIndex: Dispatch<SetStateAction<number>>;
  setSentenceIndex: Dispatch<SetStateAction<number>>;
  setTranslationLanguage: Dispatch<SetStateAction<TranslationLanguage | null>>;
  setSleepTimerState: Dispatch<SetStateAction<SleepTimerOption>>;
  setSleepRemainingSec: (next: number) => void;
}) {
  useEffect(() => {
    if (liveDesktopTtsAvailable) {
      liveDesktopTtsCooldownUntilRef.current = 0;
    }
  }, [liveDesktopTtsAvailable, liveDesktopTtsCooldownUntilRef]);

  useEffect(() => {
    if (!usesIosAudiobook) return;
    const onReconnected = () => {
      liveDesktopTtsCooldownUntilRef.current = 0;
    };
    window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, onReconnected);
    return () => {
      window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, onReconnected);
    };
  }, [liveDesktopTtsCooldownUntilRef]);

  // Bridge iOS native lock-screen/background speech requests to encrypted device-bus
  // live desktop TTS when direct LAN isn't reachable (e.g. cellular / away from home).
  useEffect(() => {
    if (!usesIosAudiobook) return;
    let disposed = false;
    const sub = listenIosLiveTtsRequests((req) => {
      if (disposed) return;
      if (Date.now() < liveDesktopTtsCooldownUntilRef.current || !canRequestDesktopLiveTts()) {
        void replyIosLiveTts(req.reqId, null).catch(() => {});
        return;
      }
      void ackIosLiveTts(req.reqId).catch(() => {});
      void requestDesktopLiveTts({
        text: req.text,
        voice: req.voice,
        modelVariant: req.modelVariant ?? undefined,
        customPromptText: req.customPromptText ?? undefined,
        numSteps: req.numSteps ?? undefined,
        skipLan: true,
        timeoutMs: 15_000,
      })
        .then((res) => {
          void replyIosLiveTts(req.reqId, res.audioBase64).catch(() => {});
        })
        .catch((err) => {
          if (
            err instanceof DesktopLiveTtsError
            && (err.code === 'model_not_ready' || err.code === 'unsupported' || err.code === 'offline')
          ) {
            liveDesktopTtsCooldownUntilRef.current = Date.now() + 25_000;
          }
          void replyIosLiveTts(req.reqId, null).catch(() => {});
        });
    });
    return () => {
      disposed = true;
      void sub.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [liveDesktopTtsCooldownUntilRef]);

  useEffect(() => {
    if (!usesIosAudiobook) return;
    sendNative('sentencePause', { sentencePauseMs: sentencePauseMs ?? 0 });
  }, [sendNative, sentencePauseMs]);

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
          void getBook(snapshot.bookId).then(matched => {
            if (disposed || attachment !== pending || nativeSession.current !== snapshot.session) return;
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
      if (snapshot.status === 'playing' || snapshot.status === 'loading') {
        claimGlobalPlayback({
          id: 'audiobook',
          stop: () => pauseFromCoordinatorRef.current(),
        });
      } else {
        releaseGlobalPlayback('audiobook');
      }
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
            : !isHandheldDevice() && settingsRef.current.engine === 'local_zipvoice'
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
        setNativeSentence(previousSentence => previousSentence?.index === sentenceIndex && previousSentence.blockIndex === blockIndex &&
          previousSentence.text === sentenceText && previousSentence.isHeading === isHeading
          ? previousSentence : { index: sentenceIndex, blockIndex, text: sentenceText, isHeading });
      }
      if (previousTarget.chapterIndex !== chapterIndex || previous.blockIndex !== blockIndex) {
        onUpdateBookProgress(currentBook, chapterIndex, blockIndex);
      }
      if (previousTarget.chapterIndex !== chapterIndex && chapterIndex + 1 < currentBook.totalChapters) {
        const nextIdx = chapterIndex + 1;
        const lang = translationLanguageRef.current;
        const cfg = settingsRef.current;
        const effectiveLang = lang ?? nativeDetectedLanguage.current ?? loaded?.detectedLanguage ?? null;
        const savedLocal = cfg.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang, sentenceText ?? '', localTtsVariantRef.current);
        const preferredEngine = savedLocal ? 'local_zipvoice' : 'edge';
        const preferredQuality = savedLocal ? cfg.localQuality : undefined;
        const preferredVoice = savedLocal
          ? resolveLocalPlaybackVoice(cfg, effectiveLang, sentenceText ?? '', localTtsVariantRef.current)
          : resolveSentenceVoice(cfg.edgeVoice, sentenceText ?? '', effectiveLang);
        const currentPacks = localPacksRef.current.bookId === currentBook.id
          ? localPacksRef.current.packs
          : [];
        if (!findMatchingLocalPackId(currentPacks, nextIdx, lang, preferredVoice, preferredEngine, preferredQuality)) {
          void ensureRemoteChapterPackRef.current(
            currentBook.id,
            nextIdx,
            lang,
            preferredVoice,
            currentPacks,
            preferredEngine,
            preferredQuality,
          ).catch(() => {});
        }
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
  }, [
    bookRef,
    ensureRemoteChapterPackRef,
    listeningActivityRef,
    loadedRef,
    localPacksRef,
    localTtsVariantRef,
    nativeCallbacks,
    nativeDetectedLanguage,
    nativeRemaining,
    nativeSession,
    nativeSnapshots,
    nativeVoice,
    pauseFromCoordinatorRef,
    sendNative,
    setBook,
    setChapterIndex,
    setLoaded,
    setNativeSentence,
    setSentenceIndex,
    setSleepRemainingSec,
    setSleepTimerState,
    setStatus,
    setTranslationLanguage,
    settingsRef,
    sleepTimerRef,
    targetRef,
    translationLanguageRef,
  ]);
}
