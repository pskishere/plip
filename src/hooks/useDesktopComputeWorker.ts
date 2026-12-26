import { useEffect, useRef } from 'react';
import { translate } from '../lib/i18n';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  listClaimableDesktopComputeJobs,
  loadDesktopComputeJobs,
  updateDesktopComputeJobStatus,
  type DesktopComputeJob,
} from '../lib/media/desktopComputeJobs';
import {
  applyJobOutcome,
  DESKTOP_SHELF_CHECKED_EVENT,
  formatDesktopTaskTitle,
  jobsWaitingForShelf,
  selectNextJobForLane,
  shouldAnnounceIncomingDesktopJob,
  type DesktopWorkerLane,
} from '../lib/media/desktopWorkerPolicy';
import {
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  getDeviceBusSnapshot,
  getOrCreateDeviceId,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import {
  getAiSettings,
  getAllBooks,
  getBookChapter,
  getChapterTranslation,
  getDefaultTranslationPreferences,
  getTtsSettings,
  saveChapterTranslation,
} from '../lib/storage/db';
import {
  chapterSignature,
  chapterSource,
  createChapterTranslator,
  loadBookGlossary,
  TranslationLanguageError,
  normalizeTranslationEngine,
  type TranslationEngine,
  type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  createEmptyChapterTranslation,
  describeChapterSource,
  matchesCachedTranslationEngine,
} from '../lib/ai/wholeBookTranslationCore';
import { buildChapterSentences } from './useAudiobook';
import {
  buildAndUploadOfflineAudiobookChapter,
  cancelOfflineAudiobookBuild,
  formatPackBytes,
  getLocalOfflineAudiobookManifest,
  listenOfflineAudiobookBuildProgress,
  saveOfflineAudiobookManifest,
  type OfflineAudiobookChapterInfo,
} from '../lib/audio/offlineAudiobook';
import {
  beginNativeBackgroundActivity,
  endNativeBackgroundActivity,
  getLocalMtStatus,
  getLocalTtsStatus,
  isTauriApp,
} from '../lib/native/tauriBridge';
import { localTtsQualitySteps, type BookMeta } from '../types/book';
import {
  getInstalledExternalPluginIdsSync,
  subscribeInstalledExternalPlugins,
} from '../lib/native/externalPluginBridge';

const DESKTOP_POLL_FALLBACK_INTERVAL_MS = 5 * 60_000;
const DESKTOP_POLL_CONNECTED_INTERVAL_MS = 15 * 60_000;
const MISSING_SHELF_PULL_COOLDOWN_MS = 60_000;
const PROGRESS_EMIT_INTERVAL_MS = 900;

export interface UseDesktopComputeWorkerOptions {
  books: BookMeta[];
  cloudConnected: boolean;
  onRefreshLibrary: () => Promise<void>;
  onSyncNow: () => Promise<void>;
  onToast: (message: string) => void;
}

function taskBookTitle(raw: string) {
  return formatDesktopTaskTitle(raw);
}

function makeProgressEmitter(jobId: string) {
  let lastEmitAt = 0;
  return (stage: string, progress: number, message?: string, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    lastEmitAt = now;
    void emitDeviceEvent('job.progress', {
      jobId,
      stage,
      progress: Math.max(0, Math.min(1, progress)),
      ...(message ? { message } : {}),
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
    onProgress: (message, percent) => {
      const ratio = typeof percent === 'number' && Number.isFinite(percent)
        ? (percent > 1 ? percent / 100 : percent)
        : 0.15;
      emitProgress('transcribing', ratio, message || title);
    },
  });
  if (await isCancelled()) return { cancelled: true as const };
  if (result.cueCount > 0) {
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      cueCount: result.cueCount,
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
    await downloadYoutubeVideo(job.videoId, job.bookId);
    if (await isCancelled()) return { cancelled: true as const };
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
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
  onCheckpointSync?: () => Promise<void>,
) {
  const language = job.targetLanguage as TranslationLanguage;
  const engine = await resolveDesktopTranslationEngine(job.translationEngine);
  const aiSettings = await getAiSettings().catch(() => undefined);
  const glossary = loadBookGlossary(book.id);
  const totalChapters = Math.max(1, book.totalChapters);

  // Find a non-empty text sample to detect source language cleanly.
  let sample = '';
  for (let i = 0; i < totalChapters && !sample; i += 1) {
    const ch = await getBookChapter(book.id, i);
    if (!ch) continue;
    const desc = describeChapterSource(ch);
    sample = desc.source.slice(0, 6).map((p) => p.text).join('\n');
  }
  if (!sample) {
    return { ok: false as const, error: translate('本书暂无可翻译正文') };
  }
  const translator = await createChapterTranslator(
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

  try {
    const stopped = async (): Promise<'cancelled' | 'paused' | null> => {
      if (!controller.signal.aborted && !(await isCancelled())) return null;
      const latest = await loadDesktopComputeJobs().catch(() => null);
      const current = latest?.jobs.find((item) => item.id === job.id);
      return current?.status === 'paused' ? 'paused' : 'cancelled';
    };
    let completed = 0;
    for (let chapterIndex = 0; chapterIndex < totalChapters; chapterIndex += 1) {
      const halt = await stopped();
      if (halt) return halt === 'paused' ? { paused: true as const } : { cancelled: true as const };
      const chapter = await getBookChapter(book.id, chapterIndex);
      if (!chapter) {
        completed += 1;
        continue;
      }
      const { source, signature } = describeChapterSource(chapter);
      if (source.length === 0) {
        completed += 1;
        continue;
      }
      const existing = await getChapterTranslation(book.id, chapterIndex, language).catch(() => undefined);
      const base = matchesCachedTranslationEngine(existing, signature, engine)
        ? existing!
        : createEmptyChapterTranslation(signature, engine);
      const pending = source.filter((part) => !base.paragraphs[part.index]?.trim());

      if (pending.length > 0) {
        const nextParagraphs = { ...base.paragraphs };
        const BATCH_SIZE = engine === 'llm' ? 14 : 24;
        for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
          const halt = await stopped();
          if (halt) {
            await saveChapterTranslation(book.id, chapterIndex, language, {
              ...base,
              signature,
              paragraphs: nextParagraphs,
            }, { silent: true });
            return halt === 'paused' ? { paused: true as const } : { cancelled: true as const };
          }
          const batch = pending.slice(offset, offset + BATCH_SIZE);
          const startPos = source.findIndex((part) => part.index === batch[0].index);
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
          } catch (error) {
            const aborted = await stopped();
            if (aborted) {
              await saveChapterTranslation(book.id, chapterIndex, language, {
                ...base,
                signature,
                paragraphs: nextParagraphs,
              }, { silent: true });
              return aborted === 'paused' ? { paused: true as const } : { cancelled: true as const };
            }
            throw error;
          }
        }
        // Suppress per-chapter mutation sync storms during whole-book translation;
        // we checkpoint-sync every 10 chapters and once on pause/completion.
        await saveChapterTranslation(book.id, chapterIndex, language, {
          ...base,
          signature,
          paragraphs: nextParagraphs,
        }, { silent: true });
      }

      completed += 1;
      const haltAfterChapter = await stopped();
      if (haltAfterChapter) return haltAfterChapter === 'paused' ? { paused: true as const } : { cancelled: true as const };
      emitProgress(
        'translating',
        completed / totalChapters,
        translate('正在翻译第 {current}/{total} 章', { current: completed, total: totalChapters }),
        completed === totalChapters,
      );
      if (completed % 3 === 0 || completed === totalChapters) {
        await updateDesktopComputeJobStatus(job.id, {
          status: 'running',
          completedChapters: completed,
          totalChapters,
        });
      }
      if (completed < totalChapters && completed % 10 === 0 && onCheckpointSync) {
        void onCheckpointSync();
      }
    }

    const finishedHalt = await stopped();
    if (finishedHalt) {
      return finishedHalt === 'paused' ? { paused: true as const } : { cancelled: true as const };
    }
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      completedChapters: completed,
      totalChapters,
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('《{title}》整书翻译已完成', { title }),
    };
  } finally {
    translator.dispose();
  }
}

async function runBookAudiobookJob(
  job: DesktopComputeJob,
  book: BookMeta,
  title: string,
  cloudConnected: boolean,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
) {
  const packId = job.audiobookPackId!;
  const ttsSettings = await getTtsSettings().catch(() => undefined);
  const localTtsStatus = await getLocalTtsStatus().catch(() => null);
  let engine: 'local_zipvoice' | 'edge' = job.audiobookEngine ?? 'local_zipvoice';
  let voice = job.audiobookVoice || (engine === 'local_zipvoice' ? (ttsSettings?.localVoice || 'zh_female') : (ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural'));
  if (engine === 'local_zipvoice' && !(localTtsStatus?.supported && localTtsStatus.ready)) {
    // Gracefully fall back to Edge Neural if desktop hasn't installed ZipVoice yet.
    engine = 'edge';
    voice = ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural';
  }
  const voiceLabel = job.audiobookVoiceLabel || voice;
  const language = (job.audiobookLanguage ?? null) as TranslationLanguage | null;
  const numSteps = engine === 'local_zipvoice'
    ? localTtsQualitySteps(ttsSettings?.localQuality ?? 'balanced', localTtsStatus?.modelVariant)
    : undefined;
  const customPromptText = engine === 'local_zipvoice'
    ? (voice.startsWith('custom_')
        ? ttsSettings?.customLocalVoices?.find((v) => v.id === voice)?.promptText?.trim() || undefined
        : voice === 'custom'
          ? ttsSettings?.localPromptText?.trim() || undefined
          : undefined)
    : undefined;

  const targetIndices = job.audiobookChapterIndices?.length
    ? job.audiobookChapterIndices.filter((i) => i >= 0 && i < book.totalChapters)
    : Array.from({ length: book.totalChapters }, (_, i) => i);
  const totalChapters = targetIndices.length;
  if (totalChapters === 0) {
    return { ok: false as const, error: translate('本书暂无可朗读章节') };
  }

  // Chapter-level resume: keep already-generated local chapters from prior runs
  // and skip straight to remaining chapters without redoing hours of TTS.
  const existingManifest = await getLocalOfflineAudiobookManifest(packId).catch(() => null);
  const existingByChapter = new Map<number, OfflineAudiobookChapterInfo>();
  if (existingManifest?.chapters?.length) {
    for (const ch of existingManifest.chapters) {
      existingByChapter.set(ch.chapterIndex, ch);
    }
  }
  const chapterInfos: OfflineAudiobookChapterInfo[] = [];
  let totalBytes = 0;
  let activeChapterPos = 0;
  let activeChapterIndex = -1;

  const unlistenBuild = await listenOfflineAudiobookBuildProgress((progress) => {
    if (progress.packId !== packId || progress.chapterIndex !== activeChapterIndex) return;
    if (progress.totalSentences <= 0) return;
    const chapterFraction = Math.min(1, progress.completedSentences / progress.totalSentences);
    emitProgress(
      'synthesizing',
      (activeChapterPos + chapterFraction) / totalChapters,
      translate('正在合成第 {current}/{total} 章（{done}/{sentences} 句）…', {
        current: activeChapterPos + 1,
        total: totalChapters,
        done: progress.completedSentences,
        sentences: progress.totalSentences,
      }),
    );
  });

  try {
    for (let pos = 0; pos < totalChapters; pos += 1) {
      if (await isCancelled()) {
        return { cancelled: true as const };
      }
      const chapterIndex = targetIndices[pos];
      activeChapterPos = pos;
      activeChapterIndex = chapterIndex;
      const existingInfo = existingByChapter.get(chapterIndex);
      if (existingInfo) {
        chapterInfos.push(existingInfo);
        totalBytes += existingInfo.bytes;
        const doneCount = pos + 1;
        emitProgress(
          'synthesizing',
          doneCount / totalChapters,
          translate('已跳过已完成章节（{current}/{total} 章 · {size}）', {
            current: doneCount,
            total: totalChapters,
            size: formatPackBytes(totalBytes),
          }),
        );
        continue;
      }

      const chapter = await getBookChapter(book.id, chapterIndex);
      if (!chapter) continue;

      let paragraphs: Record<number, string> | undefined;
      if (language) {
        const saved = await getChapterTranslation(book.id, chapterIndex, language).catch(() => undefined);
        if (saved && saved.signature === chapterSignature(chapterSource(chapter))) {
          paragraphs = saved.paragraphs;
        }
      }
      const sentences = buildChapterSentences(chapter, paragraphs);
      if (sentences.length > 0) {
        emitProgress(
          'synthesizing',
          pos / totalChapters,
          translate('正在合成第 {current}/{total} 章离线语音…', {
            current: pos + 1,
            total: totalChapters,
          }),
          true,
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
          if (await isCancelled()) {
            return { cancelled: true as const };
          }
          throw err;
        }
        chapterInfos.push(info);
        totalBytes += info.bytes;

        // Persist & upload incremental manifest (`finalized: false`) so completed
        // chapters can resume cleanly without prematurely marking the book done.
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
            mime: 'audio/mpeg',
            totalChapters,
            totalBytes,
            updatedAt: Date.now(),
            finalized: false,
            chapters: chapterInfos,
          },
          cloudConnected,
        );
      }

      const doneCount = pos + 1;
      emitProgress(
        'synthesizing',
        doneCount / totalChapters,
        translate('已生成 {current}/{total} 章（{size}）', {
          current: doneCount,
          total: totalChapters,
          size: formatPackBytes(totalBytes),
        }),
        true,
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
  }

  if (chapterInfos.length === 0) {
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
      mime: 'audio/mpeg',
      totalChapters,
      totalBytes,
      updatedAt: Date.now(),
      finalized: true,
      chapters: chapterInfos,
    },
    cloudConnected,
  );

  await updateDesktopComputeJobStatus(job.id, {
    status: 'done',
    completedChapters: chapterInfos.length,
    totalChapters,
    totalBytes,
    manifestAssetName: `plip-audiobook-v1-${packId}-manifest.json`,
    completedBy: 'desktop',
  });
  return {
    ok: true as const,
    toast: translate('《{title}》离线语音已生成（{size}）', {
      title,
      size: formatPackBytes(totalBytes),
    }),
  };
}

const INTAKE_TOAST_STORAGE_KEY = 'plip:desktop-intake-toasts';
const MAX_INTAKE_TOASTS = 200;

function incomingJobToastToken(job: { id: string; createdAt: number }): string {
  return `${job.id}:${job.createdAt}`;
}

function intakeToastAlreadyShown(token: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(INTAKE_TOAST_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(list) && list.includes(token);
  } catch {
    return false;
  }
}

function rememberIntakeToast(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(INTAKE_TOAST_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    const list = Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
    if (!list.includes(token)) list.push(token);
    window.localStorage.setItem(INTAKE_TOAST_STORAGE_KEY, JSON.stringify(list.slice(-MAX_INTAKE_TOASTS)));
  } catch {
    // A full disk should not block the job itself.
  }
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
  const activeJobsRef = useRef<Map<string, { lane: DesktopWorkerLane; kind: DesktopComputeJob['kind']; bookId: string; controller: AbortController }>>(new Map());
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
  const callbacksRef = useRef({ onRefreshLibrary, onSyncNow, onToast });
  callbacksRef.current = { onRefreshLibrary, onSyncNow, onToast };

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
      activeJobsRef.current.set(next.id, { lane, kind: next.kind, bookId: next.bookId, controller });
      const title = taskBookTitle(next.bookTitle || book.title);
      void acquireBackgroundActivity(`Plip desktop job: ${next.kind}`);
      try {
        const intakeToken = incomingJobToastToken(next);
        const announceIntake = shouldAnnounceIncomingDesktopJob(
          next,
          localDeviceId,
          intakeToastAlreadyShown(intakeToken),
        );
        rememberIntakeToast(intakeToken);
        cancelledJobsRef.current.delete(next.id);
        await updateDesktopComputeJobStatus(next.id, {
          status: 'running',
          claimedBy: localDeviceId,
        });
        const emitProgress = makeProgressEmitter(next.id);
        // Broadcast claim immediately so any sibling desktop backs off.
        emitProgress('starting', 0.02, title, true);
        const isCancelled = async () => {
          if (disposed || controller.signal.aborted || cancelledJobsRef.current.has(next.id)) return true;
          const latest = await loadDesktopComputeJobs().catch(() => null);
          const current = latest?.jobs.find((j) => j.id === next.id);
          return current?.status === 'cancelled' || current?.status === 'paused';
        };

        if (announceIntake && next.kind === 'youtube_transcript') {
          callbacksRef.current.onToast(
            translate('收到其他设备任务，正在为《{title}》生成字幕…', { title }),
          );
        } else if (announceIntake && next.kind === 'youtube_download') {
          callbacksRef.current.onToast(
            translate('收到其他设备任务，正在为《{title}》下载视频…', { title }),
          );
        } else if (announceIntake && next.kind === 'book_translation') {
          callbacksRef.current.onToast(
            translate('收到其他设备任务，正在为《{title}》翻译整本书…', { title }),
          );
        } else if (announceIntake && next.kind === 'book_audiobook') {
          callbacksRef.current.onToast(
            translate('收到其他设备任务，正在为《{title}》生成离线语音…', { title }),
          );
        }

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
              connectedRef.current ? () => callbacksRef.current.onSyncNow() : undefined,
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
              );
            } finally {
              if (activeAudiobookRef.current?.jobId === next.id) {
                activeAudiobookRef.current = null;
              }
            }
          } else {
            outcome = { paused: true };
          }

          await applyJobOutcome({
            job: next,
            outcome,
            cloudConnected: connectedRef.current,
            onRefreshLibrary: () => callbacksRef.current.onRefreshLibrary(),
            onSyncNow: () => callbacksRef.current.onSyncNow(),
            onEvent: (type, payload) => {
              void emitDeviceEvent(type, payload);
            },
            onToast: (message) => callbacksRef.current.onToast(message),
          });
        } catch (error) {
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
          if (connectedRef.current) {
            await callbacksRef.current.onSyncNow();
          }
          void emitDeviceEvent('job.failed', {
            jobId: next.id,
            kind: next.kind,
            bookId: next.bookId,
            error: message.slice(0, 200),
          });
        }
      } finally {
        activeJobsRef.current.delete(next.id);
        releaseBackgroundActivity();
        if (!disposed) void drainQueue();
      }
    };

    let lastMissingShelfKey = '';
    let lastMissingShelfPullAt = 0;
    let lastPollSyncAt = Date.now();

    const drainQueue = async () => {
      if (disposed) return;
      if (schedulerBusyRef.current) {
        rerunRequestedRef.current = true;
        return;
      }
      schedulerBusyRef.current = true;
      // One cloud pull per drain. A book that is still absent afterwards really
      // is not on this computer.
      let pulledMissingShelf = false;
      let shelfOverride: BookMeta[] | null = null;
      try {
        while (!disposed) {
          rerunRequestedRef.current = false;
          const now = Date.now();
          for (const [id, until] of peerClaimedRef.current) {
            if (until <= now) peerClaimedRef.current.delete(id);
          }
          const localDeviceId = getOrCreateDeviceId();
          const claimable = (await listClaimableDesktopComputeJobs(localDeviceId)).filter(
            (job) => !peerClaimedRef.current.has(job.id),
          );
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
            const next = selectNextJobForLane(claimable, shelf, lane, activeJobIds, activeBookIds, installedPluginIds);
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
            const waiting = jobsWaitingForShelf(claimable, shelf, installedPluginIds);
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
        }
      }
    };

    const abortIfHaltedLocally = () => {
      if (activeJobsRef.current.size === 0) return;
      void loadDesktopComputeJobs()
        .then((store) => {
          for (const [jobId, info] of activeJobsRef.current) {
            const current = store.jobs.find((item) => item.id === jobId);
            if (!current || current.status === 'cancelled' || current.status === 'paused') {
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
        }
        return;
      }
      if (detail?.type === 'job.completed' || detail?.type === 'job.failed') {
        const jobId = typeof detail.payload?.jobId === 'string' ? detail.payload.jobId : '';
        if (jobId) peerClaimedRef.current.delete(jobId);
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
      unsubPlugins();
      for (const info of activeJobsRef.current.values()) {
        info.controller.abort();
      }
      const token = bgActivityRef.current.token;
      bgActivityRef.current.token = null;
      bgActivityRef.current.count = 0;
      if (token != null) void endNativeBackgroundActivity(token);
      window.clearTimeout(wakeTimer);
      window.clearInterval(pollId);
      window.removeEventListener('plip:library-synced', kick);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, kick);
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
    };
  }, [cloudConnected, desktop]);
}
