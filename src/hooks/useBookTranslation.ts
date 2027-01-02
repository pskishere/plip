import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale, type Locale } from '../lib/i18n';
import { isEphemeralBookId } from '../lib/books/ephemeralBook';
import { cancelLocalMt, isIosRuntime, isAndroidRuntime } from '../lib/native/tauriBridge';
import { isLocalTranslationEngine, localModelCoordinator } from '../lib/native/localModelResourceGuard';
import {
  DEVICE_BUS_RECONNECTED_EVENT,
  useHasLiveTranslationDesktop,
  useHasOnlineDesktop,
} from '../lib/media/deviceEventBus';
import {
  buildTranslationPackId, chapterSource, createChapterTranslator, DEFAULT_TRANSLATION_PACK_ID,
  extractBookGlossaryWithLlm, hydrateBookGlossary, isValidTranslationPackId, LLM_TRANSLATION_PROMPT_VERSION,
  loadBookGlossary, normalizeTranslationEngine, saveBookGlossary, TranslationLanguageError, translationLanguages,
  type BookTranslationContext, type BookTranslationPreferences, type ChapterTranslation,
  type TranslationEngine, type TranslationGlossaryEntry, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  CHAPTER_TRANSLATION_UPDATED_EVENT, classifyTranslationProblem, createEmptyChapterTranslation,
  describeChapterSource, hasReusableChapterTranslation, wholeBookJobKey, wholeBookTranslationManager,
  type ChapterTranslationUpdate, type TranslationProblem,
} from '../lib/ai/wholeBookTranslationManager';
import {
  canRunDesktopComputeJobs,
  cancelDesktopComputeJob,
  DESKTOP_JOBS_CHANGED_EVENT,
  enqueueDesktopBookTranslationJob,
  listDesktopComputeJobsForBook,
  loadDesktopComputeJobs,
  pauseDesktopComputeJob,
  useCloudDriveConnected,
  type DesktopComputeJob,
} from '../lib/media/desktopComputeJobs';
import {
  DesktopLiveTranslationError,
  requestDesktopLiveTranslation,
} from '../lib/media/liveDesktopTranslation';
import { missingChatField } from '../lib/ai/modelSettings';
import { resolveTranslationModelLabel } from '../lib/media/resourceMeta';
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

function canTranslateViewport(engine: TranslationEngine, useDesktopLive = false): boolean {
  // When delegating viewport translation to an online desktop model, allow the
  // active batch/lookahead to finish even if the phone briefly backgrounds.
  if (useDesktopLive) return navigator.onLine;
  return document.visibilityState === 'visible' && (engine !== 'llm' || navigator.onLine);
}

const DESKTOP_LIVE_FALLBACK_COOLDOWN_MS = 30_000;
const VIEWPORT_SYNC_DEBOUNCE_MS = 5_000;

const describeChapter = describeChapterSource;
const translationProblem = classifyTranslationProblem;
const matchesCachedEngine = hasReusableChapterTranslation;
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

function samePackMap(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a![key] !== b?.[key]) return false;
  }
  return true;
}

function sameTranslationPreferences(a: BookTranslationPreferences, b: BookTranslationPreferences): boolean {
  return (
    a.language === b.language &&
    a.visible === b.visible &&
    a.showSavedTranslations === b.showSavedTranslations &&
    samePackMap(a.activePackByLanguage, b.activePackByLanguage)
  );
}

