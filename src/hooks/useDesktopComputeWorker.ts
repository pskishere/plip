import { useEffect, useRef } from 'react';
import { translate } from '../lib/i18n';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  JOB_LEASE_MS,
  JOB_LEASE_RENEW_INTERVAL_MS,
  listClaimableDesktopComputeJobs,
  loadDesktopComputeJobs,
  normalizeDesktopComputeJobStore,
  pauseDesktopComputeJob,
  renewDesktopComputeJobLease,
  updateDesktopComputeJobStatus,
  type DesktopComputeJob,
} from '../lib/media/desktopComputeJobs';
import {
  isLocalTranslationEngine,
  localModelCoordinator,
  normalizeLocalTtsVariant,
} from '../lib/native/localModelResourceGuard';
import {
  applyJobOutcome,
  DESKTOP_SHELF_CHECKED_EVENT,
  formatDesktopTaskTitle,
  jobsWaitingForShelf,
  selectNextJobForLane,
  type DesktopWorkerLane,
} from '../lib/media/desktopWorkerPolicy';
import {
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  getDeviceBusSnapshot,
  getOrCreateDeviceId,
  getSelfDesktopPeerDescriptor,
  setLocalWorkloadCount,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import { computeDesktopJobClaimDelayMs } from '../lib/media/desktopComputeRouting';
import {
  getAiSettings,
  getAllBooks,
  getBookChapter,
  getBookTranslationPackStats,
  getBookTranslationPreferences,
  getChapterTranslation,
  getDefaultTranslationPreferences,
  getDesktopComputeJobsStore,
  getTtsSettings,
  saveBookTranslationPackMeta,
  saveChapterTranslation,
} from '../lib/storage/db';
import { getEdgeVoiceById, narrationVoice } from '../lib/audio/edgeVoices';
import { getLocalVoiceById, isQwen3LocalVoice } from '../lib/audio/localVoices';
import { resolveTranslationModelLabel } from '../lib/media/resourceMeta';
import {
  chapterSignature,
  chapterSource,
  createChapterTranslator,
  hydrateBookGlossary,
  isValidTranslationPackId,
  loadBookGlossary,
  TranslationLanguageError,
  normalizeTranslationEngine,
  type TranslationEngine,
  type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  createEmptyChapterTranslation,
  describeChapterSource,
  hasReusableChapterTranslation,
} from '../lib/ai/wholeBookTranslationCore';
import { emitChapterTranslationUpdated } from '../lib/ai/translationEvents';
import { buildChapterSentences } from './useAudiobook';
import {
  buildAndUploadOfflineAudiobookChapter,
  cancelOfflineAudiobookBuild,
  encodeChapterRanges,
  formatPackBytes,
  getLocalOfflineAudiobookManifest,
  listenOfflineAudiobookBuildProgress,
  saveOfflineAudiobookManifest,
  uploadLocalOfflineAudiobookChapter,
  type OfflineAudiobookChapterInfo,
} from '../lib/audio/offlineAudiobook';
import {
  beginNativeBackgroundActivity,
  endNativeBackgroundActivity,
  getLocalMtStatus,
  getLocalTtsStatus,
  isTauriApp,
  setLocalTtsModelVariant,
} from '../lib/native/tauriBridge';
import { speechModelDownload } from './useOfflineModelDownload';
import { localTtsQualitySteps, type BookMeta, type ChapterData } from '../types/book';
import {
  getInstalledExternalPluginIdsSync,
  subscribeInstalledExternalPlugins,
} from '../lib/native/externalPluginBridge';
import { useDesktopLiveTranslationResponder } from './useDesktopLiveTranslationResponder';
import { useDesktopLiveTtsResponder } from './useDesktopLiveTtsResponder';

const DESKTOP_POLL_FALLBACK_INTERVAL_MS = 5 * 60_000;
const DESKTOP_POLL_CONNECTED_INTERVAL_MS = 15 * 60_000;
const MISSING_SHELF_PULL_COOLDOWN_MS = 60_000;
const PROGRESS_EMIT_INTERVAL_MS = 900;

export interface UseDesktopComputeWorkerOptions {
  books: BookMeta[];
  cloudConnected: boolean;
  onRefreshLibrary: () => Promise<void>;
  onSyncNow: (bookId?: string) => Promise<boolean | void>;
  syncJobs?: () => Promise<boolean>;
  onToast: (message: string) => void;
}

function taskBookTitle(raw: string) {
  return formatDesktopTaskTitle(raw);
}

function makeProgressEmitter(jobId: string) {
  let lastEmitAt = 0;
  return (
    stage: string,
    progress: number,
    message?: string,
    force = false,
    extra?: Record<string, unknown>,
  ) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    lastEmitAt = now;
    void emitDeviceEvent('job.progress', {
      jobId,
      stage,
      progress: Math.max(0, Math.min(1, progress)),
      ...(message ? { message } : {}),
      ...(extra ?? {}),
    });
  };
}

async function resolveDesktopTranslationEngine(requested?: string): Promise<TranslationEngine> {
  const defaults = await getDefaultTranslationPreferences().catch(() => undefined);
  const preferred = normalizeTranslationEngine(requested || defaults?.engine);
  if (preferred === 'hy_mt') {
    const status = await getLocalMtStatus().catch(() => null);
    if (status?.supported && status.ready) return 'hy_mt';
    // Fall back to desktop default or llm/local if hy_mt isn't installed on this desktop.
    const fallback = normalizeTranslationEngine(defaults?.engine);
    if (fallback !== 'hy_mt') return fallback;
    return 'llm';
  }
  return preferred;
}

async function runYoutubeTranscriptJob(
  job: DesktopComputeJob,
  title: string,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
) {
  if (await isCancelled()) return { cancelled: true as const };
  const { prepareVideoTranscript } = await import('../lib/media/prepareVideoTranscript');
  const result = await prepareVideoTranscript({
    bookId: job.bookId,
    videoId: job.videoId!,
    audioOnly: true,
    onProgress: (message, percent) => {
      const ratio = typeof percent === 'number' && Number.isFinite(percent)
        ? (percent > 1 ? percent / 100 : percent)
        : 0.15;
      emitProgress('transcribing', ratio, message || title);
    },
  });
  if (await isCancelled()) return { cancelled: true as const };
  if (result.cueCount > 0) {
    const ch0 = await getBookChapter(job.bookId, 0).catch(() => undefined);
    const transcriptBytes = ch0
      ? new TextEncoder().encode(
          ch0.blocks
            .map((b) => ('text' in b ? b.text : ''))
            .filter(Boolean)
            .join('\n'),
        ).byteLength
      : undefined;
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      cueCount: result.cueCount,
      ...(transcriptBytes ? { totalBytes: transcriptBytes } : {}),
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('《{title}》字幕已生成', { title }),
    };
  }
  return { ok: false as const, error: translate('未识别到有效语音内容') };
}

