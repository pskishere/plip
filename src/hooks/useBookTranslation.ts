import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useLocale } from '../lib/i18n';
import {
  chapterSource, chapterSignature, createChapterTranslator, LLM_TRANSLATION_PROMPT_VERSION, normalizeTranslationEngine,
  TranslationConfigError, TranslationLanguageError, TranslationLocalMtNotReadyError, translationLanguages,
  type BookTranslationContext, type BookTranslationPreferences, type ChapterTranslation, type TranslationEngine, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import { getLocalMtStatus, installLocalMt, subscribeLocalMtProgress } from '../lib/native/tauriBridge';
import {
  getBookTranslationPreferences, getChapterTranslation, getDefaultTranslationPreferences,
  saveBookTranslationPreferences, saveChapterTranslation, saveDefaultTranslationPreferences,
} from '../lib/storage/db';
import type { AiSettings, ChapterData, LocalMtProgress, LocalMtStatus } from '../types/book';

type TranslationProblem = 'same' | 'unknown' | 'unsupported' | 'download' | 'ai_unconfigured' | 'hy_mt_not_ready' | 'engine';
const INITIAL_LOCAL_MT_STATUS: LocalMtStatus = {
  supported: false,
  ready: false,
  installing: false,
  runtimeReady: false,
  modelReady: false,
  modelName: 'Hy-MT3-1.8B',
  message: '',
};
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
};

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

