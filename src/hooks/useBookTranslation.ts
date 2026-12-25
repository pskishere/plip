import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale, type Locale } from '../lib/i18n';
import { isEphemeralBookId } from '../lib/books/ephemeralBook';
import { isIosRuntime, isAndroidRuntime } from '../lib/native/tauriBridge';
import { useHasOnlineDesktop } from '../lib/media/deviceEventBus';
import {
  chapterSource, createChapterTranslator, extractBookGlossaryWithLlm, LLM_TRANSLATION_PROMPT_VERSION,
  loadBookGlossary, normalizeTranslationEngine, saveBookGlossary, translationLanguages,
  type BookTranslationContext, type BookTranslationPreferences, type ChapterTranslation,
  type TranslationEngine, type TranslationGlossaryEntry, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  classifyTranslationProblem, createEmptyChapterTranslation, describeChapterSource,
  matchesCachedTranslationEngine, wholeBookJobKey, wholeBookTranslationManager,
  type TranslationProblem,
} from '../lib/ai/wholeBookTranslationManager';
import {
  DESKTOP_JOBS_CHANGED_EVENT,
  enqueueDesktopBookTranslationJob,
  findDesktopComputeJobForBook,
  loadDesktopComputeJobs,
  useCloudDriveConnected,
} from '../lib/media/desktopComputeJobs';
import { missingChatField } from '../lib/ai/modelSettings';
import { translationModelDownload } from './useOfflineModelDownload';
import {
  getBookTranslationPreferences, getChapterTranslation, getDefaultTranslationPreferences,
  saveBookTranslationPreferences, saveChapterTranslation, saveDefaultTranslationPreferences,
} from '../lib/storage/db';
import {
  isHandheldDevice,
  isMobilePerfProfile,
  MOBILE_TRANSLATION_CACHE_LIMIT,
  upsertWithLruLimit,
} from '../lib/mobilePerf';
import type { AiSettings, ChapterData } from '../types/book';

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

function canTranslateViewport(engine: TranslationEngine): boolean {
  return document.visibilityState === 'visible' && (engine !== 'llm' || navigator.onLine);
}

const describeChapter = describeChapterSource;
const translationProblem = classifyTranslationProblem;
const matchesCachedEngine = matchesCachedTranslationEngine;
const emptyChapterTranslation = createEmptyChapterTranslation;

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

function resolveDefaultTranslationLanguage(locale: Locale): TranslationLanguage {
  if (Object.hasOwn(translationLanguages, locale)) return locale as TranslationLanguage;
  const base = locale.split('-')[0];
  if (base && Object.hasOwn(translationLanguages, base)) return base as TranslationLanguage;
  return 'en';
}