function mergeChapterTranslationNonDestructive(
  existing: ChapterTranslation | undefined,
  incoming: ChapterTranslation,
): ChapterTranslation | null {
  if (!existing || existing.signature !== incoming.signature) {
    return incoming;
  }
  let changed = false;
  const merged: Record<number, string> = { ...existing.paragraphs };
  for (const [k, text] of Object.entries(incoming.paragraphs)) {
    const idx = Number(k);
    if (text && merged[idx] === undefined) {
      merged[idx] = text;
      changed = true;
    }
  }
  if (!changed) return null;
  return {
    ...incoming,
    updatedAt: Math.max(existing.updatedAt ?? 0, incoming.updatedAt ?? 0) || Date.now(),
    paragraphs: merged,
  };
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
  { panelOpen, wholeBookAvailable, leavingReader, isPrivate = false }: {
    panelOpen: boolean;
    wholeBookAvailable: boolean;
    leavingReader: boolean;
    isPrivate?: boolean;
  } = { panelOpen: false, wholeBookAvailable: canTranslate, leavingReader: false, isPrivate: false },
  /** Turn the live translation on without the user asking for it (e.g. video subtitles). */
  defaultAutoTranslate = false,
) {
  const locale = useLocale();
  // A phone never starts a whole-book translation by itself. It hands the
  // book to an online desktop only after the reader asks, and while that
  // job is still queued it leaves the chapters to the desktop.
  const cloudConnected = useCloudDriveConnected();
  const hasOnlineDesktop = useHasOnlineDesktop();
  const hasLiveTranslationDesktop = useHasLiveTranslationDesktop();
  const phoneRuntime = isIosRuntime() || isAndroidRuntime();
  const delegateWholeBook = cloudConnected && phoneRuntime && hasOnlineDesktop;
  const canUseDesktopLive = !canRunDesktopComputeJobs() && cloudConnected && hasLiveTranslationDesktop;
  const [desktopLiveFallback, setDesktopLiveFallback] = useState(false);
  const desktopLiveCooldownUntilRef = useRef(0);
  const usingDesktopLive = canUseDesktopLive && !desktopLiveFallback;
  const [desktopJob, setDesktopJob] = useState<DesktopComputeJob | null>(null);
  const desktopJobActive = desktopJob?.status === 'pending' || desktopJob?.status === 'running';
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
  const viewportSyncTimerRef = useRef<number | null>(null);
  const viewportSyncDirtyRef = useRef(false);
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
  const [runningPhase, setRunningPhase] = useState<'idle' | 'viewport' | 'prefetch'>('idle');
  const running = runningPhase !== 'idle';
  const [problem, setProblem] = useState<TranslationProblem | null>(null);
  const [retry, setRetry] = useState(0);
  const [resumeRevision, setResumeRevision] = useState(0);
  const [glossary, setGlossary] = useState<TranslationGlossaryEntry[]>(() => loadBookGlossary(bookId));
  const [extractingGlossary, setExtractingGlossary] = useState(false);
  const glossaryRef = useRef(glossary);
  glossaryRef.current = glossary;
  useEffect(() => {
    let active = true;
    setGlossary(loadBookGlossary(bookId));
    void hydrateBookGlossary(bookId).then((hydrated) => {
      if (active) setGlossary(hydrated);
    }).catch(() => {});
    return () => { active = false; };
  }, [bookId]);
  const { status: localMtStatus, progress: localMtProgress, error: localMtError } = translationModelDownload.useDownloadStatus();
  const canRunEngine = engine !== 'hy_mt' || localMtStatus?.supported === true;
  const localMtReady = engine === 'hy_mt' && localMtStatus?.ready === true;
  const aiConfigured = Boolean(aiSettings) && missingChatField(aiSettings!) === null;
  const aiConfiguredRef = useRef(aiConfigured);
  aiConfiguredRef.current = aiConfigured;
  const canUseDesktopLiveRef = useRef(canUseDesktopLive);
  canUseDesktopLiveRef.current = canUseDesktopLive;
  const { language, visible: autoTranslate, showSavedTranslations } = preferences;
  const rawActivePackId = preferences.activePackByLanguage?.[language];
  const activePackId =
    rawActivePackId && isValidTranslationPackId(rawActivePackId)
      ? rawActivePackId
      : DEFAULT_TRANSLATION_PACK_ID;
  const activePackIdRef = useRef(activePackId);
  activePackIdRef.current = activePackId;
  const activePackStorageId = activePackId === DEFAULT_TRANSLATION_PACK_ID ? undefined : activePackId;
  useEffect(() => {
    desktopLiveCooldownUntilRef.current = 0;
    setDesktopLiveFallback(false);
  }, [canUseDesktopLive, bookId, language, activePackId, retry]);
  const visible = autoTranslate || showSavedTranslations === true;
  const enabled = ready && (panelOpen || (visible && canTranslate));
  const description = useMemo(
    () => (enabled && current ? describeChapter(current) : undefined),
    [enabled, current],
  );
  const previous = visible && current ? chapters[current.index - 1] : undefined;
  const next = visible && current ? chapters[current.index + 1] : undefined;
  const viewportIndicesKey = viewportIndices ? viewportIndices.join(',') : '';
  const request = useMemo<ChapterRequest | undefined>(
    () => current && description && {
      chapterIndex: current.index,
      chapterTitle: current.title,
      ...description,
      indices: viewportIndices ?? [],
    },
    // Key on viewportIndicesKey so identical viewport ranges keep a stable request identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [current, description, viewportIndicesKey],
  );
  const currentKey = current ? `${engine}:${language}:${activePackId}:${current.index}` : '';
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const languageRef = useRef(language);
  languageRef.current = language;
  const cached = cache[currentKey];
  const paragraphs = description && matchesCachedEngine(cached, description.signature, engine)
    ? cached.paragraphs
    : undefined;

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

  useEffect(() => {
    let active = true;
    const load = () =>
      Promise.all([
        getBookTranslationPreferences(bookId),
        getDefaultTranslationPreferences(),
      ]).then(([saved, defaults]) => {
        if (!active) return;
        const nextEngine = defaults?.engine
          ? normalizeTranslationEngine(defaults.engine)
          : (aiSettingsRef.current && missingChatField(aiSettingsRef.current) === null ? 'llm' : 'local');
        setPreferredEngine(prev => (prev === nextEngine ? prev : nextEngine));
        if (saved && Object.hasOwn(translationLanguages, saved.language)) {
          setPreferences(prev => (sameTranslationPreferences(prev, saved) ? prev : saved));
          return;
        }
        const defaultLang: TranslationLanguage =
          defaults?.language && defaults.language !== 'auto' && Object.hasOwn(translationLanguages, defaults.language)
            ? defaults.language
            : resolveDefaultTranslationLanguage(locale);
        const fallbackPrefs: BookTranslationPreferences = {
          language: defaultLang,
          // Videos open with translation on when defaultAutoTranslate is set;
          // the panel switch then only turns it off. A saved preference above already won.
          visible: defaultAutoTranslate || Boolean(defaults?.autoShow),
        };
        setPreferences(prev => (sameTranslationPreferences(prev, fallbackPrefs) ? prev : fallbackPrefs));
      }).catch(() => {});

    void load().finally(() => {
      if (active) setReady(true);
    });
    const onDefaultsChanged = () => {
      void load();
    };
    const onLibrarySynced = () => {
      // Wait for any in-flight local translation/pref writes, then refresh non-destructively.
      // Never wipe the active chapter's in-memory translations on sync — doing so makes every
      // translated paragraph vanish and re-expand across the whole page on every cloud sync.
      void writes.current
        .catch(() => {})
        .then(async () => {
          if (!active) return;
          await load();
          if (!active) return;
          void hydrateBookGlossary(bookId).then((hydrated) => {
            if (active) setGlossary(hydrated);
          }).catch(() => {});

          const activeKey = currentKeyRef.current;
          const activeChapter = currentChapterRef.current;
          const activeEngine = engineRef.current;
          const activeLang = languageRef.current;
          const activePack = activePackIdRef.current;
          const activePackStorage = activePack === DEFAULT_TRANSLATION_PACK_ID ? undefined : activePack;

          cacheReads.current.clear();
          const keepKeys = new Set<string>();
          if (activeKey) keepKeys.add(activeKey);
          if (activeChapter) {
            keepKeys.add(`${activeEngine}:${activeLang}:${activePack}:${activeChapter.index - 1}`);
            keepKeys.add(`${activeEngine}:${activeLang}:${activePack}:${activeChapter.index + 1}`);
          }
          const hadDistantKeys = Object.keys(cacheRef.current).some((k) => !keepKeys.has(k));
          if (hadDistantKeys) {
            const pruned: Record<string, ChapterTranslation> = {};
            for (const k of keepKeys) {
              if (cacheRef.current[k]) pruned[k] = cacheRef.current[k];
            }
            cacheRef.current = pruned;
            setCache(pruned);
          }

          if (!activeChapter || !activeKey) return;
          const refreshIndices = [activeChapter.index, activeChapter.index - 1, activeChapter.index + 1];
          for (const idx of refreshIndices) {
            if (!active) return;
            const ch = idx === activeChapter.index ? activeChapter : chaptersRef.current[idx];
            if (!ch?.blocks?.length) continue;
            const key = `${activeEngine}:${activeLang}:${activePack}:${ch.index}`;
            if (idx !== activeChapter.index && !cacheRef.current[key]) continue;
            const { signature } = describeChapter(ch);
            const saved = await getChapterTranslation(bookId, ch.index, activeLang, activePackStorage).catch(() => undefined);
            if (!active || !matchesCachedEngine(saved, signature, activeEngine)) continue;
            const merged = mergeChapterTranslationNonDestructive(cacheRef.current[key], saved);
            if (merged) {
              remember(key, merged);
            }
          }
        });
    };
    window.addEventListener('plip:translation-defaults-changed', onDefaultsChanged);
    window.addEventListener('plip:library-synced', onLibrarySynced);
    return () => {
      active = false;
      window.removeEventListener('plip:translation-defaults-changed', onDefaultsChanged);
      window.removeEventListener('plip:library-synced', onLibrarySynced);
    };
  }, [bookId, defaultAutoTranslate, locale, remember]);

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

  // Notice an active whole-book desktop compute job for this book on both
  // desktop and phone so the reader never duplicates work and can show/stop it.
  useEffect(() => {
    if (!cloudConnected || isEphemeralBookId(bookId)) {
      setDesktopJob(null);
      return;
    }
    let active = true;
    const refresh = () => {
      void loadDesktopComputeJobs().then((store) => {
        if (!active) return;
        const jobs = listDesktopComputeJobsForBook(store, bookId, 'book_translation');
        const isActiveJob = (job: DesktopComputeJob) =>
          job.status === 'pending' || job.status === 'running';
        const matched = jobs.find(
          (job) =>
            isActiveJob(job)
            && job.targetLanguage === language
            && (job.translationPackId ?? DEFAULT_TRANSLATION_PACK_ID) === activePackId,
        )
          ?? jobs.find((job) => isActiveJob(job) && job.targetLanguage === language)
          ?? jobs.find(isActiveJob)
          ?? null;
        setDesktopJob(matched);
      }).catch(() => {});
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, [activePackId, cloudConnected, bookId, language]);

  function queueTranslation(work: () => Promise<void>) {
    translationWork.current = translationWork.current.then(work).catch(() => {});
  }

  const dispatchViewportCloudSync = useCallback((targetBookId: string) => {
    if (isEphemeralBookId(targetBookId)) return;
    void writes.current.catch(() => {}).then(() => {
      window.dispatchEvent(new CustomEvent('plip:request-cloud-sync', {
        detail: { notifyPeers: false, bookId: targetBookId },
      }));
    });
  }, []);

  const scheduleViewportCloudSync = useCallback(() => {
    if (isEphemeralBookId(bookId)) return;
    viewportSyncDirtyRef.current = true;
    if (viewportSyncTimerRef.current !== null) {
      window.clearTimeout(viewportSyncTimerRef.current);
    }
    viewportSyncTimerRef.current = window.setTimeout(() => {
      viewportSyncTimerRef.current = null;
      if (!viewportSyncDirtyRef.current) return;
      viewportSyncDirtyRef.current = false;
      dispatchViewportCloudSync(bookId);
    }, VIEWPORT_SYNC_DEBOUNCE_MS);
  }, [bookId, dispatchViewportCloudSync]);

  useEffect(() => {
    return () => {
      if (viewportSyncTimerRef.current !== null) {
        window.clearTimeout(viewportSyncTimerRef.current);
        viewportSyncTimerRef.current = null;
      }
      if (viewportSyncDirtyRef.current) {
        viewportSyncDirtyRef.current = false;
        dispatchViewportCloudSync(bookId);
      }
    };
  }, [bookId, dispatchViewportCloudSync]);

  const writeChapter = useCallback((
    index: number,
    target: TranslationLanguage,
    value: ChapterTranslation,
    options?: { silent?: boolean; packId?: string },
  ) => {
    const write = writes.current.then(() => saveChapterTranslation(bookId, index, target, value, options));
    writes.current = write.catch(() => {});
    return write;
  }, [bookId]);

  function readChapter(
    chapterIndex: number,
    signature: string,
    target: TranslationLanguage,
    activeEngine: TranslationEngine,
    packId: string = activePackIdRef.current,
  ) {
    const storagePackId = packId === DEFAULT_TRANSLATION_PACK_ID ? undefined : packId;
    const key = `${activeEngine}:${target}:${packId}:${chapterIndex}`;
    const entry = cacheRef.current[key];
    if (matchesCachedEngine(entry, signature, activeEngine)) return Promise.resolve(entry);
    const lookupKey = `${key}:${signature}`;
    const pending = cacheReads.current.get(lookupKey);
    if (pending) return pending;
    const loading = getChapterTranslation(bookId, chapterIndex, target, storagePackId).then(saved => {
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
    void readChapter(chapterIndex, signature, language, engine, activePackId).catch(() => {});
  });
  useEffect(() => {
    if (!description || !current) return;
    loadCachedChapter(current.index, description.signature);
    for (const neighbor of [previous, next]) {
      if (!neighbor?.blocks?.length) continue;
      const { source, signature } = describeChapter(neighbor);
      if (source.length) loadCachedChapter(neighbor.index, signature);
    }
  }, [current, description, language, engine, activePackId, previous, next]);

  const aiConfigSignature = `${aiSettings?.chatProvider ?? ''}|${aiSettings?.baseUrl ?? ''}|${aiSettings?.model ?? ''}|${aiSettings?.chatGptModel ?? ''}|${aiSettings?.claudeModel ?? ''}|${aiSettings?.geminiModel ?? ''}|${aiSettings?.miniMaxModel ?? ''}|${aiSettings?.kimiModel ?? ''}|${aiSettings?.qwenModel ?? ''}|${aiSettings?.mistralModel ?? ''}`;
  const exactWholeBook = wholeBookJobs.get(wholeBookJobKey(bookId, engine, language, activePackStorageId));
  const wholeBook = exactWholeBook?.phase === 'running'
    ? exactWholeBook
    : wholeBookTranslationManager.findBookActiveJob(bookId) ?? exactWholeBook;
  const wholeBookRunning = wholeBook?.phase === 'running';

  useEffect(() => {
    const applyChapterUpdate = (update: ChapterTranslationUpdate) => {
      if (update.bookId !== bookId || update.language !== language) return;
      if ((update.packId ?? DEFAULT_TRANSLATION_PACK_ID) !== activePackId) return;
      const key = `${engine}:${update.language}:${activePackId}:${update.chapterIndex}`;
      const currentIndex = currentChapterRef.current?.index;
      if (cacheRef.current[key] || (currentIndex !== undefined && Math.abs(currentIndex - update.chapterIndex) <= 1)) {
        const merged = mergeChapterTranslationNonDestructive(cacheRef.current[key], update.translation);
        if (merged) {
          remember(key, merged);
        }
      }
    };
    const unsubscribeWholeBook = wholeBookTranslationManager.subscribeChapterUpdates(applyChapterUpdate);
    const onWorkerChapterUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChapterTranslationUpdate>)?.detail;
      if (detail) applyChapterUpdate(detail);
    };
    window.addEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onWorkerChapterUpdated);
    return () => {
      unsubscribeWholeBook();
      window.removeEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onWorkerChapterUpdated);
    };
  }, [activePackId, bookId, engine, language, remember]);

  useEffect(() => {
    setProblem(null);
    setRunningPhase('idle');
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
  }, [bookId, language, engine, activePackId, autoTranslate, ready, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, wholeBookRunning, leavingReader, desktopJobActive, canUseDesktopLive]);

  const processViewport = useEffectEvent(async (
    session: TranslationSession,
    target: TranslationLanguage,
    activeEngine: TranslationEngine,
    packId: string,
  ) => {
    const storagePackId = packId === DEFAULT_TRANSLATION_PACK_ID ? undefined : packId;
    const { signal } = session.controller;
    const suspension = session.suspension;
    // Keep ahead-of-viewport prefetch modest so live reading feels snappy
    // without running tens of background inference requests while stationary.
    const PREFETCH_AHEAD = activeEngine === 'llm' ? 6 : 3;
    const ADJACENT_NEXT_PARAS = 2;
    const preferDesktopLive = () =>
      canUseDesktopLiveRef.current && Date.now() >= desktopLiveCooldownUntilRef.current;
    try {
      while (session.latest && !signal.aborted && canTranslateViewport(activeEngine, preferDesktopLive())) {
        const view = session.latest;
        const viewKey = `${view.chapterIndex}|${view.signature}|${view.indices.join(',')}`;
        const viewChanged = () => {
          const latest = session.latest;
          if (!latest) return true;
          if (latest === view) return false;
          return `${latest.chapterIndex}|${latest.signature}|${latest.indices.join(',')}` !== viewKey;
        };
        const cached = await readChapter(view.chapterIndex, view.signature, target, activeEngine, packId);
        if (viewChanged()) continue;
        const visibleSet = new Set(view.indices);
        const batchLimit = activeEngine === 'llm' ? 6 : activeEngine === 'hy_mt' ? 4 : 2;
        let lastPos = -1;
        for (let i = 0; i < view.source.length; i += 1) {
          if (visibleSet.has(view.source[i].index)) {
            lastPos = i;
          }
        }
        if (lastPos === -1) {
          lastPos = 0;
        }

        // Priority 1: currently visible paragraphs in viewport.
        let targetView: ChapterRequest = view;
        let targetCached: ChapterTranslation = cached;
        let isPrefetch = false;
        let pending = view.source
          .filter(part => visibleSet.has(part.index) && !cached.paragraphs[part.index])
          .slice(0, batchLimit);

        // Priority 2: pre-translate a few paragraphs ahead in the current chapter.
        // Intentionally avoid pre-translating *behind* the user's current position:
        // inserting translated blocks above/before the viewport causes multi-column spreads
        // and scroll viewports to reflow the exact content the reader is looking at.
        if (!pending.length && view.source.length > 0) {
          isPrefetch = true;
          const aheadSlice = view.source
            .slice(lastPos + 1, Math.min(view.source.length, lastPos + 1 + PREFETCH_AHEAD))
            .filter(part => !cached.paragraphs[part.index]);
          if (aheadSlice.length > 0) {
            pending = aheadSlice.slice(0, batchLimit);
          }
        }

        // Priority 3: only pre-translate the opening of the next chapter when the
        // reader is actually near the end of the current chapter.
        if (!pending.length && view.source.length > 0 && lastPos >= view.source.length - 4) {
          isPrefetch = true;
          const all = chaptersRef.current;
          const tryAdjacent = async (ch: ChapterData | undefined, limit: number) => {
            if (!ch?.blocks?.length) return false;
            const { source: adjSource, signature: adjSig } = describeChapter(ch);
            if (!adjSource.length) return false;
            const adjCached = await readChapter(ch.index, adjSig, target, activeEngine, packId);
            if (viewChanged()) return false;
            const windowSlice = adjSource.slice(0, limit);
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
            pending = adjPending.slice(0, batchLimit);
            return true;
          };

          await tryAdjacent(all[view.chapterIndex + 1], ADJACENT_NEXT_PARAS);
          if (viewChanged()) continue;
        }

        if (!pending.length || !canTranslateViewport(activeEngine, preferDesktopLive())) break;
        signal.throwIfAborted();
        setRunningPhase(isPrefetch ? 'prefetch' : 'viewport');

        let result: Record<number, string> | null = null;
        let usedEngine: TranslationEngine = activeEngine;

        if (preferDesktopLive()) {
          const start = targetView.source.findIndex(part => part.index === pending[0].index);
          const contextBefore = start > 0
            ? targetView.source.slice(Math.max(0, start - 3), start).map(part => ({
                source: part.text,
                translated: targetCached.paragraphs[part.index],
              }))
            : undefined;
          try {
            const remote = await requestDesktopLiveTranslation({
              bookId,
              bookTitle: bookContextRef.current?.bookTitle,
              bookAuthor: bookContextRef.current?.bookAuthor,
              bookLanguage,
              chapterIndex: targetView.chapterIndex,
              chapterTitle: targetView.chapterTitle,
              signature: targetView.signature,
              targetLanguage: target,
              isPrivate,
              items: pending,
              contextBefore,
              glossary: glossaryRef.current,
              signal,
            });
            signal.throwIfAborted();
            result = remote.paragraphs;
            usedEngine = remote.engine;
            desktopLiveCooldownUntilRef.current = 0;
            setDesktopLiveFallback(false);
          } catch (remoteError) {
            if (signal.aborted) throw remoteError;
            if (remoteError instanceof DesktopLiveTranslationError && !remoteError.fallbackable) {
              throw new TranslationLanguageError(remoteError.code as 'same' | 'unknown');
            }
            if (aiConfiguredRef.current) {
              // Desktop unavailable or failed transiently: seamlessly fall back to mobile AI
              // for this batch and cool down briefly before probing desktop again.
              desktopLiveCooldownUntilRef.current = Date.now() + DESKTOP_LIVE_FALLBACK_COOLDOWN_MS;
              setDesktopLiveFallback(true);
            } else {
              throw remoteError;
            }
          }
        }

        if (!result) {
          if (isLocalTranslationEngine(activeEngine)) {
            await localModelCoordinator.claim({ kind: 'translation', engine: activeEngine });
            signal.throwIfAborted();
          }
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
          if (viewChanged() || !canTranslateViewport(activeEngine, false)) continue;
          result = await translateBatch(session.translator, targetView, targetCached, pending);
          usedEngine = activeEngine;
          signal.throwIfAborted();
        }

        const key = `${activeEngine}:${target}:${packId}:${targetView.chapterIndex}`;
        const latestCached = cacheRef.current[key];
        const baseParagraphs = matchesCachedEngine(latestCached, targetView.signature, activeEngine)
          ? latestCached.paragraphs
          : targetCached.paragraphs;
        const usedModel = resolveTranslationModelLabel(usedEngine, aiSettingsRef.current);
        const next: ChapterTranslation = {
          signature: targetView.signature,
          engine: usedEngine,
          ...(usedModel ? { model: usedModel } : {}),
          ...(storagePackId ? { packId: storagePackId } : {}),
          promptVersion: usedEngine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
          updatedAt: Date.now(),
          paragraphs: { ...baseParagraphs, ...result },
        };
        remember(key, next);
        await writeChapter(
          targetView.chapterIndex,
          target,
          next,
          storagePackId ? { silent: true, packId: storagePackId } : { silent: true },
        ).catch(() => {});
        scheduleViewportCloudSync();
        if (!canTranslateViewport(activeEngine, preferDesktopLive())) break;
        if (!isPrefetch) {
          const hasMoreVisiblePending = view.source.some(
            part => visibleSet.has(part.index) && !next.paragraphs[part.index],
          );
          // Let the reader report the new viewport after inline paragraphs reflow;
          // keep the pause brief while more visible paragraphs still need translation.
          await new Promise(resolve => window.setTimeout(resolve, hasMoreVisiblePending ? 40 : 110));
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        const reason = translationProblem(error);
        const desktopActive = canUseDesktopLiveRef.current && Date.now() >= desktopLiveCooldownUntilRef.current;
        if (reason === 'engine' && (session.suspension !== suspension || !canTranslateViewport(activeEngine, desktopActive))) {
          // Keep cached batches and pick up the missing paragraphs when reading resumes.
          if (canTranslateViewport(activeEngine, desktopActive)) setResumeRevision(revision => revision + 1);
        } else {
          session.failed = true;
          setProblem(reason);
        }
      }
    } finally {
      session.running = false;
      if (!signal.aborted) setRunningPhase('idle');
    }
  });

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    session.latest = request;
    const desktopActive = canUseDesktopLive && Date.now() >= desktopLiveCooldownUntilRef.current;
    if (request?.indices.length && !session.running && !session.failed && !session.controller.signal.aborted &&
      !wholeBookRunning && canTranslateViewport(engine, desktopActive)) {
      if (desktopJobActive) return;
      session.running = true;
      queueTranslation(() => processViewport(session, language, engine, activePackId));
    }
  }, [request, language, engine, activePackId, ready, autoTranslate, canTranslate, canRunEngine, localMtReady, retry, aiConfigSignature, resumeRevision, wholeBookRunning, leavingReader, desktopJobActive, canUseDesktopLive]);

  const unloadLocalMtIfIdle = useCallback((ignoreDesktopJobId?: string) => {
    if (wholeBookTranslationManager.getActiveJobsSnapshot().length > 0) return;
    void loadDesktopComputeJobs()
      .then((store) => {
        const otherRunning = store.jobs.some(
          (job) =>
            job.kind === 'book_translation'
            && job.status === 'running'
            && job.id !== ignoreDesktopJobId,
        );
        if (!otherRunning && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
          void cancelLocalMt({ unload: true });
        }
      })
      .catch(() => {
        if (wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
          void cancelLocalMt({ unload: true });
        }
      });
  }, []);

  const pauseWholeBook = useCallback(() => {
    const targetEngine = wholeBook?.phase === 'running' ? wholeBook.engine : engine;
    const targetLanguage = wholeBook?.phase === 'running' ? wholeBook.language : language;
    const targetPackId = wholeBook?.phase === 'running' ? wholeBook.packId : activePackStorageId;
    wholeBookTranslationManager.pause(bookId, targetEngine, targetLanguage, targetPackId);
    unloadLocalMtIfIdle();
  }, [activePackStorageId, bookId, engine, language, unloadLocalMtIfIdle, wholeBook]);

  const cancelWholeBook = useCallback(() => {
    const targetEngine = wholeBook ? wholeBook.engine : engine;
    const targetLanguage = wholeBook ? wholeBook.language : language;
    const targetPackId = wholeBook ? wholeBook.packId : activePackStorageId;
    wholeBookTranslationManager.cancel(bookId, targetEngine, targetLanguage, targetPackId);
    unloadLocalMtIfIdle();
  }, [activePackStorageId, bookId, engine, language, unloadLocalMtIfIdle, wholeBook]);

  useEffect(() => {
    const handleAvailability = () => {
      const session = sessionRef.current;
      if (!session) return;
      const desktopActive = canUseDesktopLiveRef.current && Date.now() >= desktopLiveCooldownUntilRef.current;
      if (!canTranslateViewport(engine, desktopActive)) {
        session.suspension += 1;
        return;
      }
      setResumeRevision(revision => revision + 1);
    };
    const handleBusReconnected = () => {
      desktopLiveCooldownUntilRef.current = 0;
      setDesktopLiveFallback(false);
      setResumeRevision(revision => revision + 1);
    };
    document.addEventListener('visibilitychange', handleAvailability);
    window.addEventListener('pageshow', handleAvailability);
    window.addEventListener('online', handleAvailability);
    window.addEventListener('offline', handleAvailability);
    window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, handleBusReconnected);
    return () => {
      document.removeEventListener('visibilitychange', handleAvailability);
      window.removeEventListener('pageshow', handleAvailability);
      window.removeEventListener('online', handleAvailability);
      window.removeEventListener('offline', handleAvailability);
      window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, handleBusReconnected);
    };
  }, [engine]);

  const updatePreferences = useCallback((next: BookTranslationPreferences) => {
    setPreferences(next);
    writes.current = writes.current.then(() => saveBookTranslationPreferences(bookId, next)).catch(() => {});
  }, [bookId]);

  const setActivePackId = useCallback((nextPackId: string) => {
    const normalized = nextPackId?.trim() || DEFAULT_TRANSLATION_PACK_ID;
    const nextMap: Record<string, string> = { ...(preferences.activePackByLanguage ?? {}) };
    if (normalized === DEFAULT_TRANSLATION_PACK_ID || !isValidTranslationPackId(normalized)) {
      delete nextMap[language];
    } else {
      nextMap[language] = normalized;
    }
    const nextPrefs: BookTranslationPreferences = { ...preferences };
    if (Object.keys(nextMap).length > 0) {
      nextPrefs.activePackByLanguage = nextMap;
    } else {
      delete nextPrefs.activePackByLanguage;
    }
    updatePreferences(nextPrefs);
  }, [language, preferences, updatePreferences]);

  const translateBook = useCallback(() => {
    const total = chaptersRef.current.length;
    if (!ready || !wholeBookAvailable || !canRunEngine || leavingReader || !total || wholeBookRunning) return;
    // A phone with an online desktop hands the whole-book run to the desktop
    // instead of burning its own battery on it.
    if (delegateWholeBook && !isEphemeralBookId(bookId)) {
      sessionRef.current?.controller.abort();
      sessionRef.current = null;
      if (showSavedTranslations === undefined) updatePreferences({ ...preferences, showSavedTranslations: true });
      enqueueDesktopBookTranslationJob({
        bookId,
        bookTitle: bookContextRef.current?.bookTitle ?? '',
        targetLanguage: language,
        translationEngine: preferredEngine,
        translationModel: resolveTranslationModelLabel(preferredEngine, aiSettingsRef.current),
        translationGlossaryCount: glossaryRef.current.length,
        ...(activePackStorageId ? { translationPackId: activePackStorageId } : {}),
        totalChapters: total,
      }).then((job) => {
        setDesktopJob(job);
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
      ...(activePackStorageId ? { packId: activePackStorageId } : {}),
      aiSettings: aiSettingsRef.current,
      bookContext: { ...bookContextRef.current, glossary: glossaryRef.current },
    });
  }, [
    activePackStorageId, bookId, bookLanguage, canRunEngine, delegateWholeBook, engine, language, leavingReader,
    preferredEngine, preferences, ready, showSavedTranslations, updatePreferences, wholeBookAvailable, wholeBookRunning,
  ]);

  const translateBookWithNewPack = useCallback((options?: { engine?: TranslationEngine; forceNewPack?: boolean }) => {
    const total = chaptersRef.current.length;
    if (!ready || !wholeBookAvailable || leavingReader || !total || wholeBookRunning) return;
    const targetEngine = options?.engine ?? (delegateWholeBook ? preferredEngine : engine);
    if (!delegateWholeBook && targetEngine === 'hy_mt' && localMtStatus?.supported !== true) return;
    const modelName = resolveTranslationModelLabel(targetEngine, aiSettingsRef.current);
    const basePackId = buildTranslationPackId({
      language,
      engine: targetEngine,
      model: modelName,
    });
    let newPackId = basePackId;
    if (options?.forceNewPack) {
      const suffixed = `${basePackId}_${Date.now().toString(36).slice(-4)}`.slice(0, 64);
      if (isValidTranslationPackId(suffixed)) {
        newPackId = suffixed;
      }
    }
    const nextPrefs: BookTranslationPreferences = {
      ...preferences,
      activePackByLanguage: {
        ...(preferences.activePackByLanguage ?? {}),
        [language]: newPackId,
      },
      ...(showSavedTranslations === undefined ? { showSavedTranslations: true } : {}),
    };
    updatePreferences(nextPrefs);

    if (delegateWholeBook && !isEphemeralBookId(bookId)) {
      sessionRef.current?.controller.abort();
      sessionRef.current = null;
      enqueueDesktopBookTranslationJob({
        bookId,
        bookTitle: bookContextRef.current?.bookTitle ?? '',
        targetLanguage: language,
        translationEngine: targetEngine,
        ...(modelName ? { translationModel: modelName } : {}),
        translationGlossaryCount: glossaryRef.current.length,
        translationPackId: newPackId,
        totalChapters: total,
      }).then((job) => {
        setDesktopJob(job);
      }).catch(() => {});
      return;
    }

    sessionRef.current?.controller.abort();
    wholeBookTranslationManager.start({
      bookId,
      totalChapters: total,
      startChapterIndex: Math.min(total - 1, Math.max(0, currentChapterRef.current?.index ?? 0)),
      knownChapters: chaptersRef.current,
      bookLanguage,
      language,
      engine: targetEngine,
      packId: newPackId,
      aiSettings: aiSettingsRef.current,
      bookContext: { ...bookContextRef.current, glossary: glossaryRef.current },
    });
  }, [
    bookId, bookLanguage, delegateWholeBook, engine, language, leavingReader, localMtStatus?.supported,
    preferredEngine, preferences, ready, showSavedTranslations, updatePreferences, wholeBookAvailable,
    wholeBookRunning,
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
    const key = `${engine}:${language}:${activePackId}:${current.index}`;
    const empty = emptyChapterTranslation(describeChapter(current).signature, engine);
    const chapterValue = activePackStorageId ? { ...empty, packId: activePackStorageId } : empty;
    remember(key, chapterValue);
    void writeChapter(
      current.index,
      language,
      chapterValue,
      activePackStorageId ? { packId: activePackStorageId } : undefined,
    ).catch(() => {});
    wholeBookTranslationManager.clearJob(bookId, engine, language, activePackStorageId);
    setRetry(attempt => attempt + 1);
  }, [activePackId, activePackStorageId, bookId, current, engine, language, remember, wholeBookRunning, writeChapter]);

  const getChapterParagraphs = useCallback((chapterIdx: number): Record<number, string> | undefined => {
    if (!visible || chapterIdx < 0 || chapterIdx >= chapters.length) return undefined;
    const ch = chapters[chapterIdx];
    if (!ch?.blocks?.length) return undefined;
    const entry = cache[`${engine}:${language}:${activePackId}:${chapterIdx}`];
    if (!entry) return undefined;
    if ((entry.engine ?? 'local') === 'llm' && (entry.promptVersion ?? 1) < LLM_TRANSLATION_PROMPT_VERSION) {
      return undefined;
    }
    return entry.paragraphs;
  }, [activePackId, cache, chapters, engine, language, visible]);

  const installLocalMtModel = useCallback(
    () => translationModelDownload.install().catch(() => {}),
    [],
  );
  const changeLanguage = useCallback(
    (nextLanguage: TranslationLanguage) => updatePreferences({ ...preferences, language: nextLanguage }),
    [preferences, updatePreferences],
  );
  const setVisible = useCallback(
    (nextVisible: boolean) => {
      if (!nextVisible && sessionRef.current) {
        sessionRef.current.controller.abort();
        sessionRef.current.translator?.dispose();
        sessionRef.current = null;
        setRunningPhase('idle');
        unloadLocalMtIfIdle();
      }
      updatePreferences({ ...preferences, visible: nextVisible });
    },
    [preferences, unloadLocalMtIfIdle, updatePreferences],
  );
  const setShowSavedTranslations = useCallback(
    (nextShow: boolean) => updatePreferences({ ...preferences, showSavedTranslations: nextShow }),
    [preferences, updatePreferences],
  );
  const triggerRetry = useCallback(() => setRetry(attempt => attempt + 1), []);
  const hasChapterTranslation = Boolean(paragraphs && Object.keys(paragraphs).length);

  const stopTranslation = useCallback(() => {
    let stoppedDesktopJobId: string | undefined;
    if (sessionRef.current) {
      sessionRef.current.controller.abort();
      sessionRef.current.translator?.dispose();
      sessionRef.current = null;
    }
    setRunningPhase('idle');
    if (wholeBook?.phase === 'running') {
      wholeBookTranslationManager.pause(bookId, wholeBook.engine, wholeBook.language, wholeBook.packId);
    }
    if (desktopJob) {
      stoppedDesktopJobId = desktopJob.id;
      if (desktopJob.status === 'running') {
        void pauseDesktopComputeJob(desktopJob.id);
      } else if (desktopJob.status === 'pending') {
        void cancelDesktopComputeJob(desktopJob.id);
      }
    }
    if (autoTranslate) {
      const hasAnySaved = hasChapterTranslation
        || Object.values(cacheRef.current).some(
          (entry) => entry && Object.keys(entry.paragraphs).length > 0,
        );
      updatePreferences({
        ...preferences,
        visible: false,
        showSavedTranslations: hasAnySaved ? true : preferences.showSavedTranslations,
      });
    }
    unloadLocalMtIfIdle(stoppedDesktopJobId);
  }, [
    autoTranslate, bookId, desktopJob, hasChapterTranslation, preferences,
    unloadLocalMtIfIdle, updatePreferences, wholeBook,
  ]);

  const pauseLiveTranslationForResourceYield = useEffectEvent(() => {
    if (sessionRef.current) {
      sessionRef.current.controller.abort();
      sessionRef.current.translator?.dispose();
      sessionRef.current = null;
    }
    setRunningPhase('idle');
    if (autoTranslate) {
      const hasAnySaved = hasChapterTranslation
        || Object.values(cacheRef.current).some(
          (entry) => entry && Object.keys(entry.paragraphs).length > 0,
        );
      updatePreferences({
        ...preferences,
        visible: false,
        showSavedTranslations: hasAnySaved ? true : preferences.showSavedTranslations,
      });
    }
    unloadLocalMtIfIdle();
  });

  useEffect(() => {
    if (
      !ready
      || !autoTranslate
      || !isLocalTranslationEngine(engine)
      || !canTranslate
      || !canRunEngine
      || leavingReader
      || wholeBookRunning
      || desktopJobActive
    ) {
      return;
    }
    return localModelCoordinator.registerWorkload({
      id: `live-translation:${bookId}`,
      kind: 'translation',
      engine,
      pause: () => pauseLiveTranslationForResourceYield(),
    });
  }, [
    autoTranslate, bookId, canRunEngine, canTranslate, desktopJobActive,
    engine, leavingReader, ready, wholeBookRunning,
  ]);

  const anyActiveTranslation = running || wholeBookRunning || desktopJobActive;

  return useMemo(() => ({
    ready, language, engine, desktopEngine: preferredEngine, visible, autoTranslate, showSavedTranslations,
    activePackId, setActivePackId,
    usingDesktopLive,
    running, runningPhase, anyActiveTranslation, desktopJob, desktopJobActive, problem,
    wholeBook, wholeBookProblem: wholeBook?.problem ?? null, translateBook, translateBookWithNewPack, pauseWholeBook, cancelWholeBook, stopTranslation, aiConfigured,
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
    activePackId, aiConfigured, anyActiveTranslation, autoTranslate, cancelWholeBook, changeEngine, changeLanguage, desktopJob,
    desktopJobActive, engine, extractGlossary, extractingGlossary, getChapterParagraphs, glossary,
    hasChapterTranslation, installLocalMtModel, language, localMtError, localMtProgress, localMtStatus,
    paragraphs, pauseWholeBook, preferredEngine, problem, ready, retranslateChapter, running,
    runningPhase, setActivePackId, setShowSavedTranslations, setVisible, showSavedTranslations, stopTranslation,
    translateBook, translateBookWithNewPack, triggerRetry, updateGlossary, usingDesktopLive, visible, wholeBook,
  ]);
}
