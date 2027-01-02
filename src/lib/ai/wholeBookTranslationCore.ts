import type {
  BookTranslationContext, ChapterTranslation, TranslateBatchOptions, TranslationEngine, TranslationLanguage,
  TranslationPackMeta,
} from './translationTypes';
import { resolveTranslationModelLabel } from '../media/resourceMeta';
import type { AiSettings, ChapterData } from '../../types/book';

const WHOLE_BOOK_LLM_PROMPT_VERSION = 2;
const DEFAULT_PACK_ID = 'default';

export type TranslationProblem =
  | 'same'
  | 'unknown'
  | 'unsupported'
  | 'download'
  | 'ai_unconfigured'
  | 'hy_mt_not_ready'
  | 'engine';

export type WholeBookJobPhase = 'running' | 'paused' | 'completed' | 'error';

export interface WholeBookProgress {
  bookId: string;
  bookTitle?: string;
  engine: TranslationEngine;
  language: TranslationLanguage;
  packId?: string;
  modelName?: string;
  glossaryCount?: number;
  totalBytes?: number;
  phase: WholeBookJobPhase;
  completed: number;
  total: number;
  /** Paragraphs completed in the chapter currently being translated. */
  chapterCompleted?: number;
  /** Total translatable paragraphs in the chapter currently being translated. */
  chapterTotal?: number;
  waiting?: 'offline' | 'background';
  problem?: TranslationProblem;
}

export function wholeBookProgressPercent(
  job: Pick<WholeBookProgress, 'completed' | 'total' | 'chapterCompleted' | 'chapterTotal' | 'phase'>,
): number {
  if (job.phase === 'completed') return 100;
  if (job.total <= 0) return 0;
  const chapterFraction =
    job.chapterTotal && job.chapterTotal > 0 && job.chapterCompleted != null && job.completed < job.total
      ? Math.max(0, Math.min(0.99, job.chapterCompleted / job.chapterTotal))
      : 0;
  return Math.max(0, Math.min(99, Math.round(((job.completed + chapterFraction) / job.total) * 100)));
}

export interface ChapterTranslationUpdate {
  bookId: string;
  engine: TranslationEngine;
  language: TranslationLanguage;
  packId?: string;
  chapterIndex: number;
  translation: ChapterTranslation;
}

export interface StartWholeBookTranslationOptions {
  bookId: string;
  totalChapters: number;
  startChapterIndex: number;
  knownChapters?: readonly (ChapterData | undefined)[];
  bookLanguage?: string | string[];
  language: TranslationLanguage;
  engine: TranslationEngine;
  packId?: string;
  aiSettings?: AiSettings;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor' | 'glossary'>;
}

interface ChapterSourceEntry {
  index: number;
  text: string;
}

interface ChapterTranslatorHandle {
  translate: (
    source: ChapterSourceEntry[],
    translateOptions?: TranslateBatchOptions,
  ) => Promise<Record<number, string>>;
  dispose: () => void;
}

interface WholeBookTranslationDeps {
  getBookChapter: (bookId: string, chapterIndex: number) => Promise<ChapterData | undefined>;
  getChapterTranslation: (
    bookId: string,
    chapterIndex: number,
    language: TranslationLanguage,
    packId?: string,
  ) => Promise<ChapterTranslation | undefined>;
  saveChapterTranslation: (
    bookId: string,
    chapterIndex: number,
    language: TranslationLanguage,
    translation: ChapterTranslation,
    options?: { silent?: boolean; packId?: string },
  ) => Promise<unknown>;
  savePackMeta?: (bookId: string, meta: TranslationPackMeta) => Promise<void>;
  onSyncCheckpoint?: (
    bookId: string,
    reason: 'checkpoint' | 'completed' | 'paused' | 'error',
  ) => void;
  createChapterTranslator: (
    bookLanguage: string | string[] | undefined,
    sample: string,
    language: TranslationLanguage,
    signal: AbortSignal,
    options?: { engine?: TranslationEngine; aiSettings?: AiSettings; bookContext?: BookTranslationContext },
  ) => Promise<ChapterTranslatorHandle>;
  beginBackgroundActivity: (reason: string) => Promise<number | null>;
  endBackgroundActivity: (token: number | null | undefined) => Promise<void>;
  beforeStartEngine?: (engine: TranslationEngine, signal: AbortSignal) => Promise<void>;
  isOnline: () => boolean;
  isHidden: () => boolean;
  subscribeResumeSignals: (listener: () => void) => () => void;
}

