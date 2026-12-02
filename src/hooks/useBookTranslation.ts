import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useLocale } from '../lib/i18n';
import {
  chapterSource, chapterSignature, createChapterTranslator, LLM_TRANSLATION_PROMPT_VERSION, normalizeTranslationEngine,
  TranslationConfigError, TranslationLanguageError, TranslationLocalMtNotReadyError, translationLanguages,
  type BookTranslationContext, type BookTranslationPreferences, type ChapterTranslation, type TranslationEngine, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import { translationModelDownload } from './useOfflineModelDownload';
import {
  getBookChapter, getBookTranslationPreferences, getChapterTranslation, getDefaultTranslationPreferences,
  saveBookTranslationPreferences, saveChapterTranslation, saveDefaultTranslationPreferences,
} from '../lib/storage/db';
import type { AiSettings, ChapterData } from '../types/book';

type TranslationProblem = 'same' | 'unknown' | 'unsupported' | 'download' | 'ai_unconfigured' | 'hy_mt_not_ready' | 'engine';
type ParagraphSource = ReturnType<typeof chapterSource>;
type ChapterRequest = {
  chapterIndex: number;
  chapterTitle?: string;
  signature: string;
  source: ParagraphSource;
  indices: readonly number[];
};
type TranslationSession = {
  controller: AbortController;
  translator?: Awaited<ReturnType<typeof createChapterTranslator>>;
  latest?: ChapterRequest;
  running: boolean;
  failed: boolean;
  suspension: number;
};
type WholeBookProgress = {
  phase: 'running' | 'paused' | 'completed' | 'error';
  completed: number;
  total: number;
  problem?: TranslationProblem;
};

const chapterSources = new WeakMap<ChapterData, { source: ParagraphSource; signature: string }>();

function canTranslateViewport(engine: TranslationEngine): boolean {
  return document.visibilityState === 'visible' && (engine !== 'llm' || navigator.onLine);
}

function describeChapter(chapter: ChapterData) {
  let description = chapterSources.get(chapter);
  if (!description) {
    const source = chapterSource(chapter);
    description = { source, signature: chapterSignature(source) };
    chapterSources.set(chapter, description);
  }
  return description;
}

function translationProblem(error: unknown): TranslationProblem {
  if (error instanceof TranslationLanguageError) return error.reason;
  if (error instanceof TranslationConfigError) return 'ai_unconfigured';
  if (error instanceof TranslationLocalMtNotReadyError) return 'hy_mt_not_ready';
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'unsupported' || error.code === 'download' || error.code === 'ai_unconfigured' || error.code === 'hy_mt_not_ready')
  ) {
    return error.code;
  }
  return 'engine';
}

function matchesCachedEngine(
  saved: ChapterTranslation | undefined,
  signature: string,
  activeEngine: TranslationEngine,
): saved is ChapterTranslation {
  if (!saved || saved.signature !== signature) return false;
  if ((saved.engine ?? 'local') !== activeEngine) return false;
  if (activeEngine === 'llm' && (saved.promptVersion ?? 1) < LLM_TRANSLATION_PROMPT_VERSION) {
    return false;
  }
  return true;
}

function emptyChapterTranslation(signature: string, engine: TranslationEngine): ChapterTranslation {
  return {
    signature,
    engine,
    promptVersion: engine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
    paragraphs: {},
  };
}

function translateBatch(
  translator: NonNullable<TranslationSession['translator']>,
  chapter: ChapterRequest,
  cached: ChapterTranslation,
  pending: ParagraphSource,
) {
  const start = chapter.source.findIndex(part => part.index === pending[0].index);
  const contextBefore = start > 0 ? chapter.source.slice(Math.max(0, start - 3), start).map(part => ({
    source: part.text,
    translated: cached.paragraphs[part.index],
  })) : undefined;
  return translator.translate(pending, { contextBefore, chapterTitle: chapter.chapterTitle });
}

