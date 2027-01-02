import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { translate } from '../lib/i18n';
import { localizeNativeError } from '../lib/native/localizedErrors';
import type {
  BookMeta,
  EdgeVoiceLang,
  LocalTtsModelVariant,
  LocalTtsStatus,
  TtsEngine,
  TtsSettings,
} from '../types/book';
import {
  pickAndImportLocalVoicePrompt,
  setLocalTtsModelVariant,
} from '../lib/native/tauriBridge';
import {
  claimGlobalPlayback,
  releaseGlobalPlayback,
} from '../lib/audio/globalPlaybackCoordinator';
import {
  isCustomLocalVoice,
  isEnglishLocalVoice,
  isQwen3LocalVoice,
  type LocalVoiceLang,
} from '../lib/audio/localVoices';
import type { PlaybackClock } from '../lib/audio/playbackClock';
import { speechModelDownload } from './useOfflineModelDownload';
import { localModelCoordinator, normalizeLocalTtsVariant } from '../lib/native/localModelResourceGuard';
import {
  controlIosAudiobook,
  maxAudiobookRate,
  usesIosAudiobook,
} from '../lib/audio/iosAudiobook';
import { isHandheldDevice } from '../lib/mobilePerf';
import type {
  AudioCommandResult,
  AudioPlaybackStatus,
  CachedAudio,
  NarrationTarget,
  SleepTimerOption,
} from './audiobookHelpers';

const EDGE_PREVIEW_SAMPLES: Record<EdgeVoiceLang, string> = {
  zh: '雨声落在窗台，翻开书页，世界便安静了下来。',
  en: 'Rain tapped softly against the window as the first page turned, and the room grew quiet.',
  ja: '窓辺に雨音が響くころ、本を開けば、世界はすっと静かになります。',
  ko: '창가에 빗소리가 번질 때 책을 펼치면, 세상이 조용히 가라앉습니다.',
  fr: 'La pluie effleure la fenêtre, une page se tourne, et tout devient paisible.',
  de: 'Draußen fällt leiser Regen ans Fenster, eine Seite blättert um, und es wird still.',
  es: 'La lluvia roza la ventana, se pasa una página y todo queda en calma.',
};

const LOCAL_PREVIEW_SAMPLES: Record<LocalVoiceLang, string> = {
  zh: '雨声落在窗台，翻开书页，世界便安静了下来。',
  en: 'Rain tapped softly against the window as the first page turned, and the room grew quiet.',
  ja: '窓辺に雨音が響くころ、本を開けば、世界はすっと静かになります。',
  ko: '창가에 빗소리가 번질 때 책을 펼치면, 세상이 조용히 가라앉습니다.',
};

/**
 * Handles MediaSession controls, playback rate/voice/engine/sleep-timer
 * mutations, local voice pack installation/removal/prompt import, and
 * Edge/local voice preview playback.
 */
