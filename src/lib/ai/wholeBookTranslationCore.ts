import type {
  BookTranslationContext, ChapterTranslation, TranslateBatchOptions, TranslationEngine, TranslationLanguage,
} from './bookTranslation';
import type { AiSettings, ChapterData } from '../../types/book';

export const WHOLE_BOOK_LLM_PROMPT_VERSION = 2;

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
  engine: TranslationEngine;
  language: TranslationLanguage;
  phase: WholeBookJobPhase;
  completed: number;
  total: number;
  waiting?: 'offline' | 'background';
  problem?: TranslationProblem;
}

export interface ChapterTranslationUpdate {
  bookId: string;
  engine: TranslationEngine;
  language: TranslationLanguage;
  chapterIndex: number;
  translation: ChapterTranslation;
}

export interface StartWholeBookTranslationOptions {
  bookId: string;
  totalChapters: number;
  startChapterIndex: number;
  knownChapters?: readonly (ChapterData | undefined)[];
  bookLanguage?: string;
  language: TranslationLanguage;
  engine: TranslationEngine;
  aiSettings?: AiSettings;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor' | 'glossary'>;
}

export interface ChapterSourceEntry {
  index: number;
  text: string;
}

export interface ChapterTranslatorHandle {
  translate: (
    source: ChapterSourceEntry[],
    translateOptions?: TranslateBatchOptions,
  ) => Promise<Record<number, string>>;
  dispose: () => void;
}

export interface WholeBookTranslationDeps {
  getBookChapter: (bookId: string, chapterIndex: number) => Promise<ChapterData | undefined>;
  getChapterTranslation: (bookId: string, chapterIndex: number, language: TranslationLanguage) => Promise<ChapterTranslation | undefined>;
  saveChapterTranslation: (bookId: string, chapterIndex: number, language: TranslationLanguage, translation: ChapterTranslation) => Promise<unknown>;
  createChapterTranslator: (
    bookLanguage: string | undefined,
    sample: string,
    language: TranslationLanguage,
    signal: AbortSignal,
    options?: { engine?: TranslationEngine; aiSettings?: AiSettings; bookContext?: BookTranslationContext },
  ) => Promise<ChapterTranslatorHandle>;
  beginBackgroundActivity: (reason: string) => Promise<number | null>;
  endBackgroundActivity: (token: number | null | undefined) => Promise<void>;
  isOnline: () => boolean;
  isHidden: () => boolean;
  subscribeResumeSignals: (listener: () => void) => () => void;
}

const chapterSources = new WeakMap<ChapterData, { source: ChapterSourceEntry[]; signature: string }>();

function extractChapterSource(chapter: ChapterData): ChapterSourceEntry[] {
  return chapter.blocks.flatMap((block, index) =>
    'text' in block && block.type !== 'code' && block.text.trim()
      ? [{ index, text: block.text }]
      : [],
  );
}

