import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useLocale } from '../lib/i18n';
import { missingChatField } from '../lib/ai/modelSettings';
import { detectSourceLanguage } from '../lib/ai/sourceLanguage';
import {
  chapterSource,
  TranslationConfigError,
  type BookTranslationContext,
  type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import { describeChapterSource } from '../lib/ai/wholeBookTranslationManager';
import {
  analyzeParagraphsForStudy,
  createDefaultBookStudyPreferences,
  formatStudyErrorDetail,
  getMissingStudyFeatures,
  hasAnyStudyFeature,
  isAnyStudyActive,
  isTrackAiRequired,
  mergeChapterStudyParagraphs,
  normalizeBookStudyPreferences,
  resolveExplanationLanguageName,
  resolveRequestedStudyFeatures,
  sameBookStudyPreferences,
  STUDY_ANNOTATION_VERSION,
  type BookStudyPreferences,
  type ChapterStudyAnnotations,
  type ParagraphStudyAnnotation,
  type StudyAnnotationFeatures,
  type StudyDisplayMode,
  type StudyTrack,
  type StudyTrackConfig,
} from '../lib/ai/studyAnnotations';
import {
  getBookStudyPreferences,
  getChapterStudyAnnotations,
  getDefaultStudyPreferences,
  saveBookStudyPreferences,
  saveChapterStudyAnnotations,
  saveDefaultStudyPreferences,
} from '../lib/storage/db';
import {
  ensureEnglishPhonicsLoaded,
  hasEnglishWords,
  isEnglishPhonicsReady,
  subscribeEnglishPhonicsReady,
} from '../lib/text/englishPhonics';
import {
  ensurePinyinEngineLoaded,
  hasChineseChars,
  isPinyinEngineReady,
  subscribePinyinReady,
} from '../lib/text/studyPinyin';
import { hashStudyText } from '../lib/text/studySpans';
import type { AiSettings, ChapterData } from '../types/book';

export type StudyAnalysisProblem = 'ai_unconfigured' | 'private' | 'offline' | 'engine';

const STUDY_BATCH_MAX_PARAGRAPHS = 2;
const STUDY_BATCH_MAX_CHARS = 1200;
const STUDY_PARAGRAPH_CHAR_CAP = 1400;
const STUDY_LOOKAHEAD_PARAGRAPHS = 2;
const STUDY_IDLE_WAKE_DEBOUNCE_MS = 60;
const STUDY_TRANSLATION_WAKE_DEBOUNCE_MS = 220;
const STUDY_MAX_CONCURRENCY = 3;

interface StudyTrackSession {
  track: StudyTrack;
  bookId: string;
  chapterIndex: number;
  signature: string;
  trackKey: string;
  explanationLanguage: string;
  controller: AbortController;
  hydrating: boolean;
  activeWorkers: number;
  activeVisibleWorkers: number;
  activeLookaheadWorkers: number;
  inFlight: Set<number>;
  failed: boolean;
  wakeTimer: number | null;
  latestViewport: readonly number[];
  latestFeatures: Required<StudyAnnotationFeatures>;
  latestSource: readonly { index: number; text: string }[];
  chapterTitle?: string;
  latestTranslatedParagraphs?: Record<number, string>;
  latestPassageLang?: string;
  latestIsChinese: boolean;
  latestIsEnglish: boolean;
}

interface PendingStudyWrite {
  bookId: string;
  chapterIndex: number;
  trackKey: string;
  value: ChapterStudyAnnotations;
}

function emptyChapterStudy(signature: string, explanationLanguage: string): ChapterStudyAnnotations {
  return {
    signature,
    version: STUDY_ANNOTATION_VERSION,
    explanationLanguage,
    paragraphs: {},
  };
}

function matchesStudyCache(
  entry: ChapterStudyAnnotations | undefined,
  signature: string,
  explanationLanguage: string,
): entry is ChapterStudyAnnotations {
  return Boolean(
    entry &&
      entry.signature === signature &&
      entry.version === STUDY_ANNOTATION_VERSION &&
      entry.explanationLanguage === explanationLanguage,
  );
}

function isChineseTag(lang: string | undefined): boolean {
  if (!lang) return false;
  const lower = lang.toLowerCase();
  return lower === 'zh' || lower === 'zh_hant' || lower.startsWith('zh-');
}

function isEnglishTag(lang: string | undefined): boolean {
  if (!lang) return false;
  const lower = lang.toLowerCase();
  return lower === 'en' || lower.startsWith('en-');
}

function featureMaskKey(features: Required<StudyAnnotationFeatures>): string {
  return `${features.words ? 1 : 0}${features.keywords ? 1 : 0}${features.grammar ? 1 : 0}`;
}

function pickStudyBatch<T extends { text: string }>(items: readonly T[]): T[] {
  const batch: T[] = [];
  let chars = 0;
  for (const item of items) {
    const len = Math.min(item.text.length, STUDY_PARAGRAPH_CHAR_CAP);
    if (
      batch.length > 0 &&
      (batch.length >= STUDY_BATCH_MAX_PARAGRAPHS || chars + len > STUDY_BATCH_MAX_CHARS)
    ) {
      break;
    }
    batch.push(item);
    chars += len;
  }
  return batch;
}

function disposeTrackSession(session: StudyTrackSession | null): void {
  if (!session) return;
  if (session.wakeTimer !== null) {
    window.clearTimeout(session.wakeTimer);
    session.wakeTimer = null;
  }
  session.controller.abort();
}

export function useBookStudyAnnotations({
  bookId,
  chapters,
  current,
  bookLanguage,
  isPrivate,
  canStudy,
  leavingReader,
  viewportIndices,
  translationLanguage,
  translatedParagraphs,
  translationVisible,
  aiSettings,
  bookContext,
}: {
  bookId: string;
  chapters: ChapterData[];
  current: ChapterData | undefined;
  bookLanguage: string | string[] | undefined;
  isPrivate: boolean;
  canStudy: boolean;
  leavingReader: boolean;
  viewportIndices: readonly number[] | undefined;
  translationLanguage: TranslationLanguage;
  translatedParagraphs: Record<number, string> | undefined;
  translationVisible: boolean;
  aiSettings?: AiSettings;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor'>;
}) {
  const locale = useLocale();
  const explanationLanguage = useMemo(() => resolveExplanationLanguageName(locale), [locale]);
  const [preferences, setPreferences] = useState<BookStudyPreferences>(createDefaultBookStudyPreferences);
  const [ready, setReady] = useState(false);
  const [pinyinReady, setPinyinReady] = useState(isPinyinEngineReady);
  const [phonicsReady, setPhonicsReady] = useState(isEnglishPhonicsReady);
  const [detectedSourceLang, setDetectedSourceLang] = useState<string | undefined>(undefined);
  const [settledLangBookId, setSettledLangBookId] = useState<string | null>(null);
  const [cache, setCache] = useState<Record<string, ChapterStudyAnnotations>>({});
  const cacheRef = useRef<Record<string, ChapterStudyAnnotations>>({});
  const cacheReads = useRef(new Map<string, Promise<ChapterStudyAnnotations>>());
  const writes = useRef(Promise.resolve());
  const pendingWritesRef = useRef(new Map<string, PendingStudyWrite>());
  const writeFlushActiveRef = useRef(false);

  const [sourceAnalyzing, setSourceAnalyzing] = useState(false);
  const [translationAnalyzing, setTranslationAnalyzing] = useState(false);
  const [sourceProblem, setSourceProblem] = useState<StudyAnalysisProblem | null>(null);
  const [translationProblem, setTranslationProblem] = useState<StudyAnalysisProblem | null>(null);
  const [sourceProblemDetail, setSourceProblemDetail] = useState<string | undefined>(undefined);
  const [translationProblemDetail, setTranslationProblemDetail] = useState<string | undefined>(undefined);
  const [sourceRetryTick, setSourceRetryTick] = useState(0);
  const [translationRetryTick, setTranslationRetryTick] = useState(0);
  const [pausedByUser, setPausedByUser] = useState(false);
  const studySemaphoreRef = useRef<{ active: number; waiters: Array<() => void> }>({
    active: 0,
    waiters: [],
  });

  const aiSettingsRef = useRef(aiSettings);
  aiSettingsRef.current = aiSettings;
  const bookContextRef = useRef(bookContext);
  bookContextRef.current = bookContext;
  const sourceSessionRef = useRef<StudyTrackSession | null>(null);
  const translationSessionRef = useRef<StudyTrackSession | null>(null);

  const aiConfigured = Boolean(aiSettings) && missingChatField(aiSettings!) === null;
  const anyActive = isAnyStudyActive(preferences);
  const sourceLangSettled = settledLangBookId === bookId;
  const analyzing = sourceAnalyzing || translationAnalyzing;
  const problem = sourceProblem ?? translationProblem;
  const problemDetail = sourceProblem ? sourceProblemDetail : translationProblem ? translationProblemDetail : undefined;

  // Load saved per-book preferences (falling back to global defaults) and
  // refresh study preferences + cached annotations when cloud sync updates them.
  useEffect(() => {
    let alive = true;
    setReady(false);
    setSourceProblem(null);
    setTranslationProblem(null);
    setPausedByUser(false);
    const loadPreferences = () =>
      Promise.all([
        getBookStudyPreferences(bookId),
        getDefaultStudyPreferences(),
      ])
        .then(([saved, defaults]) => {
          if (!alive) return;
          const resolved = normalizeBookStudyPreferences(saved ?? defaults);
          setPreferences((prev) => (sameBookStudyPreferences(prev, resolved) ? prev : resolved));
        })
        .catch(() => {});
    void loadPreferences().finally(() => {
      if (alive) setReady(true);
    });
    const onLibrarySynced = () => {
      void writes.current
        .catch(() => {})
        .then(async () => {
          if (!alive) return;
          await loadPreferences();
          if (!alive) return;
          cacheReads.current.clear();
          const refreshedEntries = await Promise.all(
            Object.entries(cacheRef.current).map(async ([key, existing]) => {
              const split = key.lastIndexOf(':');
              if (split <= 0) return null;
              const trackKey = key.slice(0, split);
              const chapterIndex = Number(key.slice(split + 1));
              if (!Number.isInteger(chapterIndex)) return null;
              const saved = await getChapterStudyAnnotations(bookId, chapterIndex, trackKey).catch(() => undefined);
              if (
                !saved ||
                saved.signature !== existing.signature ||
                saved.version !== existing.version ||
                saved.explanationLanguage !== existing.explanationLanguage
              ) {
                return null;
              }
              const mergedParagraphs = mergeChapterStudyParagraphs(existing.paragraphs, saved.paragraphs);
              if (JSON.stringify(mergedParagraphs) === JSON.stringify(existing.paragraphs)) {
                return null;
              }
              return [
                key,
                {
                  ...saved,
                  updatedAt: Math.max(existing.updatedAt ?? 0, saved.updatedAt ?? 0) || Date.now(),
                  paragraphs: mergedParagraphs,
                },
              ] as const;
            }),
          );
          if (!alive) return;
          const updates: Array<[string, ChapterStudyAnnotations]> = [];
          for (const item of refreshedEntries) {
            if (item) updates.push([item[0], item[1]]);
          }
          if (updates.length) {
            const nextCache = { ...cacheRef.current };
            for (const [k, v] of updates) nextCache[k] = v;
            cacheRef.current = nextCache;
            setCache(nextCache);
          }
        });
    };
    window.addEventListener('plip:library-synced', onLibrarySynced);
    return () => {
      alive = false;
      window.removeEventListener('plip:library-synced', onLibrarySynced);
    };
  }, [bookId]);

  // Subscribe and lazy-load offline Chinese pinyin / English phonics engines only when needed.
  useEffect(() => subscribePinyinReady(() => setPinyinReady(true)), []);
  useEffect(() => {
    if (isEnglishPhonicsReady()) setPhonicsReady(true);
    return subscribeEnglishPhonicsReady(() => setPhonicsReady(true));
  }, []);
  const pinyinWanted =
    (preferences.source.enabled && preferences.source.pinyin) ||
    (preferences.translation.enabled && preferences.translation.pinyin);
  useEffect(() => {
    if (pinyinWanted && !pinyinReady) {
      void ensurePinyinEngineLoaded();
    }
  }, [pinyinWanted, pinyinReady]);

  // Detect the book's source language once per book/chapter sample and mark settled per bookId
  // so source-track analysis never starts with an undefined language only to abort milliseconds later.
  const sourceSample = useMemo(() => {
    const parts = [
      ...(current ? chapterSource(current).slice(0, 8) : []),
      ...chapters.slice(0, 3).flatMap((ch) => chapterSource(ch).slice(0, 4)),
    ];
    return parts.slice(0, 12).map((p) => p.text.slice(0, 240)).join('\n');
  }, [chapters, current]);

  useEffect(() => {
    let alive = true;
    if (!sourceSample && !bookLanguage) {
      setDetectedSourceLang(undefined);
      setSettledLangBookId(bookId);
      return;
    }
    void detectSourceLanguage(bookLanguage, sourceSample)
      .then((lang) => {
        if (!alive) return;
        setDetectedSourceLang(lang);
        setSettledLangBookId(bookId);
      })
      .catch(() => {
        if (!alive) return;
        setSettledLangBookId(bookId);
      });
    return () => {
      alive = false;
    };
  }, [bookId, bookLanguage, sourceSample]);

  const sourceIsChinese = useMemo(
    () => isChineseTag(detectedSourceLang) || hasChineseChars(sourceSample.slice(0, 300)),
    [detectedSourceLang, sourceSample],
  );
  const translationIsChinese = isChineseTag(translationLanguage);
  const sourceIsEnglish = useMemo(
    () =>
      isEnglishTag(detectedSourceLang) ||
      (!detectedSourceLang && !sourceIsChinese && hasEnglishWords(sourceSample.slice(0, 300))),
    [detectedSourceLang, sourceIsChinese, sourceSample],
  );
  const translationIsEnglish = isEnglishTag(translationLanguage);

  useEffect(() => {
    if (pinyinWanted && (sourceIsEnglish || translationIsEnglish) && !phonicsReady) {
      void ensureEnglishPhonicsLoaded();
    }
  }, [pinyinWanted, sourceIsEnglish, translationIsEnglish, phonicsReady]);

  const chapterDesc = useMemo(
    () => (canStudy && current && anyActive ? describeChapterSource(current) : undefined),
    [anyActive, canStudy, current],
  );

  const sourceTrackKey = `source:${locale}`;
  const translationTrackKey = `tr:${translationLanguage}:${locale}`;

  const sourceCacheKey = current ? `${sourceTrackKey}:${current.index}` : '';
  const translationCacheKey = current ? `${translationTrackKey}:${current.index}` : '';

  const remember = useCallback((key: string, value: ChapterStudyAnnotations) => {
    cacheRef.current[key] = value;
    setCache((prev) => ({ ...prev, [key]: cacheRef.current[key] ?? value }));
  }, []);

  const flushPendingStudyWrites = useCallback(() => {
    if (writeFlushActiveRef.current || pendingWritesRef.current.size === 0) return;
    writeFlushActiveRef.current = true;
    writes.current = writes.current
      .catch(() => {})
      .then(async () => {
        while (pendingWritesRef.current.size > 0) {
          const batch = Array.from(pendingWritesRef.current.values());
          pendingWritesRef.current.clear();
          for (const entry of batch) {
            await saveChapterStudyAnnotations(
              entry.bookId,
              entry.chapterIndex,
              entry.trackKey,
              entry.value,
            ).catch(() => {});
          }
        }
      })
      .finally(() => {
        writeFlushActiveRef.current = false;
        if (pendingWritesRef.current.size > 0) {
          flushPendingStudyWrites();
        }
      });
  }, []);

  const scheduleChapterStudyWrite = useCallback(
    (targetBookId: string, chapterIndex: number, trackKey: string, value: ChapterStudyAnnotations) => {
      const stamped: ChapterStudyAnnotations = {
        ...value,
        updatedAt: value.updatedAt ?? Date.now(),
      };
      pendingWritesRef.current.set(`${targetBookId}:${trackKey}:${chapterIndex}`, {
        bookId: targetBookId,
        chapterIndex,
        trackKey,
        value: stamped,
      });
      flushPendingStudyWrites();
    },
    [flushPendingStudyWrites],
  );

  const readChapterStudy = useCallback(
    (chapterIndex: number, trackKey: string, signature: string) => {
      const key = `${trackKey}:${chapterIndex}`;
      const existing = cacheRef.current[key];
      if (matchesStudyCache(existing, signature, explanationLanguage)) {
        return Promise.resolve(existing);
      }
      const lookupKey = `${key}:${signature}:${explanationLanguage}`;
      const pending = cacheReads.current.get(lookupKey);
      if (pending) return pending;
      const promise = getChapterStudyAnnotations(bookId, chapterIndex, trackKey)
        .then((saved) => {
          const latest = cacheRef.current[key];
          if (matchesStudyCache(latest, signature, explanationLanguage)) return latest;
          const value = matchesStudyCache(saved, signature, explanationLanguage)
            ? saved
            : emptyChapterStudy(signature, explanationLanguage);
          remember(key, value);
          return value;
        })
        .finally(() => cacheReads.current.delete(lookupKey));
      cacheReads.current.set(lookupKey, promise);
      return promise;
    },
    [bookId, explanationLanguage, remember],
  );

  // Hydrate cached study annotations for the active chapter whenever a track is enabled.
  useEffect(() => {
    if (!current || !chapterDesc) return;
    if (preferences.source.enabled) {
      void readChapterStudy(current.index, sourceTrackKey, chapterDesc.signature).catch(() => {});
    }
    if (preferences.translation.enabled) {
      void readChapterStudy(current.index, translationTrackKey, chapterDesc.signature).catch(() => {});
    }
  }, [
    chapterDesc,
    current,
    preferences.source.enabled,
    preferences.translation.enabled,
    readChapterStudy,
    sourceTrackKey,
    translationTrackKey,
  ]);

  const sourceNeedsAi = isTrackAiRequired(preferences.source, sourceIsChinese, sourceIsEnglish);
  const translationNeedsAi =
    translationVisible &&
    isTrackAiRequired(preferences.translation, translationIsChinese, translationIsEnglish);
  const needsAi = ready && canStudy && !leavingReader && (sourceNeedsAi || translationNeedsAi);

  const sourceFeatures = useMemo(
    () => resolveRequestedStudyFeatures(preferences.source, sourceIsChinese, sourceIsEnglish),
    [preferences.source, sourceIsChinese, sourceIsEnglish],
  );
  const translationFeatures = useMemo(
    () => resolveRequestedStudyFeatures(preferences.translation, translationIsChinese, translationIsEnglish),
    [preferences.translation, translationIsChinese, translationIsEnglish],
  );
  const sourceFeaturesKey = featureMaskKey(sourceFeatures);
  const translationFeaturesKey = featureMaskKey(translationFeatures);

  const viewportKey = viewportIndices ? viewportIndices.join(',') : '';
  const translatedSignatureKey = useMemo(() => {
    if (!translationNeedsAi || !translatedParagraphs || !viewportIndices?.length) return '';
    return viewportIndices
      .map((idx) => `${idx}:${translatedParagraphs[idx] ? hashStudyText(translatedParagraphs[idx]) : ''}`)
      .join('|');
  }, [translatedParagraphs, translationNeedsAi, viewportIndices]);

  const aiConfigSignature = `${aiSettings?.chatProvider ?? ''}|${aiSettings?.baseUrl ?? ''}|${aiSettings?.model ?? ''}|${aiSettings?.chatGptModel ?? ''}|${aiSettings?.claudeModel ?? ''}|${aiSettings?.geminiModel ?? ''}|${aiSettings?.miniMaxModel ?? ''}|${aiSettings?.kimiModel ?? ''}|${aiSettings?.qwenModel ?? ''}|${aiSettings?.mistralModel ?? ''}`;

  const setTrackAnalyzing = useCallback((track: StudyTrack, active: boolean) => {
    if (track === 'source') setSourceAnalyzing(active);
    else setTranslationAnalyzing(active);
  }, []);

  const setTrackProblem = useCallback((track: StudyTrack, nextProblem: StudyAnalysisProblem | null, detail?: string) => {
    if (track === 'source') {
      setSourceProblem(nextProblem);
      setSourceProblemDetail(nextProblem ? detail : undefined);
    } else {
      setTranslationProblem(nextProblem);
      setTranslationProblemDetail(nextProblem ? detail : undefined);
    }
  }, []);

  const runWithStudyConcurrencyLimit = useCallback(
    async <T,>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      const sem = studySemaphoreRef.current;
      while (sem.active >= STUDY_MAX_CONCURRENCY) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          const wake = () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => {
            const idx = sem.waiters.indexOf(wake);
            if (idx >= 0) sem.waiters.splice(idx, 1);
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          };
          sem.waiters.push(wake);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        signal.throwIfAborted();
      }
      sem.active += 1;
      try {
        signal.throwIfAborted();
        return await task();
      } finally {
        sem.active = Math.max(0, sem.active - 1);
        const nextWaiter = sem.waiters.shift();
        if (nextWaiter) nextWaiter();
      }
    },
    [],
  );

  const commitSessionAnnotations = useCallback(
    (
      session: StudyTrackSession,
      fallbackParagraphs: Record<number, ParagraphStudyAnnotation>,
      incoming: Record<number, ParagraphStudyAnnotation>,
    ) => {
      if (Object.keys(incoming).length === 0) return;
      const key = `${session.trackKey}:${session.chapterIndex}`;
      const currentEntry = cacheRef.current[key];
      const baseParagraphs = matchesStudyCache(currentEntry, session.signature, session.explanationLanguage)
        ? currentEntry.paragraphs
        : fallbackParagraphs;
      const next: ChapterStudyAnnotations = {
        signature: session.signature,
        version: STUDY_ANNOTATION_VERSION,
        explanationLanguage: session.explanationLanguage,
        updatedAt: Date.now(),
        paragraphs: mergeChapterStudyParagraphs(baseParagraphs, incoming),
      };
      remember(key, next);
      // Non-blocking coalesced DB write so concurrent batches never wait on IDB.
      scheduleChapterStudyWrite(session.bookId, session.chapterIndex, session.trackKey, next);
    },
    [remember, scheduleChapterStudyWrite],
  );

  const pumpTrackSession = useEffectEvent(async (session: StudyTrackSession) => {
    const { signal } = session.controller;
    if (signal.aborted || session.failed) return;
    if (!session.latestViewport.length) {
      setTrackAnalyzing(session.track, session.activeVisibleWorkers > 0);
      return;
    }

    if (isPrivate) {
      session.failed = true;
      setTrackProblem(session.track, 'private');
      setTrackAnalyzing(session.track, false);
      return;
    }
    if (!aiConfigured) {
      session.failed = true;
      setTrackProblem(session.track, 'ai_unconfigured');
      setTrackAnalyzing(session.track, false);
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      session.failed = true;
      setTrackProblem(session.track, 'offline');
      setTrackAnalyzing(session.track, false);
      return;
    }

    const key = `${session.trackKey}:${session.chapterIndex}`;
    let cached = cacheRef.current[key];
    if (!matchesStudyCache(cached, session.signature, session.explanationLanguage)) {
      if (session.hydrating) return;
      session.hydrating = true;
      try {
        cached = await readChapterStudy(session.chapterIndex, session.trackKey, session.signature);
      } finally {
        session.hydrating = false;
      }
      if (signal.aborted || session.failed) return;
    }

    const dispatchWork = () => {
      if (signal.aborted || session.failed) return;

      // Re-read mutable session snapshots so any viewport scroll, feature toggle,
      // or progressive translation update is picked up immediately.
      const viewport = session.latestViewport;
      const requestedFeatures = session.latestFeatures;
      const sourceParts = session.latestSource;
      const translatedMap = session.latestTranslatedParagraphs;
      if (!viewport.length || !hasAnyStudyFeature(requestedFeatures)) {
        setTrackAnalyzing(session.track, session.activeVisibleWorkers > 0);
        return;
      }

      const visibleSet = new Set(viewport);
      let lastVisiblePos = -1;
      for (let i = 0; i < sourceParts.length; i += 1) {
        if (visibleSet.has(sourceParts[i].index)) lastVisiblePos = i;
      }
      const lookaheadSet = new Set<number>();
      if (lastVisiblePos >= 0) {
        for (const part of sourceParts.slice(lastVisiblePos + 1, lastVisiblePos + 1 + STUDY_LOOKAHEAD_PARAGRAPHS)) {
          if (!visibleSet.has(part.index)) lookaheadSet.add(part.index);
        }
      }

      type PendingCandidate = {
        index: number;
        text: string;
        missing: Required<StudyAnnotationFeatures>;
        maskKey: string;
      };

      const collectPending = (targetSet: Set<number>): PendingCandidate[] => {
        if (targetSet.size === 0) return [];
        const latestCached = cacheRef.current[key];
        const cachedParagraphs = matchesStudyCache(latestCached, session.signature, session.explanationLanguage)
          ? latestCached.paragraphs
          : cached?.paragraphs ?? {};
        const out: PendingCandidate[] = [];
        for (const part of sourceParts) {
          if (!targetSet.has(part.index) || session.inFlight.has(part.index)) continue;
          const text =
            session.track === 'source'
              ? part.text
              : translatedMap?.[part.index] ?? '';
          if (text.trim().length < 4) continue;
          const textHash = hashStudyText(text);
          const missing = getMissingStudyFeatures(cachedParagraphs[part.index], textHash, requestedFeatures);
          if (!hasAnyStudyFeature(missing)) continue;
          out.push({
            index: part.index,
            text,
            missing,
            maskKey: featureMaskKey(missing),
          });
        }
        return out;
      };

      const launchBatch = (
        batch: PendingCandidate[],
        batchFeatures: Required<StudyAnnotationFeatures>,
        isVisible: boolean,
      ) => {
        for (const item of batch) session.inFlight.add(item.index);
        session.activeWorkers += 1;
        if (isVisible) {
          session.activeVisibleWorkers += 1;
          setTrackAnalyzing(session.track, true);
          setTrackProblem(session.track, null);
        } else {
          session.activeLookaheadWorkers += 1;
        }

        const committedInStream = new Set<number>();
        const fallbackParagraphs = cached?.paragraphs ?? {};

        void runWithStudyConcurrencyLimit(signal, () =>
          analyzeParagraphsForStudy({
            paragraphs: batch,
            explanationLanguage: session.explanationLanguage,
            passageLanguageHint: session.latestPassageLang,
            aiSettings: aiSettingsRef.current,
            bookContext: {
              ...bookContextRef.current,
              chapterTitle: session.chapterTitle,
            },
            features: batchFeatures,
            isChineseText: session.latestIsChinese,
            isEnglishText: session.latestIsEnglish,
            signal,
            onParagraph: (index, annotation) => {
              if (signal.aborted) return;
              committedInStream.add(index);
              commitSessionAnnotations(session, fallbackParagraphs, { [index]: annotation });
            },
          }),
        )
          .then((analyzed) => {
            if (signal.aborted) return;
            const remainingToCommit: Record<number, ParagraphStudyAnnotation> = {};
            for (const [k, ann] of Object.entries(analyzed)) {
              const idx = Number(k);
              if (!committedInStream.has(idx)) {
                remainingToCommit[idx] = ann;
              }
            }
            if (Object.keys(remainingToCommit).length > 0) {
              commitSessionAnnotations(session, fallbackParagraphs, remainingToCommit);
            }
          })
          .catch((error) => {
            if (signal.aborted) return;
            session.failed = true;
            console.warn(`[plip-study] ${session.track} analysis failed:`, error);
            if (error instanceof TranslationConfigError) {
              setTrackProblem(session.track, 'ai_unconfigured');
            } else {
              setTrackProblem(session.track, 'engine', formatStudyErrorDetail(error));
            }
          })
          .finally(() => {
            for (const item of batch) session.inFlight.delete(item.index);
            session.activeWorkers = Math.max(0, session.activeWorkers - 1);
            if (isVisible) {
              session.activeVisibleWorkers = Math.max(0, session.activeVisibleWorkers - 1);
            } else {
              session.activeLookaheadWorkers = Math.max(0, session.activeLookaheadWorkers - 1);
            }
            if (!signal.aborted) {
              if (!session.failed) {
                void pumpTrackSession(session);
              }
              setTrackAnalyzing(session.track, session.activeVisibleWorkers > 0);
            }
          });
      };

      while (session.activeWorkers < STUDY_MAX_CONCURRENCY) {
        // Prioritize currently visible paragraphs first, launching up to STUDY_MAX_CONCURRENCY batches in parallel.
        const visiblePending = collectPending(visibleSet);
        if (visiblePending.length > 0) {
          const targetMask = visiblePending[0].maskKey;
          const batchFeatures = visiblePending[0].missing;
          const sameMask = visiblePending.filter((item) => item.maskKey === targetMask);
          const batch = pickStudyBatch(sameMask);
          if (batch.length === 0) break;
          launchBatch(batch, batchFeatures, true);
          continue;
        }

        // Pre-warm at most 1 lookahead batch quietly in the background without keeping the loading indicator active.
        if (session.activeLookaheadWorkers === 0) {
          const lookaheadPending = collectPending(lookaheadSet);
          if (lookaheadPending.length > 0) {
            const targetMask = lookaheadPending[0].maskKey;
            const batchFeatures = lookaheadPending[0].missing;
            const sameMask = lookaheadPending.filter((item) => item.maskKey === targetMask);
            const batch = pickStudyBatch(sameMask);
            if (batch.length > 0) {
              launchBatch(batch, batchFeatures, false);
            }
          }
        }
        break;
      }

      setTrackAnalyzing(session.track, session.activeVisibleWorkers > 0);
    };

    dispatchWork();
  });

  const wakeTrackSession = useCallback(
    (session: StudyTrackSession | null) => {
      if (!session || session.controller.signal.aborted || session.failed) return;
      if (session.activeWorkers >= STUDY_MAX_CONCURRENCY || session.hydrating) return;
      if (!session.latestViewport.length) return;
      if (session.wakeTimer !== null) {
        window.clearTimeout(session.wakeTimer);
      }
      const debounceMs =
        session.track === 'translation'
          ? STUDY_TRANSLATION_WAKE_DEBOUNCE_MS
          : STUDY_IDLE_WAKE_DEBOUNCE_MS;
      session.wakeTimer = window.setTimeout(() => {
        session.wakeTimer = null;
        if (session.controller.signal.aborted || session.failed) return;
        void pumpTrackSession(session);
      }, debounceMs);
    },
    [],
  );

  // Source track session lifecycle: completely decoupled from viewport shifts and translation updates.
  const sourceSessionActive =
    ready && canStudy && !leavingReader && !pausedByUser && sourceNeedsAi && sourceLangSettled && Boolean(current && chapterDesc);

  useEffect(() => {
    disposeTrackSession(sourceSessionRef.current);
    sourceSessionRef.current = null;
    setSourceAnalyzing(false);

    if (!sourceSessionActive || !current || !chapterDesc) {
      if (!sourceNeedsAi) setSourceProblem(null);
      return;
    }

    const session: StudyTrackSession = {
      track: 'source',
      bookId,
      chapterIndex: current.index,
      signature: chapterDesc.signature,
      trackKey: sourceTrackKey,
      explanationLanguage,
      controller: new AbortController(),
      hydrating: false,
      activeWorkers: 0,
      activeVisibleWorkers: 0,
      activeLookaheadWorkers: 0,
      inFlight: new Set<number>(),
      failed: false,
      wakeTimer: null,
      latestViewport: viewportIndices ?? [],
      latestFeatures: sourceFeatures,
      latestSource: chapterDesc.source,
      chapterTitle: current.title,
      latestPassageLang: detectedSourceLang,
      latestIsChinese: sourceIsChinese,
      latestIsEnglish: sourceIsEnglish,
    };
    sourceSessionRef.current = session;

    return () => {
      disposeTrackSession(session);
      if (sourceSessionRef.current === session) {
        sourceSessionRef.current = null;
      }
    };
    // Intentionally excludes viewportKey, sourceFeaturesKey, detectedSourceLang, and all translation deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    aiConfigSignature,
    aiConfigured,
    bookId,
    chapterDesc?.signature,
    current?.index,
    explanationLanguage,
    isPrivate,
    sourceNeedsAi,
    sourceRetryTick,
    sourceSessionActive,
    sourceTrackKey,
  ]);

  // Feed latest source viewport / feature toggles / detected language into the persistent source session.
  useEffect(() => {
    const session = sourceSessionRef.current;
    if (!session || !chapterDesc) return;
    session.latestViewport = viewportIndices ?? [];
    session.latestFeatures = sourceFeatures;
    session.latestSource = chapterDesc.source;
    session.chapterTitle = current?.title;
    session.latestPassageLang = detectedSourceLang;
    session.latestIsChinese = sourceIsChinese;
    session.latestIsEnglish = sourceIsEnglish;
    wakeTrackSession(session);
  }, [
    aiConfigSignature,
    aiConfigured,
    bookId,
    chapterDesc,
    current?.index,
    current?.title,
    detectedSourceLang,
    explanationLanguage,
    isPrivate,
    sourceFeatures,
    sourceFeaturesKey,
    sourceIsChinese,
    sourceIsEnglish,
    sourceRetryTick,
    sourceSessionActive,
    sourceTrackKey,
    viewportIndices,
    viewportKey,
    wakeTrackSession,
  ]);

  // Translation track session lifecycle: runs concurrently with source track and never aborts on
  // viewport shifts or progressive translation updates.
  const translationSessionActive =
    ready && canStudy && !leavingReader && !pausedByUser && translationNeedsAi && Boolean(current && chapterDesc);

  useEffect(() => {
    disposeTrackSession(translationSessionRef.current);
    translationSessionRef.current = null;
    setTranslationAnalyzing(false);

    if (!translationSessionActive || !current || !chapterDesc) {
      if (!translationNeedsAi) setTranslationProblem(null);
      return;
    }

    const session: StudyTrackSession = {
      track: 'translation',
      bookId,
      chapterIndex: current.index,
      signature: chapterDesc.signature,
      trackKey: translationTrackKey,
      explanationLanguage,
      controller: new AbortController(),
      hydrating: false,
      activeWorkers: 0,
      activeVisibleWorkers: 0,
      activeLookaheadWorkers: 0,
      inFlight: new Set<number>(),
      failed: false,
      wakeTimer: null,
      latestViewport: viewportIndices ?? [],
      latestFeatures: translationFeatures,
      latestSource: chapterDesc.source,
      chapterTitle: current.title,
      latestTranslatedParagraphs: translatedParagraphs,
      latestPassageLang: translationLanguage,
      latestIsChinese: translationIsChinese,
      latestIsEnglish: translationIsEnglish,
    };
    translationSessionRef.current = session;

    return () => {
      disposeTrackSession(session);
      if (translationSessionRef.current === session) {
        translationSessionRef.current = null;
      }
    };
    // Intentionally excludes viewportKey, translatedSignatureKey, translatedParagraphs, and translationFeaturesKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    aiConfigSignature,
    aiConfigured,
    bookId,
    chapterDesc?.signature,
    current?.index,
    explanationLanguage,
    isPrivate,
    translationNeedsAi,
    translationRetryTick,
    translationSessionActive,
    translationTrackKey,
  ]);

  // Feed latest translation viewport / feature toggles / progressive translations into the persistent translation session.
  useEffect(() => {
    const session = translationSessionRef.current;
    if (!session || !chapterDesc) return;
    session.latestViewport = viewportIndices ?? [];
    session.latestFeatures = translationFeatures;
    session.latestSource = chapterDesc.source;
    session.chapterTitle = current?.title;
    session.latestTranslatedParagraphs = translatedParagraphs;
    session.latestPassageLang = translationLanguage;
    session.latestIsChinese = translationIsChinese;
    session.latestIsEnglish = translationIsEnglish;
    wakeTrackSession(session);
  }, [
    aiConfigSignature,
    aiConfigured,
    bookId,
    chapterDesc,
    current?.index,
    current?.title,
    explanationLanguage,
    isPrivate,
    translatedParagraphs,
    translatedSignatureKey,
    translationFeatures,
    translationFeaturesKey,
    translationIsChinese,
    translationIsEnglish,
    translationLanguage,
    translationRetryTick,
    translationSessionActive,
    translationTrackKey,
    viewportIndices,
    viewportKey,
    wakeTrackSession,
  ]);

  // Automatically recover when network connectivity comes back after an offline error.
  useEffect(() => {
    const onOnline = () => {
      if (sourceProblem === 'offline') {
        setSourceProblem(null);
        if (sourceSessionRef.current) {
          sourceSessionRef.current.failed = false;
          wakeTrackSession(sourceSessionRef.current);
        }
      }
      if (translationProblem === 'offline') {
        setTranslationProblem(null);
        if (translationSessionRef.current) {
          translationSessionRef.current.failed = false;
          wakeTrackSession(translationSessionRef.current);
        }
      }
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [sourceProblem, translationProblem, wakeTrackSession]);

  const updatePreferences = useCallback(
    (updater: (prev: BookStudyPreferences) => BookStudyPreferences) => {
      setPreferences((prev) => {
        const next = updater(prev);
        if (sameBookStudyPreferences(prev, next)) return prev;
        setPausedByUser(false);
        setSourceProblem(null);
        setTranslationProblem(null);
        if (sourceSessionRef.current) sourceSessionRef.current.failed = false;
        if (translationSessionRef.current) translationSessionRef.current.failed = false;
        writes.current = writes.current
          .then(async () => {
            await saveBookStudyPreferences(bookId, next);
            await saveDefaultStudyPreferences(next);
          })
          .catch(() => {});
        return next;
      });
    },
    [bookId],
  );

  const setDisplayMode = useCallback(
    (displayMode: StudyDisplayMode) => {
      updatePreferences((prev) => ({ ...prev, displayMode }));
    },
    [updatePreferences],
  );

  const updateTrack = useCallback(
    (track: StudyTrack, patch: Partial<StudyTrackConfig>) => {
      updatePreferences((prev) => ({
        ...prev,
        [track]: { ...prev[track], ...patch },
      }));
    },
    [updatePreferences],
  );

  const stopAnalysis = useCallback(() => {
    disposeTrackSession(sourceSessionRef.current);
    sourceSessionRef.current = null;
    disposeTrackSession(translationSessionRef.current);
    translationSessionRef.current = null;
    setSourceAnalyzing(false);
    setTranslationAnalyzing(false);
    setPausedByUser(true);
  }, []);

  const retry = useCallback(() => {
    setPausedByUser(false);
    setSourceProblem(null);
    setTranslationProblem(null);
    setSourceRetryTick((n) => n + 1);
    setTranslationRetryTick((n) => n + 1);
  }, []);

  const reanalyzeChapter = useCallback(
    (track?: StudyTrack) => {
      if (!current || !chapterDesc) return;
      const targets: StudyTrack[] = track ? [track] : ['source', 'translation'];
      let triggerSource = false;
      let triggerTranslation = false;
      for (const t of targets) {
        if (t === 'source' && !preferences.source.enabled) continue;
        if (t === 'translation' && !preferences.translation.enabled) continue;
        const trackKey = t === 'source' ? sourceTrackKey : translationTrackKey;
        const key = `${trackKey}:${current.index}`;
        const empty: ChapterStudyAnnotations = {
          ...emptyChapterStudy(chapterDesc.signature, explanationLanguage),
          updatedAt: Date.now(),
        };
        remember(key, empty);
        scheduleChapterStudyWrite(bookId, current.index, trackKey, empty);
        if (t === 'source') triggerSource = true;
        else triggerTranslation = true;
      }
      setPausedByUser(false);
      if (triggerSource) {
        setSourceProblem(null);
        setSourceRetryTick((n) => n + 1);
      }
      if (triggerTranslation) {
        setTranslationProblem(null);
        setTranslationRetryTick((n) => n + 1);
      }
    },
    [
      bookId,
      chapterDesc,
      current,
      explanationLanguage,
      preferences.source.enabled,
      preferences.translation.enabled,
      remember,
      scheduleChapterStudyWrite,
      sourceTrackKey,
      translationTrackKey,
    ],
  );

  const cachedSource = sourceCacheKey ? cache[sourceCacheKey] : undefined;
  const cachedTranslation = translationCacheKey ? cache[translationCacheKey] : undefined;

  const sourceAnnotations =
    chapterDesc && matchesStudyCache(cachedSource, chapterDesc.signature, explanationLanguage)
      ? cachedSource.paragraphs
      : undefined;
  const translationAnnotations =
    chapterDesc && matchesStudyCache(cachedTranslation, chapterDesc.signature, explanationLanguage)
      ? cachedTranslation.paragraphs
      : undefined;

  return {
    ready,
    preferences,
    anyActive,
    pinyinReady,
    phonicsReady,
    sourceLanguage: detectedSourceLang,
    sourceIsChinese,
    translationIsChinese,
    sourceIsEnglish,
    translationIsEnglish,
    needsViewport: needsAi,
    needsAi,
    aiConfigured,
    isPrivate,
    analyzing,
    problem,
    problemDetail,
    sourceAnnotations,
    translationAnnotations,
    setDisplayMode,
    updateTrack,
    stopAnalysis,
    retry,
    reanalyzeChapter,
  };
}