async function runYoutubeDownloadJob(
  job: DesktopComputeJob,
  title: string,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
) {
  if (!job.videoId) return { ok: false as const, error: translate('没有可下载的视频') };
  if (await isCancelled()) return { cancelled: true as const };
  const { downloadYoutubeVideo, onYoutubeDownloadProgress } = await import('../lib/native/youtube');
  const stop = onYoutubeDownloadProgress((progress) => {
    if (progress.bookId && progress.bookId !== job.bookId) return;
    const ratio = progress.percent > 1 ? progress.percent / 100 : progress.percent;
    emitProgress('downloading', Number.isFinite(ratio) ? ratio : 0.2, progress.message || title);
  });
  try {
    const downloadResult = await downloadYoutubeVideo(job.videoId, job.bookId);
    if (await isCancelled()) return { cancelled: true as const };
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      ...(downloadResult?.sizeBytes > 0 ? { totalBytes: downloadResult.sizeBytes } : {}),
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('《{title}》视频已下载到本地', { title }),
    };
  } catch (error) {
    if (await isCancelled()) return { cancelled: true as const };
    return {
      ok: false as const,
      error: localizeNativeError(error) || translate('视频下载失败'),
    };
  } finally {
    stop();
  }
}

async function runBookTranslationJob(
  job: DesktopComputeJob,
  book: BookMeta,
  title: string,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
  controller: AbortController,
  onCheckpointSync?: () => Promise<boolean | void>,
) {
  const language = job.targetLanguage as TranslationLanguage;
  const packId =
    job.translationPackId
    && job.translationPackId !== 'default'
    && isValidTranslationPackId(job.translationPackId)
      ? job.translationPackId
      : undefined;
  const engine = await resolveDesktopTranslationEngine(job.translationEngine);
  const aiSettings = await getAiSettings().catch(() => undefined);
  const glossary = await hydrateBookGlossary(book.id).catch(() => loadBookGlossary(book.id));
  const translationModel = resolveTranslationModelLabel(engine, aiSettings);
  const translationGlossaryCount = glossary.length;
  const totalChapters = Math.max(1, book.totalChapters);

  const measureCurrentTranslationBytes = async (): Promise<number | undefined> => {
    const stats = await getBookTranslationPackStats(book.id).catch(() => []);
    const targetPackId = packId ?? 'default';
    const matched = stats.find((entry) => entry.language === language && entry.packId === targetPackId);
    return matched && matched.bytes > 0 ? matched.bytes : undefined;
  };

  const resolveHaltReason = async (): Promise<'cancelled' | 'paused'> => {
    const latest = await loadDesktopComputeJobs().catch(() => null);
    const current = latest?.jobs.find((item) => item.id === job.id);
    return current?.status === 'paused' ? 'paused' : 'cancelled';
  };

  const stopped = async (): Promise<'cancelled' | 'paused' | null> => {
    if (!controller.signal.aborted && !(await isCancelled())) return null;
    return resolveHaltReason();
  };

  let unregisterLocalWorkload: (() => void) | null = null;
  if (isLocalTranslationEngine(engine)) {
    await localModelCoordinator.claim({ kind: 'translation', engine });
    const preHalt = await stopped();
    if (preHalt) return preHalt === 'paused' ? { paused: true as const } : { cancelled: true as const };
    unregisterLocalWorkload = localModelCoordinator.registerWorkload({
      id: `desktop-translation:${job.id}`,
      kind: 'translation',
      engine,
      pause: async () => {
        // Persist 'paused' before aborting so resolveHaltReason() never races
        // and misclassifies the pause as a cancellation.
        await pauseDesktopComputeJob(job.id).catch(() => {});
        controller.abort();
      },
    });
  }

  let translator: Awaited<ReturnType<typeof createChapterTranslator>> | null = null;
  let checkpointSyncInFlight: Promise<void> | null = null;
  const triggerProgressiveCheckpointSync = () => {
    if (!onCheckpointSync || checkpointSyncInFlight) return;
    checkpointSyncInFlight = Promise.resolve(onCheckpointSync())
      .then((synced) => {
        if (synced !== false) {
          void emitDeviceEvent('library.updated', { changed: true, bookId: book.id });
        }
      })
      .catch(() => {})
      .finally(() => {
        checkpointSyncInFlight = null;
      });
  };
  try {
    // Prioritize the chapter the user is currently reading and subsequent
    // chapters so they can read newly translated content while the rest runs.
    const startChapterIndex = Math.min(
      totalChapters - 1,
      Math.max(0, Math.floor(book.progress?.chapterIndex ?? 0)),
    );
    const chapterOrder = [
      ...Array.from({ length: totalChapters - startChapterIndex }, (_, offset) => startChapterIndex + offset),
      ...Array.from({ length: startChapterIndex }, (_, idx) => idx),
    ];

    // Find a non-empty text sample to detect source language cleanly, and retain
    // loaded chapters in memory so the first chapter does not need a redundant DB read.
    const prefetchedChapters = new Map<number, ChapterData>();
    let sample = '';
    for (const i of chapterOrder) {
      const ch = await getBookChapter(book.id, i);
      if (!ch) continue;
      prefetchedChapters.set(i, ch);
      const desc = describeChapterSource(ch);
      sample = desc.source.slice(0, 6).map((p) => p.text).join('\n');
      if (sample) break;
    }
    if (!sample) {
      return { ok: false as const, error: translate('本书暂无可翻译正文') };
    }
    translator = await createChapterTranslator(
      typeof book.language === 'string' ? book.language : undefined,
      sample,
      language,
      controller.signal,
      {
        engine,
        aiSettings,
        bookContext: {
          bookTitle: book.title,
          bookAuthor: book.author,
          glossary,
        },
      },
    );
    if (packId) {
      await saveBookTranslationPackMeta(book.id, {
        packId,
        language,
        engine,
        ...(translationModel ? { model: translationModel } : {}),
        glossaryCount: translationGlossaryCount,
        createdAt: job.createdAt,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
    await updateDesktopComputeJobStatus(job.id, {
      status: 'running',
      translationEngine: engine,
      ...(translationModel ? { translationModel } : {}),
      translationGlossaryCount,
      ...(packId ? { translationPackId: packId } : {}),
      totalChapters,
    });
    let completed = 0;
    let newlyTranslatedSinceSync = 0;
    let hasCheckpointSynced = false;
    let lastCheckpointSyncAt = Date.now();
    let latestTranslationBytes = await measureCurrentTranslationBytes();
    for (const chapterIndex of chapterOrder) {
      const halt = await stopped();
      if (halt) return halt === 'paused' ? { paused: true as const } : { cancelled: true as const };
      const prefetched = prefetchedChapters.get(chapterIndex);
      prefetchedChapters.delete(chapterIndex);
      const chapter = prefetched ?? await getBookChapter(book.id, chapterIndex);
      if (!chapter) {
        completed += 1;
        continue;
      }
      const { source, signature } = describeChapterSource(chapter);
      if (source.length === 0) {
        completed += 1;
        continue;
      }
      const existing = await getChapterTranslation(book.id, chapterIndex, language, packId).catch(() => undefined);
      const canReuseExisting = packId
        ? Boolean(existing && existing.signature === signature && Object.keys(existing.paragraphs ?? {}).length > 0)
        : hasReusableChapterTranslation(existing, signature, engine);
      const base = canReuseExisting
        ? existing!
        : createEmptyChapterTranslation(signature, engine);
      const pending = source.filter((part) => !base.paragraphs[part.index]?.trim());
      let translatedAnyInChapter = false;

      if (pending.length > 0) {
        const nextParagraphs = { ...base.paragraphs };
        const sourcePosByIndex = new Map<number, number>();
        for (let i = 0; i < source.length; i += 1) {
          sourcePosByIndex.set(source[i].index, i);
        }
        // Align batch sizes with bookTranslation.ts maxSubBatchCount (hy_mt: 16, llm: 10, local: 8)
        // so sub-batching never leaves tail GPU/API bubbles.
        const BATCH_SIZE = engine === 'hy_mt' ? 16 : engine === 'llm' ? 10 : 8;
        const persistAndPublishChapter = async () => {
          const snapshot = {
            ...base,
            signature,
            ...(translationModel ? { model: translationModel } : {}),
            ...(packId ? { packId } : {}),
            updatedAt: Date.now(),
            paragraphs: { ...nextParagraphs },
          };
          await saveChapterTranslation(book.id, chapterIndex, language, snapshot, { silent: true, packId });
          emitChapterTranslationUpdated({
            bookId: book.id,
            engine,
            language,
            ...(packId ? { packId } : {}),
            chapterIndex,
            translation: snapshot,
          });
        };
        for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
          // Check cancellation in-memory inside the hot batch loop; full DB checks
          // remain at chapter boundaries and abort/error paths.
          if (controller.signal.aborted) {
            const batchHalt = await resolveHaltReason();
            await persistAndPublishChapter();
            return batchHalt === 'paused' ? { paused: true as const } : { cancelled: true as const };
          }
          const batch = pending.slice(offset, offset + BATCH_SIZE);
          const startPos = sourcePosByIndex.get(batch[0].index) ?? -1;
          const contextBefore = startPos > 0
            ? source.slice(Math.max(0, startPos - 3), startPos).map((part) => ({
                source: part.text,
                translated: nextParagraphs[part.index],
              }))
            : undefined;
          try {
            const translated = await translator.translate(batch, {
              contextBefore,
              chapterTitle: chapter.title,
            });
            Object.assign(nextParagraphs, translated);
            translatedAnyInChapter = true;
            // Persist and notify open desktop reader tabs after every batch so
            // newly translated paragraphs appear live without re-running models.
            await persistAndPublishChapter();
          } catch (error) {
            const aborted = controller.signal.aborted ? await resolveHaltReason() : await stopped();
            if (aborted) {
              await persistAndPublishChapter();
              return aborted === 'paused' ? { paused: true as const } : { cancelled: true as const };
            }
            throw error;
          }
        }
      }

      completed += 1;
      if (translatedAnyInChapter) {
        newlyTranslatedSinceSync += 1;
      }
      const haltAfterChapter = await stopped();
      if (haltAfterChapter) return haltAfterChapter === 'paused' ? { paused: true as const } : { cancelled: true as const };
      if (translatedAnyInChapter || completed === totalChapters) {
        latestTranslationBytes = await measureCurrentTranslationBytes() ?? latestTranslationBytes;
      }
      emitProgress(
        'translating',
        completed / totalChapters,
        translate('正在翻译第 {current}/{total} 章', { current: completed, total: totalChapters }),
        completed === totalChapters,
        {
          bookId: book.id,
          language,
          ...(packId ? { packId } : {}),
          completedChapters: completed,
          totalChapters,
          ...(latestTranslationBytes ? { totalBytes: latestTranslationBytes } : {}),
        },
      );
      if (completed % 3 === 0 || completed === totalChapters) {
        await updateDesktopComputeJobStatus(job.id, {
          status: 'running',
          completedChapters: completed,
          totalChapters,
          translationEngine: engine,
          ...(translationModel ? { translationModel } : {}),
          translationGlossaryCount,
          ...(packId ? { translationPackId: packId } : {}),
          ...(latestTranslationBytes ? { totalBytes: latestTranslationBytes } : {}),
        });
      }
      // Push translated chapters progressively to cloud and ping mobile peers:
      // immediately after the first newly translated chapter (usually the one
      // the user is reading), then every 2 chapters or 35 seconds.
      if (
        completed < totalChapters &&
        newlyTranslatedSinceSync > 0 &&
        onCheckpointSync &&
        (
          !hasCheckpointSynced ||
          newlyTranslatedSinceSync >= 2 ||
          Date.now() - lastCheckpointSyncAt >= 35_000
        )
      ) {
        hasCheckpointSynced = true;
        newlyTranslatedSinceSync = 0;
        lastCheckpointSyncAt = Date.now();
        triggerProgressiveCheckpointSync();
      }
    }

    if (checkpointSyncInFlight) {
      await checkpointSyncInFlight;
    }

    const finishedHalt = await stopped();
    if (finishedHalt) {
      return finishedHalt === 'paused' ? { paused: true as const } : { cancelled: true as const };
    }
    const finalTranslationBytes = await measureCurrentTranslationBytes() ?? latestTranslationBytes;
    if (packId) {
      await saveBookTranslationPackMeta(book.id, {
        packId,
        language,
        engine,
        ...(translationModel ? { model: translationModel } : {}),
        glossaryCount: translationGlossaryCount,
        createdAt: job.createdAt,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      completedChapters: completed,
      totalChapters,
      translationEngine: engine,
      ...(translationModel ? { translationModel } : {}),
      translationGlossaryCount,
      ...(packId ? { translationPackId: packId } : {}),
      ...(finalTranslationBytes ? { totalBytes: finalTranslationBytes } : {}),
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('《{title}》整书翻译已完成', { title }),
    };
  } finally {
    if (checkpointSyncInFlight) {
      await checkpointSyncInFlight.catch(() => {});
    }
    translator?.dispose();
    unregisterLocalWorkload?.();
  }
}

async function runBookAudiobookJob(
  job: DesktopComputeJob,
  book: BookMeta,
  title: string,
  cloudConnected: boolean,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
  controller: AbortController,
) {
  const packId = job.audiobookPackId!;
  const ttsSettings = await getTtsSettings().catch(() => undefined);
  let localTtsStatus = await getLocalTtsStatus().catch(() => null);
  let engine: 'local_zipvoice' | 'edge' = job.audiobookEngine ?? 'local_zipvoice';
  let activeLocalVariant = normalizeLocalTtsVariant(localTtsStatus?.modelVariant);
  let voice = job.audiobookVoice || (
    engine === 'local_zipvoice'
      ? (activeLocalVariant === 'qwen3' ? (ttsSettings?.localQwenVoice || 'serena') : (ttsSettings?.localVoice || 'news-female'))
      : (ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural')
  );
  const activeSelectableVariant: 'fp32' | 'qwen3' =
    activeLocalVariant === 'qwen3' ? 'qwen3' : 'fp32';
  const explicitVariantRequested = Boolean(
    engine === 'local_zipvoice' && (job.audiobookModelVariant || isQwen3LocalVoice(voice)),
  );
  const requestedVariant: 'fp32' | 'qwen3' =
    job.audiobookModelVariant === 'qwen3' || isQwen3LocalVoice(voice)
      ? 'qwen3'
      : job.audiobookModelVariant
        ? 'fp32'
        : activeSelectableVariant;
  let resolvedActiveVariant: 'fp32' | 'qwen3' = activeSelectableVariant;
  if (engine === 'local_zipvoice' && localTtsStatus?.supported) {
    const canSwitchVariant =
      requestedVariant !== resolvedActiveVariant
      && (!localTtsStatus.installedVariants || localTtsStatus.installedVariants.includes(requestedVariant));
    if (canSwitchVariant) {
      const switched = await setLocalTtsModelVariant(requestedVariant).catch(() => null);
      if (switched) {
        localTtsStatus = switched;
        speechModelDownload.applyStatus(switched);
        activeLocalVariant = normalizeLocalTtsVariant(switched.modelVariant);
        resolvedActiveVariant = activeLocalVariant === 'qwen3' ? 'qwen3' : 'fp32';
      }
    }
  }
  let fellBackToEdge = false;
  if (engine === 'local_zipvoice') {
    const variantReady = Boolean(
      localTtsStatus?.supported
      && localTtsStatus.ready
      && resolvedActiveVariant === requestedVariant,
    );
    if (!variantReady) {
      if (explicitVariantRequested && localTtsStatus?.supported) {
        return {
          ok: false as const,
          error: translate(
            requestedVariant === 'qwen3'
              ? '桌面端尚未下载离线语音 Qwen3 0.6B，请先在桌面端「设置 → 语音朗读」下载。'
              : '桌面端尚未下载离线语音 ZipVoice，请先在桌面端「设置 → 语音朗读」下载。',
          ),
        };
      }
      // Gracefully fall back to Edge Neural if desktop does not support local TTS.
      engine = 'edge';
      voice = narrationVoice(ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural', job.audiobookLanguage ?? null);
      fellBackToEdge = true;
    }
  }
  const audiobookQuality = engine === 'local_zipvoice'
    ? (job.audiobookQuality || ttsSettings?.localQuality || 'balanced')
    : undefined;
  const audiobookModelVariant = engine === 'local_zipvoice'
    ? normalizeLocalTtsVariant(localTtsStatus?.modelVariant)
    : undefined;
  const resolveHaltReason = async (): Promise<'cancelled' | 'paused'> => {
    const latest = await loadDesktopComputeJobs().catch(() => null);
    const current = latest?.jobs.find((item) => item.id === job.id);
    return current?.status === 'paused' ? 'paused' : 'cancelled';
  };

  const stopped = async (): Promise<'cancelled' | 'paused' | null> => {
    if (!controller.signal.aborted && !(await isCancelled())) return null;
    return resolveHaltReason();
  };
  let unregisterLocalWorkload: (() => void) | null = null;
  if (engine === 'local_zipvoice') {
    const variant = normalizeLocalTtsVariant(localTtsStatus?.modelVariant);
    await localModelCoordinator.claim({ kind: 'audiobook', variant });
    const preHalt = await stopped();
    if (preHalt) return preHalt === 'paused' ? { paused: true as const } : { cancelled: true as const };
    unregisterLocalWorkload = localModelCoordinator.registerWorkload({
      id: `desktop-audiobook:${job.id}`,
      kind: 'audiobook',
      variant,
      pause: async () => {
        // Persist 'paused' before aborting/cancelling native synthesis so
        // resolveHaltReason() sees 'paused' and drainQueue() does not
        // immediately re-claim and restart the job in a loop.
        await pauseDesktopComputeJob(job.id).catch(() => {});
        controller.abort();
        void cancelOfflineAudiobookBuild(packId);
      },
    });
  }
  const voiceLabel = fellBackToEdge
    ? getEdgeVoiceById(voice).name
    : (
        job.audiobookVoiceLabel
        || (engine === 'local_zipvoice'
          ? getLocalVoiceById(voice, ttsSettings?.customLocalVoices).name
          : getEdgeVoiceById(voice).name)
        || voice
      );
  const language = (job.audiobookLanguage ?? null) as TranslationLanguage | null;
  const activeTranslationPackRaw = language
    ? (await getBookTranslationPreferences(book.id).catch(() => undefined))?.activePackByLanguage?.[language]
    : undefined;
  const activeTranslationPackId =
    activeTranslationPackRaw
    && activeTranslationPackRaw !== 'default'
    && isValidTranslationPackId(activeTranslationPackRaw)
      ? activeTranslationPackRaw
      : undefined;
  const numSteps = engine === 'local_zipvoice'
    ? localTtsQualitySteps(
        (audiobookQuality as 'fast' | 'balanced' | 'high') ?? 'balanced',
        localTtsStatus?.modelVariant,
      )
    : undefined;
  const customPromptText = engine === 'local_zipvoice'
    ? (voice.startsWith('custom_')
        ? ttsSettings?.customLocalVoices?.find((v) => v.id === voice)?.promptText?.trim() || undefined
        : voice === 'custom'
          ? ttsSettings?.localPromptText?.trim() || undefined
          : undefined)
    : undefined;

  // Prioritize the chapter the user is currently reading and subsequent chapters
  // so finished offline audio is immediately usable while remaining chapters run.
  const startChapterIndex = Math.min(
    Math.max(0, book.totalChapters - 1),
    Math.max(0, Math.floor(book.progress?.chapterIndex ?? 0)),
  );
  const targetIndices = job.audiobookChapterIndices?.length
    ? job.audiobookChapterIndices.filter((i) => i >= 0 && i < book.totalChapters)
    : [
        ...Array.from({ length: Math.max(0, book.totalChapters - startChapterIndex) }, (_, offset) => startChapterIndex + offset),
        ...Array.from({ length: startChapterIndex }, (_, idx) => idx),
      ];
  const totalChapters = targetIndices.length;
  if (totalChapters === 0) {
    return { ok: false as const, error: translate('本书暂无可朗读章节') };
  }

  // Chapter-level resume: keep all already-generated local chapters from prior runs
  // in `chapterInfoByIndex` upfront so incremental manifests never drop prior
  // chapters even when building from the reader's current chapter first.
  const existingManifest = await getLocalOfflineAudiobookManifest(packId).catch(() => null);
  const existingByChapter = new Map<number, OfflineAudiobookChapterInfo>();
  if (existingManifest?.chapters?.length) {
    for (const ch of existingManifest.chapters) {
      existingByChapter.set(ch.chapterIndex, ch);
    }
  }
  const chapterInfoByIndex = new Map<number, OfflineAudiobookChapterInfo>(existingByChapter);
  const targetIndexSet = new Set(targetIndices);
  const completedTargetCount = () => {
    let count = 0;
    for (const idx of chapterInfoByIndex.keys()) {
      if (targetIndexSet.has(idx)) count += 1;
    }
    return count;
  };
  const sortedChapterInfos = () =>
    Array.from(chapterInfoByIndex.values()).sort((a, b) => a.chapterIndex - b.chapterIndex);
  const currentTotalBytes = () => {
    let sum = 0;
    for (const item of chapterInfoByIndex.values()) sum += item.bytes;
    return sum;
  };
  const audiobookProgressExtra = (completedChapters: number) => ({
    bookId: book.id,
    packId,
    language,
    availableChapters: encodeChapterRanges(chapterInfoByIndex.keys()),
    completedChapters,
    totalChapters,
    totalBytes: currentTotalBytes(),
  });
  await updateDesktopComputeJobStatus(job.id, {
    status: 'running',
    audiobookEngine: engine,
    audiobookVoice: voice,
    audiobookVoiceLabel: voiceLabel,
    audiobookQuality,
    audiobookModelVariant,
    completedChapters: completedTargetCount(),
    totalChapters,
    totalBytes: currentTotalBytes(),
  });
  let activeChapterIndex = -1;
  let firstProgressChapter = -1;

  const unlistenBuild = await listenOfflineAudiobookBuildProgress((progress) => {
    if (progress.packId !== packId || progress.chapterIndex !== activeChapterIndex) return;
    if (progress.totalSentences <= 0) return;
    const isFirstForChapter = firstProgressChapter !== progress.chapterIndex;
    if (isFirstForChapter) firstProgressChapter = progress.chapterIndex;
    const chapterFraction = Math.min(1, progress.completedSentences / progress.totalSentences);
    const doneChapters = completedTargetCount();
    emitProgress(
      'synthesizing',
      Math.min(0.99, (doneChapters + chapterFraction) / totalChapters),
      translate('正在合成第 {chapter}/{total} 章（已完成 {done}/{total} 章 · {sent}/{sentences} 句）…', {
        chapter: activeChapterIndex + 1,
        total: totalChapters,
        done: doneChapters,
        sent: progress.completedSentences,
        sentences: progress.totalSentences,
      }),
      isFirstForChapter || progress.completedSentences >= progress.totalSentences,
      audiobookProgressExtra(doneChapters),
    );
  });

  // If offline_audiobook_get_manifest recovered chapters on disk (e.g. a chapter
  // finished locally before an interrupted cloud upload), ensure their files and
  // manifest reach the cloud drive without re-synthesizing a single sentence.
  const syncedExistingChapters = new Set<number>();

  try {
    for (let pos = 0; pos < totalChapters; pos += 1) {
      const halt = await stopped();
      if (halt) {
        return halt === 'paused' ? { paused: true as const } : { cancelled: true as const };
      }
      const chapterIndex = targetIndices[pos];
      activeChapterIndex = chapterIndex;
      const existingInfo = existingByChapter.get(chapterIndex);
      if (existingInfo) {
        chapterInfoByIndex.set(chapterIndex, existingInfo);
        if (cloudConnected && !syncedExistingChapters.has(chapterIndex)) {
          syncedExistingChapters.add(chapterIndex);
          // Best-effort ensure recovered chapters exist in cloud without blocking resume on transient blips.
          if ((job.completedChapters ?? 0) < chapterInfoByIndex.size) {
            await uploadLocalOfflineAudiobookChapter(packId, book.id, chapterIndex).catch(() => {});
          }
        }
        const doneCount = completedTargetCount();
        const totalBytes = currentTotalBytes();
        emitProgress(
          'synthesizing',
          doneCount / totalChapters,
          translate('已跳过已完成第 {chapter} 章（已完成 {done}/{total} 章 · {size}）', {
            chapter: chapterIndex + 1,
            done: doneCount,
            total: totalChapters,
            size: formatPackBytes(totalBytes),
          }),
          pos === 0 || doneCount === totalChapters,
          audiobookProgressExtra(doneCount),
        );
        continue;
      }

      const chapter = await getBookChapter(book.id, chapterIndex);
      if (!chapter) continue;

      let paragraphs: Record<number, string> | undefined;
      if (language) {
        const expectedSignature = chapterSignature(chapterSource(chapter));
        let saved = activeTranslationPackId
          ? await getChapterTranslation(book.id, chapterIndex, language, activeTranslationPackId).catch(() => undefined)
          : undefined;
        if (!saved || saved.signature !== expectedSignature) {
          saved = await getChapterTranslation(book.id, chapterIndex, language).catch(() => undefined);
        }
        if (saved && saved.signature === expectedSignature) {
          paragraphs = saved.paragraphs;
        }
      }
      const sentences = buildChapterSentences(chapter, paragraphs);
      if (sentences.length > 0) {
        const doneBefore = completedTargetCount();
        emitProgress(
          'synthesizing',
          doneBefore / totalChapters,
          translate('正在合成第 {chapter}/{total} 章离线语音（已完成 {done}/{total} 章）…', {
            chapter: chapterIndex + 1,
            total: totalChapters,
            done: doneBefore,
          }),
          true,
          audiobookProgressExtra(doneBefore),
        );
        let info: OfflineAudiobookChapterInfo;
        try {
          info = await buildAndUploadOfflineAudiobookChapter({
            packId,
            bookId: book.id,
            chapterIndex,
            chapterTitle: chapter.title || translate('第 {n} 章', { n: chapterIndex + 1 }),
            engine,
            voice,
            fallbackEdgeVoice: ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural',
            customPromptText,
            numSteps,
            uploadToCloud: cloudConnected,
            sentences: sentences.map((s) => ({
              index: s.index,
              blockIndex: s.blockIndex,
              text: s.text,
            })),
          });
        } catch (err) {
          const halt = await stopped();
          if (halt) {
            return halt === 'paused' ? { paused: true as const } : { cancelled: true as const };
          }
          throw err;
        }
        chapterInfoByIndex.set(chapterIndex, info);
        const totalBytes = currentTotalBytes();

        // Persist & upload incremental manifest (`finalized: false`) so completed
        // chapters can resume cleanly and be played immediately on desktop & mobile.
        await saveOfflineAudiobookManifest(
          {
            version: 1,
            packId,
            bookId: book.id,
            bookTitle: title,
            engine,
            voice,
            voiceLabel,
            language,
            ...(audiobookQuality ? { quality: audiobookQuality } : {}),
            mime: 'audio/mpeg',
            totalChapters,
            totalBytes,
            updatedAt: Date.now(),
            finalized: false,
            chapters: sortedChapterInfos(),
          },
          cloudConnected,
        );
      }

      const doneCount = completedTargetCount();
      const totalBytes = currentTotalBytes();
      emitProgress(
        'synthesizing',
        doneCount / totalChapters,
        translate('已生成第 {chapter} 章（已完成 {done}/{total} 章 · {size}）', {
          chapter: chapterIndex + 1,
          done: doneCount,
          total: totalChapters,
          size: formatPackBytes(totalBytes),
        }),
        true,
        audiobookProgressExtra(doneCount),
      );
      await updateDesktopComputeJobStatus(job.id, {
        status: 'running',
        completedChapters: doneCount,
        totalChapters,
        totalBytes,
      });
    }
  } finally {
    unlistenBuild();
    unregisterLocalWorkload?.();
  }

  const finalChapters = sortedChapterInfos();
  const finalTotalBytes = currentTotalBytes();
  if (finalChapters.length === 0) {
    return { ok: false as const, error: translate('未找到可合成的正文内容') };
  }

  await saveOfflineAudiobookManifest(
    {
      version: 1,
      packId,
      bookId: book.id,
      bookTitle: title,
      engine,
      voice,
      voiceLabel,
      language,
      ...(audiobookQuality ? { quality: audiobookQuality } : {}),
      mime: 'audio/mpeg',
      totalChapters,
      totalBytes: finalTotalBytes,
      updatedAt: Date.now(),
      finalized: true,
      chapters: finalChapters,
    },
    cloudConnected,
  );

  await updateDesktopComputeJobStatus(job.id, {
    status: 'done',
    audiobookEngine: engine,
    audiobookVoice: voice,
    audiobookVoiceLabel: voiceLabel,
    audiobookQuality,
    audiobookModelVariant,
    completedChapters: finalChapters.length,
    totalChapters,
    totalBytes: finalTotalBytes,
    manifestAssetName: `plip-audiobook-v1-${packId}-manifest.json`,
    completedBy: 'desktop',
  });
  return {
    ok: true as const,
    toast: translate('《{title}》离线语音已生成（{size}）', {
      title,
      size: formatPackBytes(finalTotalBytes),
    }),
  };
}

/**
 * Background desktop compute worker (macOS / Windows Tauri only).
 *
 * Watches synced `desktop_compute_jobs_v1` entries and bidirectional device
 * events dispatched from mobile/web devices, executes:
 *  - `youtube_transcript` (yt-dlp + SenseVoice local ASR)
 *  - `youtube_download` (yt-dlp video file, kept on this computer)
 *  - `book_translation` (desktop Hy-MT / LLM / offline whole-book translation)
 *  - `book_audiobook` (desktop ZipVoice HD / Edge TTS -> 32kbps MP3 chapter packs)
 * streams live progress back to mobile, and syncs results to the user's cloud drive.
 */
export function useDesktopComputeWorker({
  books,
  cloudConnected,
  onRefreshLibrary,
  onSyncNow,
  syncJobs,
  onToast,
}: UseDesktopComputeWorkerOptions) {
  const desktop = canRunDesktopComputeJobs();
  // Removals made before the other device was listening never reached it, and
  // this computer often does not have the book, so a library sync cannot carry
  // them. Publish the tombstones once this launch, and once more when a peer
  // announces itself, so a phone that reloads still hears them.
  useEffect(() => {
    if (!desktop || !cloudConnected) return;
    let active = true;
    let sends = 0;
    const publish = () => {
      if (!active || sends >= 2) return;
      sends += 1;
      void loadDesktopComputeJobs().then((store) => {
        if (!active) return;
        const removed = store.removedJobs ?? {};
        const jobIds = Object.keys(removed);
        if (!jobIds.length) return;
        const removedAt = jobIds.reduce((max, id) => Math.max(max, removed[id] ?? 0), 0);
        void emitDeviceEvent('job.cancelled', { jobIds, removed: true, removedAt });
      }).catch(() => {});
    };
    publish();
    const onBus = (ev: Event) => {
      const detail = (ev as CustomEvent<DeviceBusEvent>)?.detail;
      if (detail?.type === 'device.presence' && detail.payload?.online !== false) publish();
    };
    window.addEventListener(DEVICE_BUS_EVENT, onBus);
    return () => {
      active = false;
      window.removeEventListener(DEVICE_BUS_EVENT, onBus);
    };
  }, [cloudConnected, desktop]);
  const activeJobsRef = useRef<Map<string, {
    lane: DesktopWorkerLane;
    kind: DesktopComputeJob['kind'];
    bookId: string;
    controller: AbortController;
    claimVerified: boolean;
    markOwnershipLost: () => void;
  }>>(new Map());
  const schedulerBusyRef = useRef(false);
  const rerunRequestedRef = useRef(false);
  const cancelledJobsRef = useRef<Set<string>>(new Set());
  const peerClaimedRef = useRef<Map<string, number>>(new Map());
  const activeAudiobookRef = useRef<{ jobId: string; packId: string } | null>(null);
  const bgActivityRef = useRef<{ token: number | null; count: number; pending: Promise<void> | null }>({
    token: null,
    count: 0,
    pending: null,
  });
  const booksRef = useRef(books);
  booksRef.current = books;
  const connectedRef = useRef(cloudConnected);
  connectedRef.current = cloudConnected;
  useDesktopLiveTranslationResponder({ booksRef, cloudConnected });
  useDesktopLiveTtsResponder({ cloudConnected });
  const callbacksRef = useRef({ onRefreshLibrary, onSyncNow, syncJobs, onToast });
  callbacksRef.current = { onRefreshLibrary, onSyncNow, syncJobs, onToast };

  useEffect(() => {
    if (!desktop || !cloudConnected) return;
    let disposed = false;

    const acquireBackgroundActivity = async (reason: string) => {
      const state = bgActivityRef.current;
      state.count += 1;
      if (state.count === 1 && state.token == null && !state.pending) {
        state.pending = beginNativeBackgroundActivity(reason)
          .then((token) => {
            if (disposed || bgActivityRef.current.count === 0) {
              if (token != null) void endNativeBackgroundActivity(token);
              return;
            }
            bgActivityRef.current.token = token;
          })
          .finally(() => {
            bgActivityRef.current.pending = null;
          });
      }
    };

    const releaseBackgroundActivity = () => {
      const state = bgActivityRef.current;
      state.count = Math.max(0, state.count - 1);
      if (state.count === 0 && state.token != null) {
        const token = state.token;
        state.token = null;
        void endNativeBackgroundActivity(token);
      }
    };

    const cancelNativeWorkForJob = (jobId: string, info?: { kind: DesktopComputeJob['kind']; bookId: string; controller: AbortController }) => {
      info?.controller.abort();
      if (activeAudiobookRef.current?.jobId === jobId) {
        void cancelOfflineAudiobookBuild(activeAudiobookRef.current.packId);
      }
      if (info?.kind === 'youtube_download') {
        void import('../lib/native/youtube').then(({ cancelYoutubeDownload }) => cancelYoutubeDownload(info.bookId));
      } else if (info?.kind === 'youtube_transcript') {
        void import('../lib/native/youtube').then(({ cancelYoutubeDownload }) => cancelYoutubeDownload(info.bookId));
        void import('../lib/native/localAsr').then(({ cancelLocalAsr }) => cancelLocalAsr(info.bookId));
      }
    };

    const runSingleJob = async (next: DesktopComputeJob, book: BookMeta, lane: DesktopWorkerLane, localDeviceId: string) => {
      const controller = new AbortController();
      let ownershipLost = false;
      let leaseRenewTimer: number | undefined;
      let leaseRenewInFlight = false;
      const activeEntry = {
        lane,
        kind: next.kind,
        bookId: next.bookId,
        controller,
        claimVerified: false,
        markOwnershipLost: () => {
          ownershipLost = true;
        },
      };
      activeJobsRef.current.set(next.id, activeEntry);
      setLocalWorkloadCount('worker_jobs', activeJobsRef.current.size);
      const title = taskBookTitle(next.bookTitle || book.title);
      void acquireBackgroundActivity(`Plip desktop job: ${next.kind}`);
      try {
        cancelledJobsRef.current.delete(next.id);
        await updateDesktopComputeJobStatus(next.id, {
          status: 'running',
          claimedBy: localDeviceId,
          leaseExpiresAt: Date.now() + JOB_LEASE_MS,
        });

        // Push the claim immediately so concurrent desktops resolve ownership
        // through conditional PUT / deterministic tiebreak before running heavy work.
        if (connectedRef.current) {
          try {
            const pushClaim = callbacksRef.current.syncJobs ?? callbacksRef.current.onSyncNow;
            await pushClaim();
          } catch (error) {
            console.warn('Desktop compute claim sync failed, continuing locally:', next.id, error);
          }
        }
        if (disposed || controller.signal.aborted || cancelledJobsRef.current.has(next.id)) {
          return;
        }
        const verifiedStore = normalizeDesktopComputeJobStore(
          await getDesktopComputeJobsStore().catch(() => null),
        );
        const verifiedJob = verifiedStore.jobs.find((item) => item.id === next.id);
        if (
          !verifiedJob
          || verifiedJob.status !== 'running'
          || verifiedJob.claimedBy !== localDeviceId
        ) {
          return;
        }
        activeEntry.claimVerified = true;

        const emitProgress = makeProgressEmitter(next.id);
        // Broadcast verified claim immediately so any sibling desktop backs off.
        emitProgress('starting', 0.02, title, true);
        const isCancelled = async () => {
          if (disposed || controller.signal.aborted || cancelledJobsRef.current.has(next.id)) return true;
          const latest = await loadDesktopComputeJobs().catch(() => null);
          const current = latest?.jobs.find((j) => j.id === next.id);
          if (!current || (current.status === 'running' && current.claimedBy !== localDeviceId)) {
            ownershipLost = true;
            return true;
          }
          return current.status === 'cancelled' || current.status === 'paused';
        };

        leaseRenewTimer = window.setInterval(() => {
          if (disposed || controller.signal.aborted || leaseRenewInFlight) return;
          leaseRenewInFlight = true;
          void (async () => {
            try {
              const renewed = await renewDesktopComputeJobLease(next.id, localDeviceId);
              if (!renewed) {
                const latest = await loadDesktopComputeJobs().catch(() => null);
                const current = latest?.jobs.find((item) => item.id === next.id);
                if (current?.status === 'done' && current.claimedBy === localDeviceId) {
                  return;
                }
                if (!current || (current.status !== 'cancelled' && current.status !== 'paused')) {
                  ownershipLost = true;
                }
                cancelledJobsRef.current.add(next.id);
                cancelNativeWorkForJob(next.id, activeJobsRef.current.get(next.id));
                return;
              }
              if (connectedRef.current && callbacksRef.current.syncJobs) {
                await callbacksRef.current.syncJobs().catch((error) => {
                  console.warn('Desktop compute lease renewal sync failed:', next.id, error);
                });
              }
            } catch (error) {
              console.warn('Desktop compute lease renewal tick failed:', next.id, error);
            } finally {
              leaseRenewInFlight = false;
            }
          })();
        }, JOB_LEASE_RENEW_INTERVAL_MS);

        try {
          let outcome:
            | { ok: true; toast: string }
            | { ok: false; error: string }
            | { cancelled: true }
            | { paused: true };
          if (next.kind === 'youtube_transcript') {
            outcome = await runYoutubeTranscriptJob(next, title, emitProgress, isCancelled);
          } else if (next.kind === 'youtube_download') {
            outcome = await runYoutubeDownloadJob(next, title, emitProgress, isCancelled);
          } else if (next.kind === 'book_translation') {
            outcome = await runBookTranslationJob(
              next,
              book,
              title,
              emitProgress,
              isCancelled,
              controller,
              connectedRef.current ? () => callbacksRef.current.onSyncNow(next.bookId) : undefined,
            );
          } else if (next.kind === 'book_audiobook') {
            activeAudiobookRef.current = next.audiobookPackId
              ? { jobId: next.id, packId: next.audiobookPackId }
              : null;
            try {
              outcome = await runBookAudiobookJob(
                next,
                book,
                title,
                connectedRef.current,
                emitProgress,
                isCancelled,
                controller,
              );
            } finally {
              if (activeAudiobookRef.current?.jobId === next.id) {
                activeAudiobookRef.current = null;
              }
            }
          } else {
            outcome = { paused: true };
          }

          if (leaseRenewTimer !== undefined) {
            window.clearInterval(leaseRenewTimer);
            leaseRenewTimer = undefined;
          }
          if (ownershipLost && !('ok' in outcome && outcome.ok)) {
            return;
          }

          await applyJobOutcome({
            job: next,
            outcome,
            cloudConnected: connectedRef.current,
            onRefreshLibrary: () => callbacksRef.current.onRefreshLibrary(),
            onSyncNow: () => callbacksRef.current.onSyncNow(next.bookId),
            onEvent: (type, payload) => {
              void emitDeviceEvent(type, payload);
            },
            onToast: (message) => callbacksRef.current.onToast(message),
          });
        } catch (error) {
          if (disposed || controller.signal.aborted || ownershipLost) {
            return;
          }
          const message = (error instanceof TranslationLanguageError
            ? translate(error.reason === 'same'
              ? '这本书已经是目标语言，不用翻译。'
              : '没能识别这本书的语言。')
            : localizeNativeError(error)) || translate('桌面任务未完成');
          console.warn('Desktop compute job failed:', next.id, error);
          await updateDesktopComputeJobStatus(next.id, {
            status: 'failed',
            error: message.slice(0, 200),
          });
          let synced = true;
          if (connectedRef.current) {
            const syncFailure = callbacksRef.current.syncJobs ?? (() => callbacksRef.current.onSyncNow(next.bookId));
            const first = await syncFailure();
            synced = first !== false;
            if (!synced) {
              const retry = await syncFailure();
              synced = retry !== false;
            }
          }
          if (synced) {
            void emitDeviceEvent('job.failed', {
              jobId: next.id,
              kind: next.kind,
              bookId: next.bookId,
              error: message.slice(0, 200),
            });
          }
        }
      } finally {
        if (leaseRenewTimer !== undefined) {
          window.clearInterval(leaseRenewTimer);
          leaseRenewTimer = undefined;
        }
        activeJobsRef.current.delete(next.id);
        setLocalWorkloadCount('worker_jobs', activeJobsRef.current.size);
        releaseBackgroundActivity();
        if (!disposed) void drainQueue();
      }
    };

    let lastMissingShelfKey = '';
    let lastMissingShelfPullAt = 0;
    let lastPollSyncAt = Date.now();
    const standbySeenAt = new Map<string, number>();
    let standbyTimer: number | undefined;

    const drainQueue = async () => {
      if (disposed) return;
      if (schedulerBusyRef.current) {
        rerunRequestedRef.current = true;
        return;
      }
      schedulerBusyRef.current = true;
      window.clearTimeout(standbyTimer);
      standbyTimer = undefined;
      // One cloud pull per drain. A book that is still absent afterwards really
      // is not on this computer.
      let pulledMissingShelf = false;
      let shelfOverride: BookMeta[] | null = null;
      let minStandbyDelayMs: number | null = null;
      try {
        while (!disposed) {
          rerunRequestedRef.current = false;
          minStandbyDelayMs = null;
          const now = Date.now();
          for (const [id, until] of peerClaimedRef.current) {
            if (until <= now) peerClaimedRef.current.delete(id);
          }
          const localDeviceId = getOrCreateDeviceId();
          const claimable = (await listClaimableDesktopComputeJobs(localDeviceId)).filter(
            (job) => !peerClaimedRef.current.has(job.id),
          );
          if (disposed) break;
          const claimableIds = new Set(claimable.map((job) => job.id));
          for (const id of Array.from(standbySeenAt.keys())) {
            if (!claimableIds.has(id)) standbySeenAt.delete(id);
          }
          const selfPeer = getSelfDesktopPeerDescriptor();
          const remotePeers = getDeviceBusSnapshot().peers;
          const readyToClaim: DesktopComputeJob[] = [];
          for (const job of claimable) {
            if (!standbySeenAt.has(job.id)) {
              standbySeenAt.set(job.id, now);
            }
            const delayMs = computeDesktopJobClaimDelayMs(
              job,
              selfPeer,
              remotePeers,
              standbySeenAt.get(job.id)!,
              now,
            );
            if (delayMs > 0) {
              minStandbyDelayMs = minStandbyDelayMs === null
                ? delayMs
                : Math.min(minStandbyDelayMs, delayMs);
            } else {
              readyToClaim.push(job);
            }
          }
          const shelf = shelfOverride ?? booksRef.current;
          const bookById = new Map(shelf.map((b) => [b.id, b]));
          const busyLanes = new Set<DesktopWorkerLane>();
          const activeJobIds = new Set<string>();
          const activeBookIds = new Set<string>();
          for (const [id, info] of activeJobsRef.current) {
            busyLanes.add(info.lane);
            activeJobIds.add(id);
            activeBookIds.add(info.bookId);
          }

          let launchedAny = false;
          const rawInstalledPluginIds = getInstalledExternalPluginIdsSync();
          // Prior to initial external-plugin hydration on non-App-Store desktop builds,
          // hold back claiming plugin/YouTube media jobs until `subscribeInstalledExternalPlugins`
          // triggers `kick()` once the installed plugin list is ready.
          const installedPluginIds =
            rawInstalledPluginIds === undefined
            && isTauriApp()
            && import.meta.env.MODE !== 'app-store'
              ? new Set<string>()
              : rawInstalledPluginIds;
          for (const lane of ['cpu', 'io'] as const) {
            if (busyLanes.has(lane)) continue;
            const next = selectNextJobForLane(readyToClaim, shelf, lane, activeJobIds, activeBookIds, installedPluginIds);
            if (!next) continue;
            const book = bookById.get(next.bookId);
            if (!book) continue;
            busyLanes.add(lane);
            activeJobIds.add(next.id);
            activeBookIds.add(next.bookId);
            launchedAny = true;
            void runSingleJob(next, book, lane, localDeviceId);
          }

          if (!launchedAny && activeJobsRef.current.size === 0 && !pulledMissingShelf && connectedRef.current) {
            const waiting = jobsWaitingForShelf(readyToClaim, shelf, installedPluginIds);
            const waitingKey = waiting.map((job) => job.bookId).sort().join(',');
            const nowMs = Date.now();
            const cooledDown =
              waitingKey !== lastMissingShelfKey
              || nowMs - lastMissingShelfPullAt >= MISSING_SHELF_PULL_COOLDOWN_MS;
            if (waiting.length > 0 && cooledDown) {
              pulledMissingShelf = true;
              lastMissingShelfKey = waitingKey;
              lastMissingShelfPullAt = nowMs;
              try {
                await callbacksRef.current.onSyncNow();
                await callbacksRef.current.onRefreshLibrary();
              } catch (error) {
                console.warn('Could not sync the shelf before a desktop job:', error);
              }
              // refreshLibrary updates React state, which has not reached
              // booksRef yet. Read the shelf directly.
              const fresh = await getAllBooks().catch(() => null);
              if (fresh) shelfOverride = fresh;
              window.dispatchEvent(new CustomEvent(DESKTOP_SHELF_CHECKED_EVENT, {
                detail: { bookIds: waiting.map((job) => job.bookId) },
              }));
              continue;
            }
          }
          break;
        }
      } finally {
        schedulerBusyRef.current = false;
        if (!disposed && rerunRequestedRef.current) {
          rerunRequestedRef.current = false;
          void drainQueue();
        } else if (!disposed && minStandbyDelayMs !== null) {
          standbyTimer = window.setTimeout(() => {
            standbyTimer = undefined;
            void drainQueue();
          }, minStandbyDelayMs + 80);
        }
      }
    };

    const abortIfHaltedLocally = () => {
      if (activeJobsRef.current.size === 0) return;
      const localDeviceId = getOrCreateDeviceId();
      void loadDesktopComputeJobs()
        .then((store) => {
          for (const [jobId, info] of activeJobsRef.current) {
            const current = store.jobs.find((item) => item.id === jobId);
            const lostToPeer = info.claimVerified
              && Boolean(current)
              && current?.status === 'running'
              && current?.claimedBy !== localDeviceId;
            if (!current || current.status === 'cancelled' || current.status === 'paused' || lostToPeer) {
              if (!current || lostToPeer) {
                info.markOwnershipLost();
              }
              cancelledJobsRef.current.add(jobId);
              cancelNativeWorkForJob(jobId, info);
            }
          }
        })
        .catch(() => {});
    };

    const kick = () => {
      abortIfHaltedLocally();
      void drainQueue();
    };
    let wakeTimer: number | undefined;
    const onBusEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<DeviceBusEvent>)?.detail;
      if (detail?.type === 'job.cancelled') {
        const jobId = typeof detail.payload?.jobId === 'string' ? detail.payload.jobId : '';
        if (jobId) {
          cancelledJobsRef.current.add(jobId);
          cancelNativeWorkForJob(jobId, activeJobsRef.current.get(jobId));
        }
        return;
      }
      if (detail?.type === 'job.progress') {
        const jobId = typeof detail.payload?.jobId === 'string' ? detail.payload.jobId : '';
        if (jobId && !activeJobsRef.current.has(jobId)) {
          // Another online desktop is actively working on this job.
          peerClaimedRef.current.set(jobId, Date.now() + 90_000);
          standbySeenAt.delete(jobId);
        }
        return;
      }
      if (detail?.type === 'job.completed' || detail?.type === 'job.failed') {
        const jobId = typeof detail.payload?.jobId === 'string' ? detail.payload.jobId : '';
        if (jobId) {
          peerClaimedRef.current.delete(jobId);
          standbySeenAt.delete(jobId);
        }
        return;
      }
      if (detail?.type === 'job.requested') {
        // Let the 400ms library sync pull settle first; jitter reduces double-claim
        // races when two desktops are online. Intake toast is emitted once by
        // runSingleJob via shouldAnnounceIncomingDesktopJob.
        window.clearTimeout(wakeTimer);
        wakeTimer = window.setTimeout(() => {
          wakeTimer = undefined;
          void drainQueue();
        }, 650 + Math.floor(Math.random() * 450));
      }
    };

    kick();
    const unsubPlugins = subscribeInstalledExternalPlugins(kick);
    window.addEventListener('plip:library-synced', kick);
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, kick);
    window.addEventListener(DEVICE_BUS_EVENT, onBusEvent);

    // Fallback periodic cloud sync: when SSE is healthy, sync at most every
    // 15 minutes; when SSE is disconnected, fall back to every 5 minutes.
    const pollId = window.setInterval(() => {
      if (disposed || activeJobsRef.current.size > 0 || !connectedRef.current) return;
      if (navigator.onLine === false) return;
      const busConnected = getDeviceBusSnapshot().connected;
      const interval = busConnected
        ? DESKTOP_POLL_CONNECTED_INTERVAL_MS
        : DESKTOP_POLL_FALLBACK_INTERVAL_MS;
      const nowMs = Date.now();
      if (nowMs - lastPollSyncAt < interval) return;
      lastPollSyncAt = nowMs;
      void callbacksRef.current.onSyncNow();
    }, 60_000);

    return () => {
      disposed = true;
      setLocalWorkloadCount('worker_jobs', 0);
      unsubPlugins();
      for (const [jobId, info] of activeJobsRef.current) {
        cancelNativeWorkForJob(jobId, info);
      }
      const token = bgActivityRef.current.token;
      bgActivityRef.current.token = null;
      bgActivityRef.current.count = 0;
      if (token != null) void endNativeBackgroundActivity(token);
      window.clearTimeout(standbyTimer);
      window.clearTimeout(wakeTimer);
      window.clearInterval(pollId);
      window.removeEventListener('plip:library-synced', kick);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, kick);
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
    };
  }, [cloudConnected, desktop]);
}
