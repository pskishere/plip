import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useLocale } from '../lib/i18n';
import {
  chapterSource, chapterSignature, createChapterTranslator, TranslationLanguageError, translationLanguages,
  type BookTranslationPreferences, type ChapterTranslation, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  getBookTranslationPreferences, getChapterTranslation, saveBookTranslationPreferences, saveChapterTranslation,
} from '../lib/storage/db';
import type { ChapterData } from '../types/book';

type TranslationProblem = 'same' | 'unknown' | 'unsupported' | 'download' | 'engine';
type ParagraphSource = ReturnType<typeof chapterSource>;
type ChapterRequest = {
  chapterIndex: number;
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
  if (error instanceof Error && 'code' in error && (error.code === 'unsupported' || error.code === 'download')) {
    return error.code;
  }
  return 'engine';
}

export function useBookTranslation(
  bookId: string,
  chapters: ChapterData[],
  current: ChapterData | undefined,
  bookLanguage: string | undefined,
  viewportIndices: readonly number[] | undefined,
  canTranslate: boolean,
) {
  const locale = useLocale();
  const [preferences, setPreferences] = useState<BookTranslationPreferences>({ language: locale, visible: false });
  const [ready, setReady] = useState(false);
  const [cache, setCache] = useState<Record<string, ChapterTranslation>>({});
  const cacheRef = useRef<Record<string, ChapterTranslation>>({});
  const cacheReads = useRef(new Map<string, Promise<ChapterTranslation>>());
  const writes = useRef(Promise.resolve());
  const sessionRef = useRef<TranslationSession | null>(null);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<TranslationProblem | null>(null);
  const [retry, setRetry] = useState(0);
  const { language, visible } = preferences;
  const source = useMemo(() => current ? chapterSource(current) : [], [current]);
  const sourceSignature = useMemo(() => chapterSignature(source), [source]);
  const request = useMemo<ChapterRequest | undefined>(
    () => current && { chapterIndex: current.index, signature: sourceSignature, source, indices: viewportIndices ?? [] },
    [current, source, sourceSignature, viewportIndices],
  );
  const currentKey = current ? `${language}:${current.index}` : '';
  const cached = cache[currentKey];
  const paragraphs = cached?.signature === sourceSignature ? cached.paragraphs : undefined;

  useEffect(() => {
    let active = true;
    void getBookTranslationPreferences(bookId).then(saved => {
      if (active && saved && Object.hasOwn(translationLanguages, saved.language)) setPreferences(saved);
    }).catch(() => {}).finally(() => {
      if (active) setReady(true);
    });
    return () => { active = false; };
  }, [bookId]);

  function remember(key: string, value: ChapterTranslation) {
    cacheRef.current[key] = value;
    setCache(previous => ({ ...previous, [key]: value }));
  }

  function readChapter(chapterIndex: number, signature: string, target: TranslationLanguage) {
    const key = `${target}:${chapterIndex}`;
    const entry = cacheRef.current[key];
    if (entry?.signature === signature) return Promise.resolve(entry);
    const lookupKey = `${key}:${signature}`;
    const pending = cacheReads.current.get(lookupKey);
    if (pending) return pending;
    const loading = getChapterTranslation(bookId, chapterIndex, target).then(saved => {
      const value = saved?.signature === signature ? saved : { signature, paragraphs: {} };
      remember(key, value);
      return value;
    }).finally(() => cacheReads.current.delete(lookupKey));
    cacheReads.current.set(lookupKey, loading);
    return loading;
  }

  const loadCachedChapter = useEffectEvent((chapterIndex: number, signature: string) => {
    void readChapter(chapterIndex, signature, language).catch(() => {});
  });
  useEffect(() => {
    if (ready && current) loadCachedChapter(current.index, sourceSignature);
  }, [ready, current, sourceSignature, language]);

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
  }, [bookId, language, visible, ready, canTranslate, retry]);

  const processViewport = useEffectEvent(async (session: TranslationSession, target: TranslationLanguage) => {
    const { signal } = session.controller;
    if (session.running || session.failed) return;
    session.running = true;
    try {
      while (session.latest && !signal.aborted) {
        const view = session.latest;
        const cached = await readChapter(view.chapterIndex, view.signature, target);
        if (session.latest !== view) continue;
        const visible = new Set(view.indices);
        const pending = view.source.filter(part => visible.has(part.index) && !cached.paragraphs[part.index]).slice(0, 2);
        if (!pending.length) break;
        signal.throwIfAborted();
        setRunning(true);
        if (!session.translator) {
          const sample = [...view.source, ...chapters.slice(0, 5).flatMap(chapter => chapterSource(chapter).slice(0, 8))]
            .slice(0, 18).map(part => part.text.slice(0, 400)).join('\n');
          const translator = await createChapterTranslator(bookLanguage, sample, target, signal);
          if (signal.aborted) translator.dispose();
          signal.throwIfAborted();
          session.translator = translator;
        }
        if (session.latest !== view) continue;
        const result = await session.translator.translate(pending);
        signal.throwIfAborted();
        const key = `${target}:${view.chapterIndex}`;
        const next = { signature: view.signature, paragraphs: { ...cached.paragraphs, ...result } };
        remember(key, next);
        writes.current = writes.current.then(() => saveChapterTranslation(bookId, view.chapterIndex, target, next)).catch(() => {});
        // Let the reader report the new viewport after inline paragraphs reflow the text.
        await new Promise(resolve => window.setTimeout(resolve, 190));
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
    if (request?.indices.length) void processViewport(session, language);
  }, [request, language, ready, visible, canTranslate, retry]);

  const updatePreferences = (next: BookTranslationPreferences) => {
    setPreferences(next);
    writes.current = writes.current.then(() => saveBookTranslationPreferences(bookId, next)).catch(() => {});
  };

  return {
    ready, language, visible, running, problem,
    paragraphs: visible ? paragraphs : undefined,
    hasChapterTranslation: Boolean(paragraphs && Object.keys(paragraphs).length),
    firstVisibleTranslation: viewportIndices?.find(index => Boolean(paragraphs?.[index])),
    changeLanguage: (language: TranslationLanguage) => updatePreferences({ ...preferences, language }),
    setVisible: (visible: boolean) => updatePreferences({ language, visible }),
    retry: () => setRetry(attempt => attempt + 1),
  };
}