function hashChapterSource(source: ChapterSourceEntry[]): string {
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
    const source = extractChapterSource(chapter);
    description = { source, signature: hashChapterSource(source) };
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

export function matchesCachedTranslationEngine(
  saved: ChapterTranslation | undefined,
  signature: string,
  activeEngine: TranslationEngine,
): saved is ChapterTranslation {
  if (!saved || saved.signature !== signature) return false;
  if ((saved.engine ?? 'local') !== activeEngine) return false;
  if (activeEngine === 'llm' && (saved.promptVersion ?? 1) < WHOLE_BOOK_LLM_PROMPT_VERSION) {
    return false;
  }
  return true;
}

export function createEmptyChapterTranslation(signature: string, engine: TranslationEngine): ChapterTranslation {
  return {
    signature,
    engine,
    promptVersion: engine === 'llm' ? WHOLE_BOOK_LLM_PROMPT_VERSION : undefined,
    paragraphs: {},
  };
}

export function wholeBookJobKey(bookId: string, engine: TranslationEngine, language: TranslationLanguage): string {
  return `${bookId}|${engine}|${language}`;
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

  function writeChapter(bookId: string, index: number, language: TranslationLanguage, value: ChapterTranslation) {
    const write = writeQueue.then(() => deps.saveChapterTranslation(bookId, index, language, value));
    writeQueue = write.then(() => undefined, () => undefined);
    return write;
  }

  function emitChapterUpdate(update: ChapterTranslationUpdate) {
    for (const listener of chapterListeners) listener(update);
  }

  function waitForResume(signal: AbortSignal, requiresOnline: boolean): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const canProceed = () => (!requiresOnline || deps.isOnline());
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
    });
  }

  function start(options: StartWholeBookTranslationOptions): boolean {
    const {
      bookId, totalChapters, startChapterIndex, knownChapters,
      bookLanguage, language, engine, aiSettings, bookContext,
    } = options;
    if (totalChapters <= 0) return false;
    const key = wholeBookJobKey(bookId, engine, language);
    if (controllers.has(key)) return false;

    const controller = new AbortController();
    const { signal } = controller;
    controllers.set(key, controller);

    const existing = jobs.get(key);
    const savedProgress = Math.min(totalChapters, existing?.completed ?? 0);
    const firstChapter = Math.min(totalChapters - 1, Math.max(0, startChapterIndex));
    const chapterCache = knownChapters ? knownChapters.slice() : [];

    setJob(key, {
      bookId,
      engine,
      language,
      phase: 'running',
      total: totalChapters,
      completed: savedProgress,
    });

    const run = async () => {
      let translator: ChapterTranslatorHandle | undefined;
      let completed = 0;
      let hasText = false;
      const updateRunning = (patch: Partial<WholeBookProgress>) => {
        if (signal.aborted || controllers.get(key) !== controller) return;
        const current = jobs.get(key);
        if (!current || current.phase !== 'running') return;
        setJob(key, { ...current, ...patch });
      };

      const ensureOnlineForLlm = async () => {
        if (engine !== 'llm' || deps.isOnline()) return;
        updateRunning({ waiting: 'offline', problem: undefined });
        await waitForResume(signal, true);
        signal.throwIfAborted();
        updateRunning({ waiting: undefined });
      };

      try {
        const order = [
          firstChapter,
          ...Array.from({ length: totalChapters }, (_, index) => index).filter(index => index !== firstChapter),
        ];
        const batchLimit = engine === 'llm' ? 4 : 2;
        for (const index of order) {
          signal.throwIfAborted();
          await ensureOnlineForLlm();
          const known = chapterCache[index];
          const chapter = known?.blocks?.length ? known : await deps.getBookChapter(bookId, index);
          signal.throwIfAborted();
          if (!chapter || chapter.index !== index) throw new Error('Missing book chapter');
          const { source, signature } = describeChapterSource(chapter);
          if (source.length) {
            hasText = true;
            const saved = await deps.getChapterTranslation(bookId, index, language);
            signal.throwIfAborted();
            let cached = matchesCachedTranslationEngine(saved, signature, engine)
              ? saved : createEmptyChapterTranslation(signature, engine);
            const missing = source.filter(part => !cached.paragraphs[part.index]);
            for (let offset = 0; offset < missing.length; offset += batchLimit) {
              signal.throwIfAborted();
              const batch = missing.slice(offset, offset + batchLimit);
              while (true) {
                signal.throwIfAborted();
                await ensureOnlineForLlm();
                try {
                  if (!translator) {
                    const sampleParts = source.slice(0, 18);
                    let sample = sampleParts.map(part => part.text.slice(0, 400)).join('\n');
                    if (sample.length < 240 && chapterCache.length > 0) {
                      const extraParts: ChapterSourceEntry[] = [...sampleParts];
                      for (const cachedChapter of chapterCache) {
                        if (extraParts.length >= 18) break;
                        if (!cachedChapter?.blocks?.length || cachedChapter.index === index) continue;
                        const { source: otherSource } = describeChapterSource(cachedChapter);
                        for (const part of otherSource.slice(0, 6)) {
                          extraParts.push(part);
                          if (extraParts.length >= 18) break;
                        }
                      }
                      sample = extraParts.map(part => part.text.slice(0, 400)).join('\n');
                    }
                    translator = await deps.createChapterTranslator(bookLanguage, sample, language, signal, {
                      engine, aiSettings, bookContext,
                    });
                  }
                  const startPos = source.findIndex(part => part.index === batch[0].index);
                  const contextBefore = startPos > 0
                    ? source.slice(Math.max(0, startPos - 3), startPos).map(part => ({
                      source: part.text,
                      translated: cached.paragraphs[part.index],
                    }))
                    : undefined;
                  const result = await translator.translate(batch, {
                    contextBefore,
                    chapterTitle: chapter.title,
                  });
                  signal.throwIfAborted();
                  cached = { ...cached, paragraphs: { ...cached.paragraphs, ...result } };
                  await writeChapter(bookId, index, language, cached);
                  emitChapterUpdate({ bookId, engine, language, chapterIndex: index, translation: cached });
                  break;
                } catch (error) {
                  if (signal.aborted) throw error;
                  const problem = classifyTranslationProblem(error);
                  const offlineLlm = engine === 'llm' && !deps.isOnline();
                  const suspendedInBackground = problem === 'engine' && (deps.isHidden() || offlineLlm);
                  if (suspendedInBackground) {
                    translator?.dispose();
                    translator = undefined;
                    updateRunning({ waiting: offlineLlm ? 'offline' : 'background', problem: undefined });
                    await waitForResume(signal, engine === 'llm');
                    signal.throwIfAborted();
                    updateRunning({ waiting: undefined });
                    continue;
                  }
                  throw error;
                }
              }
            }
          }
          signal.throwIfAborted();
          completed += 1;
          if (completed > savedProgress) {
            updateRunning({ completed, waiting: undefined });
          }
        }
        if (!hasText) throw new Error('No translatable text in book');
        if (controllers.get(key) === controller) {
          controllers.delete(key);
          setJob(key, {
            bookId,
            engine,
            language,
            phase: 'completed',
            total: totalChapters,
            completed,
          });
        }
      } catch (error) {
        if (!signal.aborted && controllers.get(key) === controller) {
          controllers.delete(key);
          setJob(key, {
            bookId,
            engine,
            language,
            phase: 'error',
            total: totalChapters,
            completed: Math.max(savedProgress, completed),
            problem: classifyTranslationProblem(error),
          });
        }
      } finally {
        translator?.dispose();
        if (controllers.get(key) === controller) {
          controllers.delete(key);
          syncBackgroundActivity();
        }
      }
    };

    workQueue = workQueue.then(run).catch(() => {});
    return true;
  }

  function pause(bookId: string, engine: TranslationEngine, language: TranslationLanguage) {
    const key = wholeBookJobKey(bookId, engine, language);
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

  function clearJob(bookId: string, engine: TranslationEngine, language: TranslationLanguage) {
    const key = wholeBookJobKey(bookId, engine, language);
    if (controllers.has(key)) return;
    if (jobs.has(key)) setJob(key, undefined);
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

  return {
    start,
    pause,
    clearJob,
    cancelBook,
    getSnapshot: () => snapshotMap,
    getActiveJobsSnapshot: () => activeListSnapshot,
    getJob: (bookId: string, engine: TranslationEngine, language: TranslationLanguage) =>
      snapshotMap.get(wholeBookJobKey(bookId, engine, language)),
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