export function useBookTranslation(
  bookId: string,
  chapters: ChapterData[],
  current: ChapterData | undefined,
  bookLanguage: string | undefined,
  viewportIndices: readonly number[] | undefined,
  canTranslate: boolean,
  aiSettings?: AiSettings,
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor'>,
  { panelOpen, wholeBookAvailable, leavingReader }: {
    panelOpen: boolean;
    wholeBookAvailable: boolean;
    leavingReader: boolean;
  } = { panelOpen: false, wholeBookAvailable: canTranslate, leavingReader: false },
) {
  const locale = useLocale();
  const [preferences, setPreferences] = useState<BookTranslationPreferences>({ language: locale, visible: false });
  const [engine, setEngine] = useState<TranslationEngine>('llm');
  const [ready, setReady] = useState(false);
  const [cache, setCache] = useState<Record<string, ChapterTranslation>>({});
  const cacheRef = useRef<Record<string, ChapterTranslation>>({});
  const cacheReads = useRef(new Map<string, Promise<ChapterTranslation>>());
  const writes = useRef(Promise.resolve());
  const sessionRef = useRef<TranslationSession | null>(null);
  const translationWork = useRef(Promise.resolve());
  const wholeBookController = useRef<AbortController | null>(null);
  const [wholeBook, setWholeBook] = useState<WholeBookProgress>();
  const aiSettingsRef = useRef(aiSettings);
  aiSettingsRef.current = aiSettings;
  const bookContextRef = useRef(bookContext);
  bookContextRef.current = bookContext;
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const currentChapterRef = useRef(current);
  currentChapterRef.current = current;
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<TranslationProblem | null>(null);
  const [retry, setRetry] = useState(0);
  const [resumeRevision, setResumeRevision] = useState(0);
  const { status: localMtStatus, progress: localMtProgress, error: localMtError } = translationModelDownload.useDownloadStatus();
  const canRunEngine = engine !== 'hy_mt' || localMtStatus?.supported === true;
  const localMtReady = engine === 'hy_mt' && localMtStatus?.ready === true;
  const { language, visible: autoTranslate, showSavedTranslations } = preferences;
  const visible = autoTranslate || showSavedTranslations === true;
  const enabled = ready && (panelOpen || (visible && canTranslate));
  const description = enabled && current ? describeChapter(current) : undefined;
  const previous = visible && current ? chapters[current.index - 1] : undefined;
  const next = visible && current ? chapters[current.index + 1] : undefined;
  const request = useMemo<ChapterRequest | undefined>(
    () => current && description && {
      chapterIndex: current.index,
      chapterTitle: current.title,
      ...description,
      indices: viewportIndices ?? [],
    },
    [current, description, viewportIndices],
  );
  const currentKey = current ? `${engine}:${language}:${current.index}` : '';
  const cached = cache[currentKey];
  const paragraphs = description && matchesCachedEngine(cached, description.signature, engine)
    ? cached.paragraphs
    : undefined;

  useEffect(() => {
    let active = true;
    const load = () =>
      Promise.all([
        getBookTranslationPreferences(bookId),
        getDefaultTranslationPreferences(),
      ]).then(([saved, defaults]) => {
        if (!active) return;
        setEngine(normalizeTranslationEngine(defaults?.engine));
        if (saved && Object.hasOwn(translationLanguages, saved.language)) {
          setPreferences(saved);
          return;
        }
        const defaultLang =
          defaults?.language && defaults.language !== 'auto' && Object.hasOwn(translationLanguages, defaults.language)
            ? defaults.language
            : locale;
        setPreferences({
          language: defaultLang,
          visible: Boolean(defaults?.autoShow),
        });
      }).catch(() => {});

    void load().finally(() => {
      if (active) setReady(true);
    });
    const onDefaultsChanged = () => {
      void load();
    };
    window.addEventListener('plip:translation-defaults-changed', onDefaultsChanged);
    return () => {
      active = false;
      window.removeEventListener('plip:translation-defaults-changed', onDefaultsChanged);
    };
  }, [bookId, locale]);

  function remember(key: string, value: ChapterTranslation) {
    cacheRef.current[key] = value;
    setCache(previous => ({ ...previous, [key]: value }));
  }

  function queueTranslation(work: () => Promise<void>) {
    translationWork.current = translationWork.current.then(work).catch(() => {});
  }

  function writeChapter(index: number, target: TranslationLanguage, value: ChapterTranslation) {
    const write = writes.current.then(() => saveChapterTranslation(bookId, index, target, value));
    writes.current = write.catch(() => {});
    return write;
  }

  function readChapter(chapterIndex: number, signature: string, target: TranslationLanguage, activeEngine: TranslationEngine) {
    const key = `${activeEngine}:${target}:${chapterIndex}`;
    const entry = cacheRef.current[key];
    if (matchesCachedEngine(entry, signature, activeEngine)) return Promise.resolve(entry);
    const lookupKey = `${key}:${signature}`;
    const pending = cacheReads.current.get(lookupKey);
    if (pending) return pending;
    const loading = getChapterTranslation(bookId, chapterIndex, target).then(saved => {
      const latest = cacheRef.current[key];
      if (matchesCachedEngine(latest, signature, activeEngine)) return latest;
      const value: ChapterTranslation = matchesCachedEngine(saved, signature, activeEngine)
        ? saved : emptyChapterTranslation(signature, activeEngine);
      remember(key, value);
      return value;
    }).finally(() => cacheReads.current.delete(lookupKey));
    cacheReads.current.set(lookupKey, loading);
    return loading;
  }

  const loadCachedChapter = useEffectEvent((chapterIndex: number, signature: string) => {
    void readChapter(chapterIndex, signature, language, engine).catch(() => {});
  });
  useEffect(() => {
    if (!description || !current) return;
    loadCachedChapter(current.index, description.signature);
    for (const neighbor of [previous, next]) {
      if (!neighbor?.blocks?.length) continue;
      const { source, signature } = describeChapter(neighbor);
      if (source.length) loadCachedChapter(neighbor.index, signature);
    }
  }, [current, description, language, engine, previous, next]);

  const aiConfigSignature = `${aiSettings?.chatProvider ?? ''}|${aiSettings?.baseUrl ?? ''}|${aiSettings?.model ?? ''}|${aiSettings?.chatGptModel ?? ''}|${aiSettings?.claudeModel ?? ''}|${aiSettings?.geminiModel ?? ''}|${aiSettings?.miniMaxModel ?? ''}|${aiSettings?.kimiModel ?? ''}|${aiSettings?.qwenModel ?? ''}|${aiSettings?.mistralModel ?? ''}`;
  const wholeBookRunning = wholeBook?.phase === 'running';

  useEffect(() => {
    setProblem(null);
    setRunning(false);
    if (!ready || !autoTranslate || !canTranslate || !canRunEngine || wholeBookRunning || leavingReader) return;
    const session: TranslationSession = {
      controller: new AbortController(), running: false, failed: false, suspension: 0,
    };
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      session.controller.abort();
    };
  }, [bookId, language, engine, autoTranslate, ready, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, wholeBookRunning, leavingReader]);

  const processViewport = useEffectEvent(async (session: TranslationSession, target: TranslationLanguage, activeEngine: TranslationEngine) => {
    const { signal } = session.controller;
    const suspension = session.suspension;
    const PREFETCH_AHEAD = 12;
    const PREFETCH_BEHIND = 6;
    const ADJACENT_NEXT_PARAS = 8;
    const ADJACENT_PREV_PARAS = 4;
    try {
      while (session.latest && !signal.aborted && canTranslateViewport(activeEngine)) {
        const view = session.latest;
        const cached = await readChapter(view.chapterIndex, view.signature, target, activeEngine);
        if (session.latest !== view) continue;
        const visibleSet = new Set(view.indices);
        const batchLimit = activeEngine === 'llm' ? 4 : 2;

        // Priority 1: currently visible paragraphs in viewport.
        let targetView: ChapterRequest = view;
        let targetCached: ChapterTranslation = cached;
        let isPrefetch = false;
        let pending = view.source
          .filter(part => visibleSet.has(part.index) && !cached.paragraphs[part.index])
          .slice(0, batchLimit);

        // Priority 2: pre-translate ahead (+12) and behind (-6) paragraphs in the current chapter.
        if (!pending.length && view.source.length > 0) {
          isPrefetch = true;
          let firstPos = -1;
          let lastPos = -1;
          for (let i = 0; i < view.source.length; i += 1) {
            if (visibleSet.has(view.source[i].index)) {
              if (firstPos === -1) firstPos = i;
              lastPos = i;
            }
          }
          if (firstPos === -1) {
            firstPos = 0;
            lastPos = 0;
          }
          const aheadSlice = view.source
            .slice(lastPos + 1, Math.min(view.source.length, lastPos + 1 + PREFETCH_AHEAD))
            .filter(part => !cached.paragraphs[part.index]);
          if (aheadSlice.length > 0) {
            pending = aheadSlice.slice(0, batchLimit);
          } else {
            const behindStart = Math.max(0, firstPos - PREFETCH_BEHIND);
            const behindSlice = view.source
              .slice(behindStart, firstPos)
              .filter(part => !cached.paragraphs[part.index]);
            if (behindSlice.length > 0) {
              // Take the batch closest to the viewport, keeping natural reading order within the batch.
              pending = behindSlice.slice(-batchLimit);
            }
          }
        }

        // Priority 3: pre-translate opening of next chapter (+8) and ending of previous chapter (-4).
        if (!pending.length) {
          isPrefetch = true;
          const all = chaptersRef.current;
          const tryAdjacent = async (ch: ChapterData | undefined, takeFromEnd: boolean, limit: number) => {
            if (!ch?.blocks?.length) return false;
            const { source: adjSource, signature: adjSig } = describeChapter(ch);
            if (!adjSource.length) return false;
            const adjCached = await readChapter(ch.index, adjSig, target, activeEngine);
            if (session.latest !== view) return false;
            const windowSlice = takeFromEnd ? adjSource.slice(-limit) : adjSource.slice(0, limit);
            const adjPending = windowSlice.filter(part => !adjCached.paragraphs[part.index]);
            if (!adjPending.length) return false;
            targetView = {
              chapterIndex: ch.index,
              chapterTitle: ch.title,
              signature: adjSig,
              source: adjSource,
              indices: [],
            };
            targetCached = adjCached;
            pending = takeFromEnd ? adjPending.slice(-batchLimit) : adjPending.slice(0, batchLimit);
            return true;
          };

          const foundNext = await tryAdjacent(all[view.chapterIndex + 1], false, ADJACENT_NEXT_PARAS);
          if (session.latest !== view) continue;
          if (!foundNext) {
            await tryAdjacent(all[view.chapterIndex - 1], true, ADJACENT_PREV_PARAS);
            if (session.latest !== view) continue;
          }
        }

        if (!pending.length || !canTranslateViewport(activeEngine)) break;
        signal.throwIfAborted();
        setRunning(!isPrefetch);
        if (!session.translator) {
          const sample = [...view.source, ...chaptersRef.current.slice(0, 5).flatMap(chapter => chapterSource(chapter).slice(0, 8))]
            .slice(0, 18).map(part => part.text.slice(0, 400)).join('\n');
          const translator = await createChapterTranslator(bookLanguage, sample, target, signal, {
            engine: activeEngine,
            aiSettings: aiSettingsRef.current,
            bookContext: bookContextRef.current,
          });
          if (signal.aborted) translator.dispose();
          signal.throwIfAborted();
          session.translator = translator;
        }
        if (session.latest !== view || !canTranslateViewport(activeEngine)) continue;
        const result = await translateBatch(session.translator, targetView, targetCached, pending);
        signal.throwIfAborted();
        const key = `${activeEngine}:${target}:${targetView.chapterIndex}`;
        const latestCached = cacheRef.current[key];
        const baseParagraphs = matchesCachedEngine(latestCached, targetView.signature, activeEngine)
          ? latestCached.paragraphs
          : targetCached.paragraphs;
        const next: ChapterTranslation = {
          signature: targetView.signature,
          engine: activeEngine,
          promptVersion: activeEngine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
          paragraphs: { ...baseParagraphs, ...result },
        };
        remember(key, next);
        await writeChapter(targetView.chapterIndex, target, next).catch(() => {});
        if (!canTranslateViewport(activeEngine)) break;
        // Let the reader report the new viewport after inline paragraphs reflow the text.
        await new Promise(resolve => window.setTimeout(resolve, isPrefetch ? 120 : 190));
      }
    } catch (error) {
      if (!signal.aborted) {
        const reason = translationProblem(error);
        if (reason === 'engine' && (session.suspension !== suspension || !canTranslateViewport(activeEngine))) {
          // Keep cached batches and pick up the missing paragraphs when reading resumes.
          if (canTranslateViewport(activeEngine)) setResumeRevision(revision => revision + 1);
        } else {
          session.failed = true;
          setProblem(reason);
        }
      }
    } finally {
      session.running = false;
      if (!signal.aborted) setRunning(false);
    }
  });

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    session.latest = request;
    if (request?.indices.length && !session.running && !session.failed && !session.controller.signal.aborted &&
      !wholeBookController.current && canTranslateViewport(engine)) {
      session.running = true;
      queueTranslation(() => processViewport(session, language, engine));
    }
  }, [request, language, engine, ready, autoTranslate, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, resumeRevision, wholeBookRunning, leavingReader]);

  const pauseWholeBook = () => {
    const controller = wholeBookController.current;
    if (!controller) return;
    wholeBookController.current = null;
    controller.abort();
    setWholeBook(previous => previous && { ...previous, phase: 'paused' });
  };

  useEffect(() => {
    setWholeBook(undefined);
    return () => {
      wholeBookController.current?.abort();
      wholeBookController.current = null;
    };
  }, [bookId, language, engine, aiConfigSignature, leavingReader]);

  useEffect(() => {
    const handleAvailability = () => {
      if (!canTranslateViewport(engine)) pauseWholeBook();
      const session = sessionRef.current;
      if (!session) return;
      if (!canTranslateViewport(engine)) {
        session.suspension += 1;
        return;
      }
      setResumeRevision(revision => revision + 1);
    };
    document.addEventListener('visibilitychange', handleAvailability);
    window.addEventListener('pageshow', handleAvailability);
    window.addEventListener('online', handleAvailability);
    window.addEventListener('offline', handleAvailability);
    return () => {
      document.removeEventListener('visibilitychange', handleAvailability);
      window.removeEventListener('pageshow', handleAvailability);
      window.removeEventListener('online', handleAvailability);
      window.removeEventListener('offline', handleAvailability);
    };
  }, [engine]);

  const updatePreferences = (next: BookTranslationPreferences) => {
    setPreferences(next);
    writes.current = writes.current.then(() => saveBookTranslationPreferences(bookId, next)).catch(() => {});
  };

  const translateBook = () => {
    const total = chaptersRef.current.length;
    if (!ready || !wholeBookAvailable || !canRunEngine || leavingReader || !total || wholeBookController.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    wholeBookController.current = controller;
    sessionRef.current?.controller.abort();
    const savedProgress = Math.min(total, wholeBook?.completed ?? 0);
    setWholeBook({ phase: 'running', total, completed: savedProgress });
    if (showSavedTranslations === undefined) updatePreferences({ ...preferences, showSavedTranslations: true });
    const firstChapter = Math.min(total - 1, Math.max(0, currentChapterRef.current?.index ?? 0));
    const settings = aiSettingsRef.current;
    const context = bookContextRef.current;

    queueTranslation(async () => {
      let translator: TranslationSession['translator'];
      let completed = 0;
      let hasText = false;
      try {
        const order = [firstChapter, ...Array.from({ length: total }, (_, index) => index).filter(index => index !== firstChapter)];
        const batchLimit = engine === 'llm' ? 4 : 2;
        for (const index of order) {
          signal.throwIfAborted();
          if (!canTranslateViewport(engine)) {
            pauseWholeBook();
            return;
          }
          const known = chaptersRef.current[index];
          const chapter = known?.blocks.length ? known : await getBookChapter(bookId, index);
          signal.throwIfAborted();
          if (!chapter || chapter.index !== index) throw new Error('Missing book chapter');
          const { source, signature } = describeChapter(chapter);
          if (source.length) {
            hasText = true;
            const key = `${engine}:${language}:${index}`;
            const saved = await getChapterTranslation(bookId, index, language);
            signal.throwIfAborted();
            const chapterRequest: ChapterRequest = { chapterIndex: index, chapterTitle: chapter.title, signature, source, indices: [] };
            let cached = matchesCachedEngine(saved, signature, engine) ? saved : emptyChapterTranslation(signature, engine);
            const missing = source.filter(part => !cached.paragraphs[part.index]);
            for (let offset = 0; offset < missing.length; offset += batchLimit) {
              signal.throwIfAborted();
              if (!canTranslateViewport(engine)) {
                pauseWholeBook();
                return;
              }
              if (!translator) {
                const sample = source.slice(0, 18).map(part => part.text.slice(0, 400)).join('\n');
                translator = await createChapterTranslator(bookLanguage, sample, language, signal, {
                  engine, aiSettings: settings, bookContext: context,
                });
              }
              const batch = missing.slice(offset, offset + batchLimit);
              const result = await translateBatch(translator, chapterRequest, cached, batch);
              signal.throwIfAborted();
              cached = { ...cached, paragraphs: { ...cached.paragraphs, ...result } };
              await writeChapter(index, language, cached);
              // Keep distant chapters on disk until the reader visits them.
              const currentIndex = currentChapterRef.current?.index;
              if (cacheRef.current[key] || (currentIndex !== undefined && Math.abs(currentIndex - index) <= 1)) {
                remember(key, cached);
              }
            }
          }
          signal.throwIfAborted();
          completed += 1;
          if (completed > savedProgress) setWholeBook({ phase: 'running', total, completed });
        }
        if (!hasText) throw new Error('No translatable text in book');
        setWholeBook({ phase: 'completed', total, completed });
      } catch (error) {
        if (!signal.aborted) setWholeBook({ phase: 'error', completed, total, problem: translationProblem(error) });
      } finally {
        translator?.dispose();
        if (wholeBookController.current === controller) wholeBookController.current = null;
      }
    });
  };

  const changeEngine = (nextEngine: TranslationEngine) => {
    setEngine(nextEngine);
    writes.current = writes.current.then(async () => {
      const defaults = await getDefaultTranslationPreferences();
      await saveDefaultTranslationPreferences({
        language: defaults?.language ?? 'auto',
        autoShow: Boolean(defaults?.autoShow),
        engine: nextEngine,
      });
    }).catch(() => {});
  };

  const retranslateChapter = () => {
    if (!current || wholeBookController.current) return;
    const key = `${engine}:${language}:${current.index}`;
    const empty = emptyChapterTranslation(describeChapter(current).signature, engine);
    remember(key, empty);
    void writeChapter(current.index, language, empty).catch(() => {});
    setWholeBook(undefined);
    setRetry(attempt => attempt + 1);
  };

  const getChapterParagraphs = (chapterIdx: number): Record<number, string> | undefined => {
    if (!visible || chapterIdx < 0 || chapterIdx >= chapters.length) return undefined;
    const ch = chapters[chapterIdx];
    if (!ch?.blocks?.length) return undefined;
    const entry = cache[`${engine}:${language}:${chapterIdx}`];
    if (!entry || (entry.engine ?? 'local') !== engine) return undefined;
    if (engine === 'llm' && (entry.promptVersion ?? 1) < LLM_TRANSLATION_PROMPT_VERSION) return undefined;
    return entry.paragraphs;
  };

  return {
    ready, language, engine, visible, autoTranslate, showSavedTranslations, running, problem,
    wholeBook, wholeBookProblem: wholeBook?.problem ?? null, translateBook, pauseWholeBook,
    localMtStatus, localMtProgress, localMtError,
    installLocalMtModel: () => translationModelDownload.install().catch(() => {}),
    paragraphs: visible ? paragraphs : undefined,
    getChapterParagraphs,
    hasChapterTranslation: Boolean(paragraphs && Object.keys(paragraphs).length),
    changeLanguage: (language: TranslationLanguage) => updatePreferences({ ...preferences, language }),
    changeEngine,
    setVisible: (visible: boolean) => updatePreferences({ ...preferences, visible }),
    setShowSavedTranslations: (showSavedTranslations: boolean) => updatePreferences({ ...preferences, showSavedTranslations }),
    retry: () => setRetry(attempt => attempt + 1),
    retranslateChapter,
  };
}