export function useAudiobookVoiceSettings({
  book,
  currentChapterTitle,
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
}: {
  book: BookMeta | null;
  currentChapterTitle: string | undefined;
  status: AudioPlaybackStatus;
  bookRef: RefObject<BookMeta | null>;
  targetRef: RefObject<NarrationTarget>;
  statusRef: RefObject<AudioPlaybackStatus>;
  settingsRef: RefObject<TtsSettings>;
  runTokenRef: RefObject<number>;
  audioElRef: RefObject<HTMLAudioElement | null>;
  previewAudioRef: RefObject<HTMLAudioElement | null>;
  prefetchCacheRef: RefObject<Map<string, CachedAudio>>;
  usingLocalAudioRef: RefObject<boolean>;
  previewLocalActiveRef: RefObject<boolean>;
  syncLocalAudiobookWorkloadRef: RefObject<(active: boolean) => void>;
  localTtsStatusRef: RefObject<LocalTtsStatus>;
  localTtsReadyRef: RefObject<boolean>;
  localTtsVariantRef: RefObject<LocalTtsModelVariant>;
  liveDesktopTtsCooldownUntilRef: RefObject<number>;
  nativeSession: RefObject<number | null>;
  nativeVoice: RefObject<string | undefined>;
  nativeRemaining: RefObject<number | undefined>;
  sleepTimerRef: RefObject<SleepTimerOption>;
  clock: PlaybackClock;
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onToast: (msg: string) => void;
  setStatus: (next: AudioPlaybackStatus) => void;
  setSleepTimerState: Dispatch<SetStateAction<SleepTimerOption>>;
  setSleepRemainingSec: (next: number) => void;
  sendNative: (
    kind: Parameters<typeof controlIosAudiobook>[1],
    options?: Parameters<typeof controlIosAudiobook>[2],
  ) => boolean;
  closeNative: () => void;
  applyLivePlaybackRate: (audio: HTMLAudioElement, targetRate: number) => void;
  stopAllAudioHardware: () => void;
  stopPreviewAudioOnly: () => void;
  syncListeningClock: (flush?: boolean) => boolean;
  stopForSleepTimer: () => void;
  fetchEdgeUrl: (text: string, voice: string) => Promise<string>;
  getLocalAudio: (text: string, voice: string, promptText?: string, steps?: number) => CachedAudio;
  resolveLocalPromptText: (cfg: TtsSettings, voiceId: string) => string | undefined;
  play: () => Promise<AudioCommandResult>;
  pause: () => void;
  selectChapter: (chapterIdx: number) => void;
  skipSeconds: (deltaSec: number) => void;
}) {
  // Native macOS Control Center / AirPods / Media Keyboard integration
  useEffect(() => {
    if (usesIosAudiobook || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const clearHandlers = () => {
      for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward'] as const) {
        try {
          ms.setActionHandler(action, null);
        } catch {
          // ignore unsupported action handlers
        }
      }
    };
    if (!book) {
      ms.metadata = null;
      ms.playbackState = 'none';
      clearHandlers();
      return;
    }
    try {
      ms.metadata = new MediaMetadata({
        title: currentChapterTitle || book.title,
        artist: `${book.title} · ${book.author}`,
        album: 'Plip',
        artwork: book.coverDataUrl
          ? [{ src: book.coverDataUrl, sizes: '512x512', type: 'image/jpeg' }]
          : [],
      });
      ms.playbackState = status === 'playing' ? 'playing' : 'paused';
      ms.setActionHandler('play', () => play());
      ms.setActionHandler('pause', () => pause());
      ms.setActionHandler('previoustrack', () =>
        selectChapter(targetRef.current.chapterIndex - 1),
      );
      ms.setActionHandler('nexttrack', () =>
        selectChapter(targetRef.current.chapterIndex + 1),
      );
      ms.setActionHandler('seekbackward', () => skipSeconds(-15));
      ms.setActionHandler('seekforward', () => skipSeconds(15));
    } catch {
      // ignore unsupported MediaSession actions
    }
    return () => {
      if (!bookRef.current) clearHandlers();
    };
  }, [book, bookRef, currentChapterTitle, pause, play, selectChapter, skipSeconds, status, targetRef]);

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
    [applyLivePlaybackRate, audioElRef, onUpdateTtsSettings, sendNative, settingsRef, statusRef],
  );

  const setEdgeVoice = useCallback(
    (voiceId: string) => {
      onUpdateTtsSettings({ edgeVoice: voiceId });
      settingsRef.current = { ...settingsRef.current, edgeVoice: voiceId };
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [onUpdateTtsSettings, play, settingsRef, statusRef],
  );

  const setLocalVoice = useCallback(
    (voiceId: string) => {
      const targetVariant: LocalTtsModelVariant = isQwen3LocalVoice(voiceId) ? 'qwen3' : 'fp32';
      const patch: Partial<TtsSettings> = isQwen3LocalVoice(voiceId)
        ? { localQwenVoice: voiceId, localModelVariant: targetVariant }
        : isEnglishLocalVoice(voiceId)
          ? (isCustomLocalVoice(settingsRef.current.localVoice)
              ? { localVoice: 'news-female', localEnglishVoice: voiceId, localModelVariant: targetVariant }
              : { localEnglishVoice: voiceId, localModelVariant: targetVariant })
          : { localVoice: voiceId, localModelVariant: targetVariant };
      onUpdateTtsSettings(patch);
      settingsRef.current = { ...settingsRef.current, ...patch };
      if (isHandheldDevice()) {
        liveDesktopTtsCooldownUntilRef.current = 0;
        localTtsVariantRef.current = targetVariant;
      }
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [liveDesktopTtsCooldownUntilRef, localTtsVariantRef, onUpdateTtsSettings, play, settingsRef, statusRef],
  );

  const setLocalQuality = useCallback(
    (localQuality: TtsSettings['localQuality']) => {
      onUpdateTtsSettings({ localQuality });
      settingsRef.current = { ...settingsRef.current, localQuality };
      if (
        settingsRef.current.engine === 'local_zipvoice'
        && (statusRef.current === 'playing' || statusRef.current === 'loading')
      ) {
        void play();
      }
    },
    [onUpdateTtsSettings, play, settingsRef, statusRef],
  );

  const setEngine = useCallback(
    (engine: TtsEngine, variant?: LocalTtsModelVariant) => {
      if (isHandheldDevice()) {
        liveDesktopTtsCooldownUntilRef.current = 0;
        const nextVariant: LocalTtsModelVariant =
          engine === 'local_zipvoice'
            ? (variant === 'qwen3'
                ? 'qwen3'
                : variant
                  ? 'fp32'
                  : (settingsRef.current.localModelVariant === 'qwen3' ? 'qwen3' : 'fp32'))
            : (settingsRef.current.localModelVariant ?? 'fp32');
        const patch: Partial<TtsSettings> =
          engine === 'local_zipvoice'
            ? { engine: 'local_zipvoice', localModelVariant: nextVariant }
            : { engine };
        onUpdateTtsSettings(patch);
        settingsRef.current = { ...settingsRef.current, ...patch };
        if (engine === 'local_zipvoice') {
          localTtsVariantRef.current = nextVariant;
        }
        if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
        return;
      } else if (engine === 'local_zipvoice') {
        const currentVariant: LocalTtsModelVariant =
          localTtsVariantRef.current === 'qwen3' ? 'qwen3' : 'fp32';
        const targetVariant: LocalTtsModelVariant =
          variant === 'qwen3' ? 'qwen3' : variant ? 'fp32' : currentVariant;
        if (targetVariant !== currentVariant) {
          const installed = localTtsStatusRef.current.installedVariants?.includes(targetVariant) ?? false;
          if (!installed) {
            onToast(
              targetVariant === 'qwen3'
                ? translate("请先在「我的 → 设置 → 语音朗读」下载离线语音 Qwen3 0.6B")
                : translate("请先在「我的 → 设置 → 语音朗读」下载离线语音 ZipVoice"),
            );
            return;
          }
          void setLocalTtsModelVariant(targetVariant)
            .then((nextStatus) => {
              speechModelDownload.applyStatus(nextStatus);
              localTtsStatusRef.current = nextStatus;
              localTtsReadyRef.current = nextStatus.ready;
              localTtsVariantRef.current = nextStatus.modelVariant ?? targetVariant;
              if (!nextStatus.ready) {
                onToast(
                  targetVariant === 'qwen3'
                    ? translate("请先在「我的 → 设置 → 语音朗读」下载离线语音 Qwen3 0.6B")
                    : translate("请先在「我的 → 设置 → 语音朗读」下载离线语音 ZipVoice"),
                );
                return;
              }
              onUpdateTtsSettings({ engine: 'local_zipvoice', localModelVariant: targetVariant });
              settingsRef.current = { ...settingsRef.current, engine: 'local_zipvoice', localModelVariant: targetVariant };
              if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
            })
            .catch((err) => {
              onToast(localizeNativeError(err) || translate("切换版本失败"));
            });
          return;
        }
        if (!localTtsReadyRef.current) {
          onToast(translate("请先在「我的 → 设置 → 语音朗读」下载离线语音"));
          return;
        }
        onUpdateTtsSettings({ engine: 'local_zipvoice', localModelVariant: targetVariant });
        settingsRef.current = { ...settingsRef.current, engine: 'local_zipvoice', localModelVariant: targetVariant };
        if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
        return;
      }
      onUpdateTtsSettings({ engine });
      settingsRef.current = { ...settingsRef.current, engine };
      if (statusRef.current === 'playing' || statusRef.current === 'loading') void play();
    },
    [
      liveDesktopTtsCooldownUntilRef,
      localTtsReadyRef,
      localTtsStatusRef,
      localTtsVariantRef,
      onToast,
      onUpdateTtsSettings,
      play,
      settingsRef,
      statusRef,
    ],
  );

  const previewEdgeVoice = useCallback(
    async (voiceId: string, lang: EdgeVoiceLang = 'zh') => {
      stopAllAudioHardware();
      sendNative('pause');
      if (syncListeningClock(true)) stopForSleepTimer();
      const token = runTokenRef.current;
      if (statusRef.current === 'playing' || statusRef.current === 'loading') setStatus('paused');
      claimGlobalPlayback({
        id: 'tts-preview',
        stop: stopPreviewAudioOnly,
      });
      const sample = EDGE_PREVIEW_SAMPLES[lang] ?? EDGE_PREVIEW_SAMPLES.zh;
      try {
        const url = await fetchEdgeUrl(sample, voiceId);
        if (runTokenRef.current !== token) return;
        const preview = new Audio();
        previewAudioRef.current = preview;
        preview.src = url;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
        const clearPreview = () => {
          if (previewAudioRef.current === preview) {
            previewAudioRef.current = null;
            releaseGlobalPlayback('tts-preview', stopPreviewAudioOnly);
          }
        };
        preview.onended = clearPreview;
        preview.onerror = clearPreview;
        preview.onplaying = () => {
          if (runTokenRef.current === token) {
            applyLivePlaybackRate(preview, settingsRef.current.rate);
          }
        };
        await preview.play();
        if (runTokenRef.current !== token) return;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
      } catch (err) {
        releaseGlobalPlayback('tts-preview', stopPreviewAudioOnly);
        if (runTokenRef.current !== token) return;
        onToast(translate("试听失败：{message}", { message: localizeNativeError(err) }));
      }
    },
    [
      applyLivePlaybackRate,
      fetchEdgeUrl,
      onToast,
      previewAudioRef,
      runTokenRef,
      sendNative,
      setStatus,
      settingsRef,
      statusRef,
      stopAllAudioHardware,
      stopForSleepTimer,
      stopPreviewAudioOnly,
      syncListeningClock,
    ],
  );

  const installLocalVoicePack = useCallback(async () => {
    try {
      await speechModelDownload.install();
    } catch (err) {
      onToast(translate("离线语音下载失败：{message}", { message: localizeNativeError(err) }));
    }
  }, [onToast]);

  const removeLocalVoicePack = useCallback(async (variant?: LocalTtsModelVariant) => {
    const removingActive = !variant || localTtsVariantRef.current === variant;
    if (
      removingActive
      && (usingLocalAudioRef.current || (nativeSession.current !== null && nativeVoice.current?.startsWith('local:')))
    ) {
      closeNative();
      pause();
    }
    if (removingActive) {
      const cache = prefetchCacheRef.current;
      for (const [key, entry] of cache.entries()) {
        if (key.startsWith('local|')) {
          if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
          cache.delete(key);
        }
      }
    }
    await speechModelDownload.remove(variant);
  }, [closeNative, localTtsVariantRef, nativeSession, nativeVoice, pause, prefetchCacheRef, usingLocalAudioRef]);

  const importLocalVoicePrompt = useCallback(async () => {
    try {
      const fileName = await pickAndImportLocalVoicePrompt();
      if (!fileName) return;
      for (const [key, entry] of prefetchCacheRef.current.entries()) {
        if (key.startsWith('local|') && key.includes(',"custom",')) {
          if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
          prefetchCacheRef.current.delete(key);
        }
      }
      onUpdateTtsSettings({ localVoice: 'custom', localPromptName: fileName });
      settingsRef.current = { ...settingsRef.current, localVoice: 'custom', localPromptName: fileName };
      await speechModelDownload.refresh();
    } catch (err) {
      onToast(translate("导入参考音频失败：{message}", { message: localizeNativeError(err) }));
    }
  }, [onToast, onUpdateTtsSettings, prefetchCacheRef, settingsRef]);

  const previewLocalVoice = useCallback(
    async (voiceId: string, lang: LocalVoiceLang = 'zh') => {
      stopAllAudioHardware();
      usingLocalAudioRef.current = true;
      sendNative('pause');
      if (syncListeningClock(true)) stopForSleepTimer();
      const token = runTokenRef.current;
      if (statusRef.current === 'playing' || statusRef.current === 'loading') setStatus('paused');
      claimGlobalPlayback({
        id: 'tts-preview',
        stop: stopPreviewAudioOnly,
      });
      const sample = LOCAL_PREVIEW_SAMPLES[lang] ?? LOCAL_PREVIEW_SAMPLES.zh;
      try {
        await localModelCoordinator.claim({
          kind: 'audiobook',
          variant: normalizeLocalTtsVariant(localTtsVariantRef.current),
          onToast,
        });
        if (runTokenRef.current !== token) return;
        previewLocalActiveRef.current = true;
        syncLocalAudiobookWorkloadRef.current(true);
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
        const clearPreviewClaim = () => {
          if (previewAudioRef.current === preview) {
            previewAudioRef.current = null;
            previewLocalActiveRef.current = false;
            syncLocalAudiobookWorkloadRef.current(false);
            releaseGlobalPlayback('tts-preview', stopPreviewAudioOnly);
          }
        };
        preview.onended = clearPreviewClaim;
        preview.onerror = clearPreviewClaim;
        preview.onplaying = () => {
          if (runTokenRef.current === token) {
            applyLivePlaybackRate(preview, settingsRef.current.rate);
          }
        };
        await preview.play();
        if (runTokenRef.current !== token) return;
        applyLivePlaybackRate(preview, settingsRef.current.rate);
      } catch (err) {
        previewLocalActiveRef.current = false;
        syncLocalAudiobookWorkloadRef.current(false);
        releaseGlobalPlayback('tts-preview', stopPreviewAudioOnly);
        if (runTokenRef.current !== token) return;
        onToast(translate("试听失败：{message}", { message: localizeNativeError(err) }));
      }
    },
    [
      applyLivePlaybackRate,
      getLocalAudio,
      localTtsVariantRef,
      onToast,
      previewAudioRef,
      previewLocalActiveRef,
      resolveLocalPromptText,
      runTokenRef,
      sendNative,
      setStatus,
      settingsRef,
      statusRef,
      stopAllAudioHardware,
      stopForSleepTimer,
      stopPreviewAudioOnly,
      syncListeningClock,
      syncLocalAudiobookWorkloadRef,
      usingLocalAudioRef,
    ],
  );

  const setSleepTimer = useCallback((mode: SleepTimerOption) => {
    setSleepTimerState(mode);
    sleepTimerRef.current = mode;
    clock.setSleepSeconds(mode > 0 ? mode * 60 : null);
    setSleepRemainingSec(mode > 0 ? mode * 60 : 0);
    nativeRemaining.current = mode > 0 ? mode * 60 : undefined;
    sendNative('timer', { timerMode: mode });
    if (audioElRef.current) audioElRef.current.volume = 1.0;
  }, [audioElRef, clock, nativeRemaining, sendNative, setSleepRemainingSec, setSleepTimerState, sleepTimerRef]);

  return {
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