const chapterSources = new WeakMap<ChapterData, { source: ChapterSourceEntry[]; signature: string }>();

export function chapterSource(chapter: ChapterData): ChapterSourceEntry[] {
  return chapter.blocks.flatMap((block, index) =>
    'text' in block && block.type !== 'code' && block.text.trim()
      ? [{ index, text: block.text }]
      : [],
  );
}

export function chapterSignature(source: ChapterSourceEntry[]): string {
  const serialized = JSON.stringify(source);
  let hash = 2166136261;
  for (let index = 0; index < serialized.length; index++) {
    hash = Math.imul(hash ^ serialized.charCodeAt(index), 16777619);
  }
  return `${serialized.length}:${hash >>> 0}`;
}

export function describeChapterSource(chapter: ChapterData) {
  let description = chapterSources.get(chapter);
  if (!description) {
    const source = chapterSource(chapter);
    description = { source, signature: chapterSignature(source) };
    chapterSources.set(chapter, description);
  }
  return description;
}

export function classifyTranslationProblem(error: unknown): TranslationProblem {
  if (error instanceof Error) {
    if ('reason' in error && (error.reason === 'same' || error.reason === 'unknown')) {
      return error.reason;
    }
    if (
      'code' in error &&
      (error.code === 'unsupported' || error.code === 'download' || error.code === 'ai_unconfigured' || error.code === 'hy_mt_not_ready')
    ) {
      return error.code;
    }
  }
  return 'engine';
}

/**
 * Whether a saved chapter translation can be displayed and reused during reading
 * even if it was generated by another engine (e.g. desktop `hy_mt` opened on a
 * phone that defaults to `llm`, or after changing the default engine).
 */
export function hasReusableChapterTranslation(
  saved: ChapterTranslation | undefined,
  signature: string,
  activeEngine: TranslationEngine,
): saved is ChapterTranslation {
  if (!saved || saved.signature !== signature) return false;
  const savedEngine = saved.engine ?? 'local';
  if (savedEngine === 'llm' && (saved.promptVersion ?? 1) < WHOLE_BOOK_LLM_PROMPT_VERSION) {
    return false;
  }
  if (savedEngine === activeEngine) return true;
  return Object.values(saved.paragraphs ?? {}).some((text) => typeof text === 'string' && text.trim().length > 0);
}

export function createEmptyChapterTranslation(
  signature: string,
  engine: TranslationEngine,
  options?: { model?: string; packId?: string },
): ChapterTranslation {
  return {
    signature,
    engine,
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.packId ? { packId: options.packId } : {}),
    promptVersion: engine === 'llm' ? WHOLE_BOOK_LLM_PROMPT_VERSION : undefined,
    updatedAt: Date.now(),
    paragraphs: {},
  };
}

export function wholeBookJobKey(
  bookId: string,
  engine: TranslationEngine,
  language: TranslationLanguage,
  packId?: string,
): string {
  if (!packId || packId === DEFAULT_PACK_ID) {
    return `${bookId}|${engine}|${language}`;
  }
  return `${bookId}|${engine}|${language}|${packId}`;
}