export function useBookTranslation(
  bookId: string,
  chapters: ChapterData[],
  current: ChapterData | undefined,
  bookLanguage: string | string[] | undefined,
  viewportIndices: readonly number[] | undefined,
  canTranslate: boolean,
  aiSettings?: AiSettings,
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor'>,
  { panelOpen, wholeBookAvailable, leavingReader }: {
    panelOpen: boolean;
    wholeBookAvailable: boolean;
    leavingReader: boolean;
  } = { panelOpen: false, wholeBookAvailable: canTranslate, leavingReader: false },
  /** Turn the live translation on without the user asking for it (e.g. video subtitles). */
  defaultAutoTranslate = false,
) {
  const locale = useLocale();
  // A phone never starts a whole-book translation by itself. It hands the
  // book to an online desktop only after the reader asks, and while that
  // job is still queued it leaves the chapters to the desktop.
  const cloudConnected = useCloudDriveConnected();
  const hasOnlineDesktop = useHasOnlineDesktop();
  const phoneRuntime = isIosRuntime() || isAndroidRuntime();
  const delegateWholeBook = cloudConnected && phoneRuntime && hasOnlineDesktop;
  const [desktopJobActive, setDesktopJobActive] = useState(false);
  const [preferences, setPreferences] = useState<BookTranslationPreferences>({
    language: resolveDefaultTranslationLanguage(locale),
    visible: false,
  });
  const [preferredEngine, setPreferredEngine] = useState<TranslationEngine>('llm');
  // Phones keep the saved engine for a desktop job, but do not run or download
  // an on-device model themselves.
  const engine: TranslationEngine = isHandheldDevice() && preferredEngine !== 'llm' ? 'llm' : preferredEngine;
  const [ready, setReady] = useState(false);
  const [cache, setCache] = useState<Record<string, ChapterTranslation>>({});
  const cacheRef = useRef<Record<string, ChapterTranslation>>({});
  const cacheReads = useRef(new Map<string, Promise<ChapterTranslation>>());
  const writes = useRef(Promise.resolve());
  const sessionRef = useRef<TranslationSession | null>(null);
  const translationWork = useRef(Promise.resolve());
  const wholeBookJobs = useSyncExternalStore(
    wholeBookTranslationManager.subscribe,
    wholeBookTranslationManager.getSnapshot,
    wholeBookTranslationManager.getSnapshot,
  );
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
  const [glossary, setGlossary] = useState<TranslationGlossaryEntry[]>(() => loadBookGlossary(bookId));
  const [extractingGlossary, setExtractingGlossary] = useState(false);
  const glossaryRef = useRef(glossary);
  glossaryRef.current = glossary;
  useEffect(() => {
    setGlossary(loadBookGlossary(bookId));
  }, [bookId]);
  const { status: localMtStatus, progress: localMtProgress, error: localMtError } = translationModelDownload.useDownloadStatus();
  const canRunEngine = engine !== 'hy_mt' || localMtStatus?.supported === true;
  const localMtReady = engine === 'hy_mt' && localMtStatus?.ready === true;
  const aiConfigured = Boolean(aiSettings) && missingChatField(aiSettings!) === null;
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
        setPreferredEngine(defaults?.engine
          ? normalizeTranslationEngine(defaults.engine)
          : (aiSettingsRef.current && missingChatField(aiSettingsRef.current) === null ? 'llm' : 'local'));
        if (saved && Object.hasOwn(translationLanguages, saved.language)) {
          setPreferences(saved);
          return;
        }
        const defaultLang: TranslationLanguage =
          defaults?.language && defaults.language !== 'auto' && Object.hasOwn(translationLanguages, defaults.language)
            ? defaults.language
            : resolveDefaultTranslationLanguage(locale);
        setPreferences({
          language: defaultLang,
          // Videos open with translation on when defaultAutoTranslate is set;
          // the panel switch then only turns it off. A saved preference above already won.
          visible: defaultAutoTranslate || Boolean(defaults?.autoShow),
        });
      }).catch(() => {});

    void load().finally(() => {
      if (active) setReady(true);
    });
    const onDefaultsChanged = () => {
      void load();
    };
    const onLibrarySynced = () => {
      cacheRef.current = {};
      cacheReads.current.clear();
      setCache({});
      void load();
    };
    window.addEventListener('plip:translation-defaults-changed', onDefaultsChanged);
    window.addEventListener('plip:library-synced', onLibrarySynced);
    return () => {
      active = false;
      window.removeEventListener('plip:translation-defaults-changed', onDefaultsChanged);
      window.removeEventListener('plip:library-synced', onLibrarySynced);
    };
  }, [bookId, defaultAutoTranslate, locale]);

  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;

  useEffect(() => {
    const onMemoryPressure = () => {
      const keepKey = currentKeyRef.current;
      const keep = keepKey ? cacheRef.current[keepKey] : undefined;
      const trimmed: Record<string, ChapterTranslation> = keep && keepKey ? { [keepKey]: keep } : {};
      cacheRef.current = trimmed;
      setCache(trimmed);
    };
    window.addEventListener('plip:memory-pressure', onMemoryPressure);
    return () => window.removeEventListener('plip:memory-pressure', onMemoryPressure);
  }, []);

  // Notice a whole-book job the reader already asked for. Opening the book
  // does not create one.
  useEffect(() => {
    if (!cloudConnected || !phoneRuntime || isEphemeralBookId(bookId)) {
      setDesktopJobActive(false);
      return;
    }
    let active = true;
    const refresh = () => {
      void loadDesktopComputeJobs().then((store) => {
        if (!active) return;
        const job = findDesktopComputeJobForBook(store, bookId, 'book_translation', language);
        const busy = job?.status === 'pending' || job?.status === 'running';
        setDesktopJobActive(Boolean(busy));
      }).catch(() => {});
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    };
  }, [cloudConnected, phoneRuntime, bookId, language]);

  const remember = useCallback((key: string, value: ChapterTranslation) => {
    if (isMobilePerfProfile()) {
      const next = upsertWithLruLimit(
        cacheRef.current,
        key,
        value,
        MOBILE_TRANSLATION_CACHE_LIMIT,
        currentKeyRef.current || undefined,
      );
      cacheRef.current = next;
      setCache(next);
      return;
    }
    cacheRef.current[key] = value;
    setCache(previous => ({ ...previous, [key]: value }));
  }, []);

  function queueTranslation(work: () => Promise<void>) {
    translationWork.current = translationWork.current.then(work).catch(() => {});
  }

  const writeChapter = useCallback((index: number, target: TranslationLanguage, value: ChapterTranslation) => {
    const write = writes.current.then(() => saveChapterTranslation(bookId, index, target, value));
    writes.current = write.catch(() => {});
    return write;
  }, [bookId]);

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
  const wholeBook = wholeBookJobs.get(wholeBookJobKey(bookId, engine, language));
  const wholeBookRunning = wholeBook?.phase === 'running';

  useEffect(() => {
    return wholeBookTranslationManager.subscribeChapterUpdates(update => {
      if (update.bookId !== bookId || update.engine !== engine || update.language !== language) return;
      const key = `${update.engine}:${update.language}:${update.chapterIndex}`;
      const currentIndex = currentChapterRef.current?.index;
      if (cacheRef.current[key] || (currentIndex !== undefined && Math.abs(currentIndex - update.chapterIndex) <= 1)) {
        cacheRef.current[key] = update.translation;
        setCache(previous => ({ ...previous, [key]: update.translation }));
      }
    });
  }, [bookId, engine, language]);

  useEffect(() => {
    setProblem(null);
    setRunning(false);
    if (!ready || !autoTranslate || !canTranslate || !canRunEngine || wholeBookRunning || leavingReader || desktopJobActive) return;
    const session: TranslationSession = {
      controller: new AbortController(), running: false, failed: false, suspension: 0,
    };
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      session.controller.abort();
      session.translator?.dispose();
      session.translator = undefined;
    };
  }, [bookId, language, engine, autoTranslate, ready, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, wholeBookRunning, leavingReader, desktopJobActive]);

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
            bookContext: { ...bookContextRef.current, glossary: glossaryRef.current },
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
      !wholeBookRunning && canTranslateViewport(engine)) {
      if (desktopJobActive) return;
      session.running = true;
      queueTranslation(() => processViewport(session, language, engine));
    }
  }, [request, language, engine, ready, autoTranslate, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, resumeRevision, wholeBookRunning, leavingReader, desktopJobActive]);

  const pauseWholeBook = useCallback(() => {
    wholeBookTranslationManager.pause(bookId, engine, language);
  }, [bookId, engine, language]);

  useEffect(() => {
    const handleAvailability = () => {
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

  const updatePreferences = useCallback((next: BookTranslationPreferences) => {
    setPreferences(next);
    writes.current = writes.current.then(() => saveBookTranslationPreferences(bookId, next)).catch(() => {});
  }, [bookId]);

  const translateBook = useCallback(() => {
    const total = chaptersRef.current.length;
    if (!ready || !wholeBookAvailable || !canRunEngine || leavingReader || !total || wholeBookRunning) return;
    // A phone with an online desktop hands the whole-book run to the desktop
    // instead of burning its own battery on it.
    if (delegateWholeBook && !isEphemeralBookId(bookId)) {
      setDesktopJobActive(true);
      sessionRef.current?.controller.abort();
      sessionRef.current = null;
      enqueueDesktopBookTranslationJob({
        bookId,
        bookTitle: bookContextRef.current?.bookTitle ?? '',
        targetLanguage: language,
        translationEngine: engine,
        totalChapters: total,
      }).catch(() => {});
      return;
    }
    sessionRef.current?.controller.abort();
    if (showSavedTranslations === undefined) updatePreferences({ ...preferences, showSavedTranslations: true });
    wholeBookTranslationManager.start({
      bookId,
      totalChapters: total,
      startChapterIndex: Math.min(total - 1, Math.max(0, currentChapterRef.current?.index ?? 0)),
      knownChapters: chaptersRef.current,
      bookLanguage,
      language,
      engine,
      aiSettings: aiSettingsRef.current,
      bookContext: { ...bookContextRef.current, glossary: glossaryRef.current },
    });
  }, [
    bookId, bookLanguage, canRunEngine, delegateWholeBook, engine, language, leavingReader,
    preferences, ready, showSavedTranslations, updatePreferences, wholeBookAvailable, wholeBookRunning,
  ]);

  const updateGlossary = useCallback((entries: TranslationGlossaryEntry[]) => {
    const saved = saveBookGlossary(bookId, entries);
    setGlossary(saved);
    // Reset active translator session so subsequent batches pick up the updated glossary.
    if (sessionRef.current?.translator) {
      sessionRef.current.translator.dispose();
      sessionRef.current.translator = undefined;
    }
  }, [bookId]);

  const extractGlossary = useCallback(async () => {
    if (extractingGlossary) return;
    setExtractingGlossary(true);
    try {
      const sourceChapter = currentChapterRef.current ?? chaptersRef.current[0];
      const parts = [
        ...(sourceChapter ? chapterSource(sourceChapter).slice(0, 14) : []),
        ...chaptersRef.current.slice(0, 3).flatMap((ch) => chapterSource(ch).slice(0, 6)),
      ];
      const sample = parts.map((p) => p.text.slice(0, 360)).join('\n');
      const extracted = await extractBookGlossaryWithLlm({
        sample,
        targetLanguage: language,
        aiSettings: aiSettingsRef.current,
        bookContext: bookContextRef.current,
      });
      if (extracted.length > 0) {
        updateGlossary([...glossaryRef.current, ...extracted]);
      }
    } finally {
      setExtractingGlossary(false);
    }
  }, [extractingGlossary, language, updateGlossary]);

  const changeEngine = useCallback((nextEngine: TranslationEngine) => {
    // A phone must not overwrite the shared engine. Desktop still reads it.
    if (isHandheldDevice()) return;
    setPreferredEngine(nextEngine);
    writes.current = writes.current.then(async () => {
      const defaults = await getDefaultTranslationPreferences();
      await saveDefaultTranslationPreferences({
        language: defaults?.language ?? 'auto',
        autoShow: Boolean(defaults?.autoShow),
        engine: nextEngine,
      });
    }).catch(() => {});
  }, []);

  const retranslateChapter = useCallback(() => {
    if (!current || wholeBookRunning) return;
    const key = `${engine}:${language}:${current.index}`;
    const empty = emptyChapterTranslation(describeChapter(current).signature, engine);
    remember(key, empty);
    void writeChapter(current.index, language, empty).catch(() => {});
    wholeBookTranslationManager.clearJob(bookId, engine, language);
    setRetry(attempt => attempt + 1);
  }, [bookId, current, engine, language, remember, wholeBookRunning, writeChapter]);

  const getChapterParagraphs = useCallback((chapterIdx: number): Record<number, string> | undefined => {
    if (!visible || chapterIdx < 0 || chapterIdx >= chapters.length) return undefined;
    const ch = chapters[chapterIdx];
    if (!ch?.blocks?.length) return undefined;
    const entry = cache[`${engine}:${language}:${chapterIdx}`];
    if (!entry || (entry.engine ?? 'local') !== engine) return undefined;
    if (engine === 'llm' && (entry.promptVersion ?? 1) < LLM_TRANSLATION_PROMPT_VERSION) return undefined;
    return entry.paragraphs;
  }, [cache, chapters, engine, language, visible]);

  const installLocalMtModel = useCallback(
    () => translationModelDownload.install().catch(() => {}),
    [],
  );
  const changeLanguage = useCallback(
    (nextLanguage: TranslationLanguage) => updatePreferences({ ...preferences, language: nextLanguage }),
    [preferences, updatePreferences],
  );
  const setVisible = useCallback(
    (nextVisible: boolean) => updatePreferences({ ...preferences, visible: nextVisible }),
    [preferences, updatePreferences],
  );
  const setShowSavedTranslations = useCallback(
    (nextShow: boolean) => updatePreferences({ ...preferences, showSavedTranslations: nextShow }),
    [preferences, updatePreferences],
  );
  const triggerRetry = useCallback(() => setRetry(attempt => attempt + 1), []);
  const hasChapterTranslation = Boolean(paragraphs && Object.keys(paragraphs).length);

  return useMemo(() => ({
    ready, language, engine, desktopEngine: preferredEngine, visible, autoTranslate, showSavedTranslations, running, problem,
    wholeBook, wholeBookProblem: wholeBook?.problem ?? null, translateBook, pauseWholeBook, aiConfigured,
    localMtStatus, localMtProgress, localMtError,
    installLocalMtModel,
    paragraphs: visible ? paragraphs : undefined,
    getChapterParagraphs,
    hasChapterTranslation,
    changeLanguage,
    changeEngine,
    setVisible,
    setShowSavedTranslations,
    retry: triggerRetry,
    retranslateChapter,
    glossary,
    extractingGlossary,
    updateGlossary,
    extractGlossary,
  }), [
    aiConfigured, autoTranslate, changeEngine, changeLanguage, engine, extractGlossary, extractingGlossary,
    getChapterParagraphs, glossary, hasChapterTranslation, installLocalMtModel, language, localMtError,
    localMtProgress, localMtStatus, paragraphs, pauseWholeBook, preferredEngine, problem, ready,
    retranslateChapter, running, setShowSavedTranslations, setVisible, showSavedTranslations,
    translateBook, triggerRetry, updateGlossary, visible, wholeBook,
  ]);
}