export function useBookTranslation(
  bookId: string,
  chapters: ChapterData[],
  current: ChapterData | undefined,
  bookLanguage: string | undefined,
  viewportIndices: readonly number[] | undefined,
  canTranslate: boolean,
  aiSettings?: AiSettings,
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor'>,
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
  const aiSettingsRef = useRef(aiSettings);
  aiSettingsRef.current = aiSettings;
  const bookContextRef = useRef(bookContext);
  bookContextRef.current = bookContext;
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<TranslationProblem | null>(null);
  const [retry, setRetry] = useState(0);
  const [localMtStatus, setLocalMtStatus] = useState<LocalMtStatus>(INITIAL_LOCAL_MT_STATUS);
  const [localMtProgress, setLocalMtProgress] = useState<LocalMtProgress | null>(null);
  const [localMtError, setLocalMtError] = useState<string | null>(null);
  const { language, visible } = preferences;
  const source = useMemo(() => current ? chapterSource(current) : [], [current]);
  const sourceSignature = useMemo(() => chapterSignature(source), [source]);
  const request = useMemo<ChapterRequest | undefined>(
    () => current && {
      chapterIndex: current.index,
      chapterTitle: current.title,
      signature: sourceSignature,
      source,
      indices: viewportIndices ?? [],
    },
    [current, source, sourceSignature, viewportIndices],
  );
  const currentKey = current ? `${engine}:${language}:${current.index}` : '';
  const cached = cache[currentKey];
  const paragraphs = matchesCachedEngine(cached, sourceSignature, engine)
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

  function readChapter(chapterIndex: number, signature: string, target: TranslationLanguage, activeEngine: TranslationEngine) {
    const key = `${activeEngine}:${target}:${chapterIndex}`;
    const entry = cacheRef.current[key];
    if (matchesCachedEngine(entry, signature, activeEngine)) return Promise.resolve(entry);
    const lookupKey = `${key}:${signature}`;
    const pending = cacheReads.current.get(lookupKey);
    if (pending) return pending;
    const loading = getChapterTranslation(bookId, chapterIndex, target).then(saved => {
      const value: ChapterTranslation = matchesCachedEngine(saved, signature, activeEngine)
        ? saved
        : {
            signature,
            engine: activeEngine,
            promptVersion: activeEngine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
            paragraphs: {},
          };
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
    if (!ready || !current) return;
    loadCachedChapter(current.index, sourceSignature);
    // Hydrate cached translations for immediately adjacent chapters so seamless scroll shows them right away.
    const nextCh = chapters[current.index + 1];
    if (nextCh?.blocks?.length) {
      const nextSrc = chapterSource(nextCh);
      if (nextSrc.length) loadCachedChapter(nextCh.index, chapterSignature(nextSrc));
    }
    const prevCh = chapters[current.index - 1];
    if (prevCh?.blocks?.length) {
      const prevSrc = chapterSource(prevCh);
      if (prevSrc.length) loadCachedChapter(prevCh.index, chapterSignature(prevSrc));
    }
  }, [ready, current, sourceSignature, language, engine, chapters]);

  const aiConfigSignature = `${aiSettings?.chatProvider ?? ''}|${aiSettings?.baseUrl ?? ''}|${aiSettings?.model ?? ''}|${aiSettings?.chatGptModel ?? ''}|${aiSettings?.claudeModel ?? ''}|${aiSettings?.geminiModel ?? ''}|${aiSettings?.miniMaxModel ?? ''}|${aiSettings?.kimiModel ?? ''}|${aiSettings?.qwenModel ?? ''}|${aiSettings?.mistralModel ?? ''}`;

  useEffect(() => {
    setProblem(null);
    setRunning(false);
    if (!ready || !visible || !canTranslate) return;
    const session = { controller: new AbortController(), running: false, failed: false } satisfies TranslationSession;
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      session.controller.abort();
    };
  }, [bookId, language, engine, visible, ready, canTranslate, retry, aiConfigSignature]);

  const processViewport = useEffectEvent(async (session: TranslationSession, target: TranslationLanguage, activeEngine: TranslationEngine) => {
    const { signal } = session.controller;
    if (session.running || session.failed) return;
    session.running = true;
    const PREFETCH_AHEAD = 12;
    const PREFETCH_BEHIND = 6;
    const ADJACENT_NEXT_PARAS = 8;
    const ADJACENT_PREV_PARAS = 4;
    try {
      while (session.latest && !signal.aborted) {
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
            const adjSource = chapterSource(ch);
            if (!adjSource.length) return false;
            const adjSig = chapterSignature(adjSource);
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

        if (!pending.length) break;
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
        if (session.latest !== view) continue;
        const firstPendingPos = targetView.source.findIndex(part => part.index === pending[0].index);
        const contextBefore = firstPendingPos > 0
          ? targetView.source.slice(Math.max(0, firstPendingPos - 3), firstPendingPos).map(part => ({
              source: part.text,
              translated: targetCached.paragraphs[part.index],
            }))
          : undefined;
        const result = await session.translator.translate(pending, {
          contextBefore,
          chapterTitle: targetView.chapterTitle,
        });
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
        writes.current = writes.current.then(() => saveChapterTranslation(bookId, targetView.chapterIndex, target, next)).catch(() => {});
        // Let the reader report the new viewport after inline paragraphs reflow the text.
        await new Promise(resolve => window.setTimeout(resolve, isPrefetch ? 120 : 190));
      }
    } catch (error) {
      if (!signal.aborted) {
        session.failed = true;
        setProblem(translationProblem(error));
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
    if (request?.indices.length) void processViewport(session, language, engine);
  }, [request, language, engine, ready, visible, canTranslate, retry, aiConfigSignature]);

  const updatePreferences = (next: BookTranslationPreferences) => {
    setPreferences(next);
    writes.current = writes.current.then(() => saveBookTranslationPreferences(bookId, next)).catch(() => {});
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

  useEffect(() => {
    let active = true;
    const refreshLocalMt = () => {
      void getLocalMtStatus()
        .then((status) => {
          if (active) setLocalMtStatus(status);
        })
        .catch(() => {});
    };
    refreshLocalMt();
    let unlisten: (() => void) | undefined;
    void subscribeLocalMtProgress((progress) => {
      if (!active) return;
      setLocalMtProgress(progress);
      if (progress.stage === 'done') {
        refreshLocalMt();
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    window.addEventListener('plip:local-mt-status-changed', refreshLocalMt);
    return () => {
      active = false;
      unlisten?.();
      window.removeEventListener('plip:local-mt-status-changed', refreshLocalMt);
    };
  }, []);

  const installLocalMtModel = async () => {
    setLocalMtError(null);
    setLocalMtStatus((prev) => ({ ...prev, installing: true }));
    setLocalMtProgress({ stage: 'prepare', progress: 0.02, message: '正在准备下载混元 Hy-MT3-1.8B…' });
    try {
      const next = await installLocalMt();
      setLocalMtStatus(next);
      setLocalMtProgress(null);
      window.dispatchEvent(new Event('plip:local-mt-status-changed'));
      setRetry((attempt) => attempt + 1);
    } catch (error) {
      setLocalMtError(error instanceof Error ? error.message : String(error));
      setLocalMtProgress(null);
      const status = await getLocalMtStatus().catch(() => null);
      if (status) setLocalMtStatus(status);
      else setLocalMtStatus((prev) => ({ ...prev, installing: false }));
    }
  };

  const retranslateChapter = () => {
    if (!current) return;
    const key = `${engine}:${language}:${current.index}`;
    const empty: ChapterTranslation = {
      signature: sourceSignature,
      engine,
      promptVersion: engine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
      paragraphs: {},
    };
    remember(key, empty);
    writes.current = writes.current
      .then(() => saveChapterTranslation(bookId, current.index, language, empty))
      .catch(() => {});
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
    ready, language, engine, visible, running, problem,
    localMtStatus, localMtProgress, localMtError, installLocalMtModel,
    paragraphs: visible ? paragraphs : undefined,
    getChapterParagraphs,
    hasChapterTranslation: Boolean(paragraphs && Object.keys(paragraphs).length),
    firstVisibleTranslation: viewportIndices?.find(index => Boolean(paragraphs?.[index])),
    changeLanguage: (language: TranslationLanguage) => updatePreferences({ ...preferences, language }),
    changeEngine,
    setVisible: (visible: boolean) => updatePreferences({ language, visible }),
    retry: () => setRetry(attempt => attempt + 1),
    retranslateChapter,
  };
}