export function createWholeBookTranslationManager(deps: WholeBookTranslationDeps) {
  const jobs = new Map<string, WholeBookProgress>();
  const controllers = new Map<string, AbortController>();
  const listeners = new Set<() => void>();
  const chapterListeners = new Set<(update: ChapterTranslationUpdate) => void>();
  let snapshotMap: ReadonlyMap<string, WholeBookProgress> = new Map();
  let activeListSnapshot: readonly WholeBookProgress[] = [];
  let workQueue = Promise.resolve();
  let writeQueue = Promise.resolve();
  const pendingWrites = new Map<string, {
    bookId: string;
    index: number;
    language: TranslationLanguage;
    packId?: string;
    value: ChapterTranslation;
  }>();
  let writeDrainScheduled = false;
  let backgroundToken: number | null = null;
  let backgroundTokenPending = false;
  let backgroundWanted = false;

  function rebuildSnapshots() {
    snapshotMap = new Map(jobs);
    activeListSnapshot = Array.from(jobs.values()).filter(job => job.phase === 'running');
  }

  function syncBackgroundActivity() {
    const needsActivity = Array.from(jobs.values()).some(job => job.phase === 'running' && !job.waiting);
    backgroundWanted = needsActivity;
    if (needsActivity) {
      if (backgroundToken == null && !backgroundTokenPending) {
        backgroundTokenPending = true;
        void deps.beginBackgroundActivity('Translate book in background').then(token => {
          backgroundTokenPending = false;
          if (!backgroundWanted) {
            if (token != null) void deps.endBackgroundActivity(token);
            return;
          }
          backgroundToken = token;
        }).catch(() => {
          backgroundTokenPending = false;
        });
      }
    } else if (backgroundToken != null) {
      const token = backgroundToken;
      backgroundToken = null;
      void deps.endBackgroundActivity(token);
    }
  }

  function notify() {
    rebuildSnapshots();
    syncBackgroundActivity();
    for (const listener of listeners) listener();
  }

  function setJob(key: string, next: WholeBookProgress | undefined) {
    if (next) jobs.set(key, next);
    else jobs.delete(key);
    notify();
  }

  function scheduleWriteDrain() {
    if (writeDrainScheduled) return;
    writeDrainScheduled = true;
    writeQueue = writeQueue.then(async () => {
      while (pendingWrites.size > 0) {
        const entries = Array.from(pendingWrites.entries());
        pendingWrites.clear();
        for (const [, item] of entries) {
          try {
            await deps.saveChapterTranslation(
              item.bookId,
              item.index,
              item.language,
              item.value,
              { silent: true, ...(item.packId ? { packId: item.packId } : {}) },
            );
          } catch {
            // Keep the background write queue alive so later chapters and
            // sync checkpoints still flush cleanly.
          }
        }
      }
      writeDrainScheduled = false;
      if (pendingWrites.size > 0) {
        scheduleWriteDrain();
      }
    });
  }

  function writeChapter(
    bookId: string,
    index: number,
    language: TranslationLanguage,
    value: ChapterTranslation,
    packId?: string,
  ) {
    // Suppress per-batch mutation sync storms during whole-book translation
    // and coalesce superseded writes for the same chapter while prior disk I/O
    // is still in flight; sync checkpoints are emitted periodically and on
    // pause/completion/error.
    const writeKey = `${bookId}|${language}|${packId ?? DEFAULT_PACK_ID}|${index}`;
    pendingWrites.set(writeKey, { bookId, index, language, packId, value });
    scheduleWriteDrain();
  }

  async function flushWrites() {
    while (pendingWrites.size > 0 || writeDrainScheduled) {
      if (pendingWrites.size > 0 && !writeDrainScheduled) {
        scheduleWriteDrain();
      }
      await writeQueue;
    }
  }

  function emitChapterUpdate(update: ChapterTranslationUpdate) {
    for (const listener of chapterListeners) listener(update);
  }

  function waitForResume(
    signal: AbortSignal,
    requiresOnline: boolean,
    requiresVisible = false,
  ): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const canProceed = () => (!requiresOnline || deps.isOnline()) && (!requiresVisible || !deps.isHidden());
    if (canProceed()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        unsubscribe();
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal.reason);
      };
      const onSignal = () => {
        if (settled || !canProceed()) return;
        settled = true;
        cleanup();
        resolve();
      };
      const unsubscribe = deps.subscribeResumeSignals(onSignal);
      signal.addEventListener('abort', onAbort, { once: true });
      // Re-check synchronously after subscribing so an event firing between the
      // initial failure and subscription never causes an infinite hang.
      if (canProceed()) onSignal();
    });
  }

  function start(options: StartWholeBookTranslationOptions): boolean {
    const {
      bookId, totalChapters, startChapterIndex, knownChapters,
      bookLanguage, language, engine, aiSettings, bookContext,
    } = options;
    if (totalChapters <= 0) return false;
    const effectivePackId = options.packId && options.packId !== DEFAULT_PACK_ID
      ? options.packId
      : undefined;
    const key = wholeBookJobKey(bookId, engine, language, effectivePackId);
    if (controllers.has(key)) return false;

    const controller = new AbortController();
    const { signal } = controller;
    controllers.set(key, controller);

    const existing = jobs.get(key);
    const savedProgress = Math.min(totalChapters, existing?.completed ?? 0);
    const firstChapter = Math.min(totalChapters - 1, Math.max(0, startChapterIndex));
    const chapterCache: Array<ChapterData | undefined> = knownChapters ? knownChapters.slice() : [];
    // Pre-extract a compact language detection fallback sample so chapterCache
    // slots can be released immediately after each chapter is processed.
    const fallbackSampleParts: string[] = [];
    for (const cachedChapter of chapterCache) {
      if (fallbackSampleParts.length >= 18) break;
      if (!cachedChapter?.blocks?.length) continue;
      const { source: otherSource } = describeChapterSource(cachedChapter);
      for (const part of otherSource.slice(0, 6)) {
        fallbackSampleParts.push(part.text.slice(0, 400));
        if (fallbackSampleParts.length >= 18) break;
      }
    }
    const fallbackLanguageSample = fallbackSampleParts.join('\n');

    const modelName = resolveTranslationModelLabel(engine, aiSettings) ?? existing?.modelName;
    const glossaryCount = bookContext?.glossary?.length ?? existing?.glossaryCount ?? 0;

    if (effectivePackId && deps.savePackMeta) {
      const now = Date.now();
      void deps.savePackMeta(bookId, {
        packId: effectivePackId,
        language,
        engine,
        ...(modelName ? { model: modelName } : {}),
        ...(glossaryCount > 0 ? { glossaryCount } : {}),
        createdAt: now,
        updatedAt: now,
      }).catch(() => {});
    }

    setJob(key, {
      bookId,
      bookTitle: bookContext?.bookTitle || existing?.bookTitle,
      engine,
      language,
      ...(effectivePackId ? { packId: effectivePackId } : {}),
      ...(modelName ? { modelName } : {}),
      ...(glossaryCount > 0 ? { glossaryCount } : {}),
      ...(existing?.totalBytes ? { totalBytes: existing.totalBytes } : {}),
      phase: 'running',
      total: totalChapters,
      completed: savedProgress,
    });

    const run = async () => {
      let translator: ChapterTranslatorHandle | undefined;
      let translatorInit: Promise<ChapterTranslatorHandle> | null = null;
      let translatorGeneration = 0;
      let completed = 0;
      let lastReportedCompleted = savedProgress;
      let newlyTranslatedChapters = 0;
      let hasText = false;
      let writeSeq = 0;
      let syncedWriteSeq = 0;
      let chaptersSinceSync = 0;
      let hasCheckpointSynced = false;
      let lastSyncAt = Date.now();
      let endReason: 'completed' | 'paused' | 'error' = 'paused';
      let waitingOfflineCount = 0;
      let waitingBackgroundCount = 0;
      const activeChapterProgress = new Map<number, { done: number; total: number }>();

      const workerController = new AbortController();
      const workerSignal = workerController.signal;
      const onParentAbort = () => workerController.abort(signal.reason);
      signal.addEventListener('abort', onParentAbort, { once: true });

      const currentWaiting = (): WholeBookProgress['waiting'] => {
        if (waitingOfflineCount > 0) return 'offline';
        if (waitingBackgroundCount > 0) return 'background';
        return undefined;
      };

      const computeIntraChapterProgress = (): { chapterCompleted?: number; chapterTotal?: number } => {
        if (activeChapterProgress.size === 0) {
          return { chapterCompleted: undefined, chapterTotal: undefined };
        }
        let done = 0;
        let total = 0;
        for (const item of activeChapterProgress.values()) {
          done += item.done;
          total += item.total;
        }
        return total > 0
          ? { chapterCompleted: Math.min(total, done), chapterTotal: total }
          : { chapterCompleted: undefined, chapterTotal: undefined };
      };

      const updateRunning = (patch: Partial<WholeBookProgress>) => {
        if (signal.aborted || controllers.get(key) !== controller) return;
        const current = jobs.get(key);
        if (!current || current.phase !== 'running') return;
        setJob(key, { ...current, ...patch });
      };

      const resetTranslator = (expectedGeneration: number) => {
        if (translatorGeneration !== expectedGeneration) return;
        translatorGeneration += 1;
        translatorInit = null;
        const active = translator;
        translator = undefined;
        active?.dispose();
      };

      const getTranslator = async (
        source: ChapterSourceEntry[],
      ): Promise<{ handle: ChapterTranslatorHandle; generation: number }> => {
        if (translator) return { handle: translator, generation: translatorGeneration };
        if (!translatorInit) {
          const gen = translatorGeneration;
          const sampleParts = source.slice(0, 18);
          let sample = sampleParts.map(part => part.text.slice(0, 400)).join('\n');
          if (sample.length < 240 && fallbackLanguageSample) {
            sample = sample ? `${sample}\n${fallbackLanguageSample}` : fallbackLanguageSample;
          }
          translatorInit = deps.createChapterTranslator(bookLanguage, sample, language, workerSignal, {
            engine, aiSettings, bookContext,
          }).then((created) => {
            if (workerSignal.aborted || translatorGeneration !== gen) {
              created.dispose();
              throw workerSignal.reason ?? new Error('Translator reset');
            }
            translator = created;
            return created;
          }).catch((error) => {
            if (translatorGeneration === gen) {
              translatorInit = null;
            }
            throw error;
          });
        }
        const gen = translatorGeneration;
        const handle = await translatorInit;
        return { handle, generation: gen };
      };

      const ensureOnlineForLlm = async () => {
        if (engine !== 'llm' || deps.isOnline()) return;
        waitingOfflineCount += 1;
        updateRunning({ waiting: currentWaiting(), problem: undefined });
        try {
          await waitForResume(workerSignal, true, false);
        } finally {
          waitingOfflineCount = Math.max(0, waitingOfflineCount - 1);
        }
        workerSignal.throwIfAborted();
        updateRunning({ waiting: currentWaiting() });
      };

      try {
        await deps.beforeStartEngine?.(engine, workerSignal);
        workerSignal.throwIfAborted();
        const order = [
          firstChapter,
          ...Array.from({ length: totalChapters }, (_, index) => index).filter(index => index !== firstChapter),
        ];
        // Larger batches keep multi-slot local MT (Hy-MT) saturated without
        // GPU bubbles and avoid rewriting full-chapter JSON every 2 paragraphs.
        const batchLimit = engine === 'hy_mt' ? 12 : engine === 'llm' ? 10 : 8;
        // Run up to 3 chapters concurrently for cloud LLM engines while keeping
        // intra-chapter batches strictly sequential for rolling context; keep
        // local/hy_mt at 1 chapter at a time (hy_mt already saturates 4 GPU slots).
        const chapterConcurrency = engine === 'llm' ? Math.min(3, order.length) : 1;

        let orderCursor = 0;
        let fatalError: unknown;
        let hasFatalError = false;

        const translateChapter = async (index: number) => {
          workerSignal.throwIfAborted();
          await ensureOnlineForLlm();
          const known = chapterCache[index];
          chapterCache[index] = undefined;
          const chapter = known?.blocks?.length ? known : await deps.getBookChapter(bookId, index);
          workerSignal.throwIfAborted();
          if (!chapter || chapter.index !== index) throw new Error('Missing book chapter');
          const { source, signature } = describeChapterSource(chapter);
          let translatedAnyInChapter = false;
          if (source.length) {
            hasText = true;
            const saved = await deps.getChapterTranslation(bookId, index, language, effectivePackId);
            workerSignal.throwIfAborted();
            const reusable = effectivePackId !== undefined
              ? Boolean(
                  saved
                  && saved.signature === signature
                  && Object.keys(saved.paragraphs ?? {}).length > 0,
                )
              : hasReusableChapterTranslation(saved, signature, engine);
            let cached = reusable && saved
              ? saved
              : createEmptyChapterTranslation(signature, engine, {
                  model: modelName,
                  packId: effectivePackId,
                });
            const sourcePosByIndex = new Map<number, number>();
            for (let i = 0; i < source.length; i += 1) {
              sourcePosByIndex.set(source[i].index, i);
            }
            const missing = source.filter(part => !cached.paragraphs[part.index]);
            translatedAnyInChapter = missing.length > 0;
            const alreadyDoneInChapter = source.length - missing.length;
            if (translatedAnyInChapter) {
              activeChapterProgress.set(index, { done: alreadyDoneInChapter, total: source.length });
              updateRunning({
                ...computeIntraChapterProgress(),
                waiting: currentWaiting(),
              });
            }
            try {
              for (let offset = 0; offset < missing.length; offset += batchLimit) {
                workerSignal.throwIfAborted();
                const batch = missing.slice(offset, offset + batchLimit);
                while (true) {
                  workerSignal.throwIfAborted();
                  await ensureOnlineForLlm();
                  let generation = translatorGeneration;
                  try {
                    const resolved = await getTranslator(source);
                    generation = resolved.generation;
                    const startPos = sourcePosByIndex.get(batch[0].index) ?? -1;
                    const contextBefore = startPos > 0
                      ? source.slice(Math.max(0, startPos - 3), startPos).map(part => ({
                        source: part.text,
                        translated: cached.paragraphs[part.index],
                      }))
                      : undefined;
                    const result = await resolved.handle.translate(batch, {
                      contextBefore,
                      chapterTitle: chapter.title,
                    });
                    workerSignal.throwIfAborted();
                    cached = {
                      ...cached,
                      ...(modelName && (effectivePackId !== undefined || cached.engine === engine || !cached.model)
                        ? { model: modelName }
                        : {}),
                      ...(effectivePackId ? { packId: effectivePackId } : {}),
                      updatedAt: Date.now(),
                      paragraphs: { ...cached.paragraphs, ...result },
                    };
                    // Queue coalesced persistence without blocking the next translation batch.
                    writeChapter(bookId, index, language, cached, effectivePackId);
                    writeSeq += 1;
                    emitChapterUpdate({
                      bookId,
                      engine,
                      language,
                      ...(effectivePackId ? { packId: effectivePackId } : {}),
                      chapterIndex: index,
                      translation: cached,
                    });
                    const chapterCompleted = Math.min(
                      source.length,
                      alreadyDoneInChapter + offset + batch.length,
                    );
                    activeChapterProgress.set(index, { done: chapterCompleted, total: source.length });
                    updateRunning({
                      ...computeIntraChapterProgress(),
                      waiting: currentWaiting(),
                    });
                    break;
                  } catch (error) {
                    if (workerSignal.aborted) throw error;
                    const problem = classifyTranslationProblem(error);
                    const offlineLlm = engine === 'llm' && !deps.isOnline();
                    const suspendedInBackground = problem === 'engine' && (deps.isHidden() || offlineLlm);
                    if (suspendedInBackground) {
                      resetTranslator(generation);
                      if (offlineLlm) waitingOfflineCount += 1;
                      else waitingBackgroundCount += 1;
                      updateRunning({ waiting: currentWaiting(), problem: undefined });
                      try {
                        await waitForResume(workerSignal, engine === 'llm', !offlineLlm);
                      } finally {
                        if (offlineLlm) waitingOfflineCount = Math.max(0, waitingOfflineCount - 1);
                        else waitingBackgroundCount = Math.max(0, waitingBackgroundCount - 1);
                      }
                      workerSignal.throwIfAborted();
                      updateRunning({ waiting: currentWaiting() });
                      continue;
                    }
                    throw error;
                  }
                }
              }
            } finally {
              activeChapterProgress.delete(index);
            }
            if (translatedAnyInChapter) {
              await flushWrites();
            }
          }
          workerSignal.throwIfAborted();
          completed += 1;
          if (translatedAnyInChapter) {
            newlyTranslatedChapters += 1;
            chaptersSinceSync += 1;
          }
          const candidateCompleted = Math.min(
            totalChapters,
            Math.max(completed, savedProgress + newlyTranslatedChapters),
          );
          const reportedCompleted = Math.max(lastReportedCompleted, candidateCompleted);
          if (reportedCompleted > lastReportedCompleted || completed > savedProgress || translatedAnyInChapter) {
            lastReportedCompleted = reportedCompleted;
            updateRunning({
              completed: reportedCompleted,
              ...computeIntraChapterProgress(),
              waiting: currentWaiting(),
            });
          }
          if (
            writeSeq > syncedWriteSeq
            && completed < totalChapters
            && (
              (!hasCheckpointSynced && chaptersSinceSync >= 1)
              || chaptersSinceSync >= 3
              || Date.now() - lastSyncAt >= 45_000
            )
          ) {
            const checkpointSeq = writeSeq;
            await flushWrites();
            syncedWriteSeq = Math.max(syncedWriteSeq, checkpointSeq);
            chaptersSinceSync = 0;
            hasCheckpointSynced = true;
            lastSyncAt = Date.now();
            deps.onSyncCheckpoint?.(bookId, 'checkpoint');
          }
        };

        const workers = Array.from({ length: chapterConcurrency }, async () => {
          while (orderCursor < order.length && !workerSignal.aborted) {
            const chapterIndex = order[orderCursor++];
            try {
              await translateChapter(chapterIndex);
            } catch (error) {
              if (!signal.aborted && !hasFatalError) {
                hasFatalError = true;
                fatalError = error;
                workerController.abort(error);
              }
              throw error;
            }
          }
        });

        const settled = await Promise.allSettled(workers);
        if (signal.aborted) {
          throw signal.reason ?? new Error('Aborted');
        }
        if (hasFatalError) {
          throw fatalError;
        }
        const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
        if (firstRejected) {
          throw firstRejected.reason;
        }

        if (!hasText) throw new Error('No translatable text in book');
        endReason = 'completed';
        if (controllers.get(key) === controller) {
          controllers.delete(key);
          setJob(key, {
            bookId,
            bookTitle: bookContext?.bookTitle || jobs.get(key)?.bookTitle,
            engine,
            language,
            ...(effectivePackId ? { packId: effectivePackId } : {}),
            ...(modelName ? { modelName } : {}),
            ...(glossaryCount > 0 ? { glossaryCount } : {}),
            phase: 'completed',
            total: totalChapters,
            completed,
          });
        }
      } catch (error) {
        if (!signal.aborted && controllers.get(key) === controller) {
          endReason = 'error';
          controllers.delete(key);
          setJob(key, {
            bookId,
            bookTitle: bookContext?.bookTitle || jobs.get(key)?.bookTitle,
            engine,
            language,
            ...(effectivePackId ? { packId: effectivePackId } : {}),
            ...(modelName ? { modelName } : {}),
            ...(glossaryCount > 0 ? { glossaryCount } : {}),
            phase: 'error',
            total: totalChapters,
            completed: Math.max(lastReportedCompleted, completed),
            problem: classifyTranslationProblem(error),
          });
        }
      } finally {
        signal.removeEventListener('abort', onParentAbort);
        translatorGeneration += 1;
        translatorInit = null;
        translator?.dispose();
        translator = undefined;
        await flushWrites();
        if (writeSeq > syncedWriteSeq || (endReason === 'completed' && writeSeq > 0)) {
          syncedWriteSeq = writeSeq;
          const reason = endReason;
          deps.onSyncCheckpoint?.(bookId, reason);
        }
        if (controllers.get(key) === controller) {
          controllers.delete(key);
          syncBackgroundActivity();
        }
      }
    };

    workQueue = workQueue.then(run).catch(() => {});
    return true;
  }

  function pause(
    bookId: string,
    engine: TranslationEngine,
    language: TranslationLanguage,
    packId?: string,
  ) {
    const key = wholeBookJobKey(bookId, engine, language, packId);
    const controller = controllers.get(key);
    if (!controller) return;
    controllers.delete(key);
    controller.abort();
    const existing = jobs.get(key);
    if (existing) {
      setJob(key, { ...existing, phase: 'paused', waiting: undefined, problem: undefined });
    } else {
      syncBackgroundActivity();
    }
  }

  function clearJob(
    bookId: string,
    engine: TranslationEngine,
    language: TranslationLanguage,
    packId?: string,
  ) {
    const key = wholeBookJobKey(bookId, engine, language, packId);
    if (controllers.has(key)) return;
    if (jobs.has(key)) setJob(key, undefined);
  }

  function cancel(
    bookId: string,
    engine: TranslationEngine,
    language: TranslationLanguage,
    packId?: string,
  ) {
    const key = wholeBookJobKey(bookId, engine, language, packId);
    const controller = controllers.get(key);
    if (controller) {
      controllers.delete(key);
      controller.abort();
    }
    if (jobs.has(key)) {
      setJob(key, undefined);
    } else if (controller) {
      syncBackgroundActivity();
    }
  }

  function cancelBook(bookId: string) {
    let changed = false;
    for (const [key, job] of Array.from(jobs.entries())) {
      if (job.bookId !== bookId) continue;
      const controller = controllers.get(key);
      if (controller) {
        controllers.delete(key);
        controller.abort();
      }
      jobs.delete(key);
      changed = true;
    }
    if (changed) notify();
  }

  function findBookActiveJob(bookId: string): WholeBookProgress | undefined {
    for (const job of activeListSnapshot) {
      if (job.bookId === bookId) return job;
    }
    return undefined;
  }

  return {
    start,
    pause,
    cancel,
    clearJob,
    cancelBook,
    findBookActiveJob,
    getSnapshot: () => snapshotMap,
    getActiveJobsSnapshot: () => activeListSnapshot,
    getJob: (
      bookId: string,
      engine: TranslationEngine,
      language: TranslationLanguage,
      packId?: string,
    ) => snapshotMap.get(wholeBookJobKey(bookId, engine, language, packId)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeChapterUpdates(listener: (update: ChapterTranslationUpdate) => void) {
      chapterListeners.add(listener);
      return () => { chapterListeners.delete(listener); };
    },
    getWorkQueue: () => workQueue,
  };
}
