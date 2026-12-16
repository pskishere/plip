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
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  getOrCreateDeviceId,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import {
  getAiSettings,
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
import { getLocalMtStatus, getLocalTtsStatus } from '../lib/native/tauriBridge';
import { localTtsQualitySteps, type BookMeta } from '../types/book';

const DESKTOP_POLL_SYNC_INTERVAL_MS = 120_000;
const PROGRESS_EMIT_INTERVAL_MS = 900;

export interface UseDesktopComputeWorkerOptions {
  books: BookMeta[];
  cloudConnected: boolean;
  onRefreshLibrary: () => Promise<void>;
  onSyncNow: () => Promise<void>;
  onToast: (message: string) => void;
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
) {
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
  if (result.cueCount > 0) {
    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      cueCount: result.cueCount,
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('已为「{title}」生成字幕（{count} 句）并同步至云端', {
        title,
        count: result.cueCount,
      }),
    };
  }
  return { ok: false as const, error: translate('未识别到有效语音内容') };
}

async function runBookTranslationJob(
  job: DesktopComputeJob,
  book: BookMeta,
  title: string,
  emitProgress: ReturnType<typeof makeProgressEmitter>,
  isCancelled: () => Promise<boolean>,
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

  const controller = new AbortController();
  const translator = await createChapterTranslator(
    book.language,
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
    let completed = 0;
    for (let chapterIndex = 0; chapterIndex < totalChapters; chapterIndex += 1) {
      if (await isCancelled()) {
        return { cancelled: true as const };
      }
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
          const batch = pending.slice(offset, offset + BATCH_SIZE);
          const startPos = source.findIndex((part) => part.index === batch[0].index);
          const contextBefore = startPos > 0
            ? source.slice(Math.max(0, startPos - 3), startPos).map((part) => ({
                source: part.text,
                translated: nextParagraphs[part.index],
              }))
            : undefined;
          const translated = await translator.translate(batch, {
            contextBefore,
            chapterTitle: chapter.title,
          });
          Object.assign(nextParagraphs, translated);
        }
        await saveChapterTranslation(book.id, chapterIndex, language, {
          ...base,
          signature,
          paragraphs: nextParagraphs,
        });
      }

      completed += 1;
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
    }

    await updateDesktopComputeJobStatus(job.id, {
      status: 'done',
      completedChapters: completed,
      totalChapters,
      completedBy: 'desktop',
    });
    return {
      ok: true as const,
      toast: translate('已为「{title}」完成整书翻译并同步至云端', { title }),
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
  let engine: 'local_zipvoice' | 'edge' | 'omnivoice' = job.audiobookEngine ?? 'local_zipvoice';
  let voice = job.audiobookVoice
    || (engine === 'omnivoice'
      ? 'omnivoice-default'
      : engine === 'local_zipvoice'
        ? (ttsSettings?.localVoice || 'zh_female')
        : (ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural'));
  if (engine === 'local_zipvoice' && !(localTtsStatus?.supported && localTtsStatus.ready)) {
    // Gracefully fall back to Edge Neural if desktop hasn't installed ZipVoice yet.
    engine = 'edge';
    voice = ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural';
  }
  const voiceLabel = job.audiobookVoiceLabel || voice;
  const language = (job.audiobookLanguage ?? null) as TranslationLanguage | null;
  const numSteps = engine === 'local_zipvoice'
    ? localTtsQualitySteps(ttsSettings?.localQuality ?? 'balanced', localTtsStatus?.modelVariant)
    : engine === 'omnivoice'
      ? 16
      : undefined;
  const customPromptText = engine === 'omnivoice'
    ? (ttsSettings?.localPromptText?.trim() || undefined)
    : engine === 'local_zipvoice'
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
    toast: translate('已为「{title}」生成离线语音包（{size}）并上传至云端', {
      title,
      size: formatPackBytes(totalBytes),
    }),
  };
}

/**
 * Background desktop compute worker (macOS / Windows Tauri only).
 *
 * Watches synced `desktop_compute_jobs_v1` entries and bidirectional device
 * events dispatched from mobile/web devices, executes:
 *  - `youtube_transcript` (yt-dlp + SenseVoice local ASR)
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
  const runningRef = useRef(false);
  const rerunRequestedRef = useRef(false);
  const cancelledJobsRef = useRef<Set<string>>(new Set());
  const activeAudiobookRef = useRef<{ jobId: string; packId: string } | null>(null);
  const booksRef = useRef(books);
  booksRef.current = books;
  const connectedRef = useRef(cloudConnected);
  connectedRef.current = cloudConnected;
  const callbacksRef = useRef({ onRefreshLibrary, onSyncNow, onToast });
  callbacksRef.current = { onRefreshLibrary, onSyncNow, onToast };

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;

    const drainQueue = async () => {
      if (disposed) return;
      if (runningRef.current) {
        rerunRequestedRef.current = true;
        return;
      }
      runningRef.current = true;
      try {
        while (!disposed) {
          rerunRequestedRef.current = false;
          const localDeviceId = getOrCreateDeviceId();
          const claimable = await listClaimableDesktopComputeJobs(localDeviceId);
          const bookById = new Map(booksRef.current.map((b) => [b.id, b]));
          const next = claimable.find((job) => bookById.has(job.bookId));
          if (!next) break;

          const book = bookById.get(next.bookId)!;
          const title = next.bookTitle || book.title;
          cancelledJobsRef.current.delete(next.id);
          await updateDesktopComputeJobStatus(next.id, {
            status: 'running',
            claimedBy: localDeviceId,
          });
          const emitProgress = makeProgressEmitter(next.id);
          emitProgress('starting', 0.02, title, true);
          const isCancelled = async () => {
            if (disposed || cancelledJobsRef.current.has(next.id)) return true;
            const latest = await loadDesktopComputeJobs().catch(() => null);
            const current = latest?.jobs.find((j) => j.id === next.id);
            return current?.status === 'cancelled';
          };

          if (next.kind === 'youtube_transcript') {
            callbacksRef.current.onToast(
              translate('收到云端任务，正在为「{title}」生成字幕…', { title }),
            );
          } else if (next.kind === 'book_translation') {
            callbacksRef.current.onToast(
              translate('收到云端任务，正在为「{title}」翻译整本书…', { title }),
            );
          } else if (next.kind === 'book_audiobook') {
            callbacksRef.current.onToast(
              translate('收到云端任务，正在为「{title}」生成离线语音包…', { title }),
            );
          }

          try {
            let outcome:
              | { ok: true; toast: string }
              | { ok: false; error: string }
              | { cancelled: true };
            if (next.kind === 'youtube_transcript') {
              outcome = await runYoutubeTranscriptJob(next, title, emitProgress);
            } else if (next.kind === 'book_translation') {
              outcome = await runBookTranslationJob(next, book, title, emitProgress, isCancelled);
            } else {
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
            }

            if ('cancelled' in outcome) {
              if (connectedRef.current) {
                await callbacksRef.current.onSyncNow();
              }
              void emitDeviceEvent('job.cancelled', {
                jobId: next.id,
                kind: next.kind,
                bookId: next.bookId,
              });
              callbacksRef.current.onToast(translate('已取消「{title}」的桌面任务', { title }));
            } else if (outcome.ok) {
              await callbacksRef.current.onRefreshLibrary();
              if (connectedRef.current) {
                await callbacksRef.current.onSyncNow();
              }
              void emitDeviceEvent('job.completed', {
                jobId: next.id,
                kind: next.kind,
                bookId: next.bookId,
              });
              callbacksRef.current.onToast(outcome.toast);
            } else {
              await updateDesktopComputeJobStatus(next.id, {
                status: 'failed',
                error: outcome.error,
              });
              if (connectedRef.current) {
                await callbacksRef.current.onSyncNow();
              }
              void emitDeviceEvent('job.failed', {
                jobId: next.id,
                kind: next.kind,
                bookId: next.bookId,
                error: outcome.error,
              });
            }
          } catch (error) {
            const message = localizeNativeError(error) || translate('桌面计算任务执行失败');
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

          if (!rerunRequestedRef.current) {
            continue;
          }
        }
      } finally {
        runningRef.current = false;
        if (!disposed && rerunRequestedRef.current) {
          rerunRequestedRef.current = false;
          void drainQueue();
        }
      }
    };

    const kick = () => {
      void drainQueue();
    };
    let wakeTimer: number | undefined;
    const onBusEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<DeviceBusEvent>)?.detail;
      if (detail?.type === 'job.cancelled') {
        const jobId = typeof detail.payload?.jobId === 'string' ? detail.payload.jobId : '';
        if (jobId) {
          cancelledJobsRef.current.add(jobId);
          if (activeAudiobookRef.current?.jobId === jobId) {
            void cancelOfflineAudiobookBuild(activeAudiobookRef.current.packId);
          }
        }
        return;
      }
      if (detail?.type === 'job.requested') {
        // A person at this desk deserves to know the moment a phone sends
        // work over; the tray takes it from here.
        const requestedByMobile =
          detail.payload?.requestedBy === 'ios' ||
          detail.payload?.requestedBy === 'android' ||
          detail.payload?.requestedBy === 'web';
        if (requestedByMobile) {
          const bookId = typeof detail.payload?.bookId === 'string' ? detail.payload.bookId : '';
          const title = booksRef.current.find((b) => b.id === bookId)?.title || '';
          callbacksRef.current.onToast(
            title
              ? translate('手机发来了「{title}」的任务，本机开始处理', { title })
              : translate('手机发来了新任务，本机开始处理', {}),
          );
        }
        // Small jitter reduces double-claim races when two desktops are online.
        window.clearTimeout(wakeTimer);
        wakeTimer = window.setTimeout(() => {
          wakeTimer = undefined;
          void drainQueue();
        }, 150 + Math.floor(Math.random() * 300));
      }
    };

    kick();
    window.addEventListener('plip:library-synced', kick);
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, kick);
    window.addEventListener(DEVICE_BUS_EVENT, onBusEvent);

    // Fallback periodic cloud sync in case SSE was temporarily interrupted.
    const pollId = window.setInterval(() => {
      if (disposed || runningRef.current || !connectedRef.current) return;
      if (navigator.onLine === false) return;
      void callbacksRef.current.onSyncNow();
    }, DESKTOP_POLL_SYNC_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearTimeout(wakeTimer);
      window.clearInterval(pollId);
      window.removeEventListener('plip:library-synced', kick);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, kick);
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
    };
  }, [desktop, books.length]);
}
