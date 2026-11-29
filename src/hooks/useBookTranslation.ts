import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../lib/i18n';
import {
  chapterSource, chapterSignature, createChapterTranslator, translationLanguages,
  type BookTranslationPreferences, type ChapterTranslation, type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import {
  getBookTranslationPreferences, getChapterTranslation, saveBookTranslationPreferences, saveChapterTranslation,
} from '../lib/storage/db';
import type { AiSettings, ChapterData } from '../types/book';

export function useBookTranslation(
  bookId: string,
  chapters: ChapterData[],
  current: ChapterData | undefined,
  settings: AiSettings,
) {
  const locale = useLocale();
  const [preferences, setPreferences] = useState<BookTranslationPreferences>({ language: locale, visible: false });
  const [ready, setReady] = useState(false);
  const [cache, setCache] = useState<Record<string, ChapterTranslation>>({});
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [status, setStatus] = useState<'idle' | 'running' | 'complete' | 'error'>('idle');
  const job = useRef<AbortController | null>(null);
  const preferenceWrites = useRef(Promise.resolve());
  const { language, visible } = preferences;
  const sourceSignature = useMemo(() => current ? chapterSignature(chapterSource(current)) : '', [current]);

  useEffect(() => {
    let active = true;
    void getBookTranslationPreferences(bookId).then(saved => {
      if (active && saved && Object.hasOwn(translationLanguages, saved.language)) setPreferences(saved);
    }).catch(() => {}).finally(() => {
      if (active) setReady(true);
    });
    return () => {
      active = false;
      job.current?.abort();
      job.current = null;
    };
  }, [bookId]);

  const currentKey = current ? `${language}:${current.index}` : '';
  const cachedChapter = cache[currentKey];
  const readyParagraphs = cachedChapter?.signature === sourceSignature ? cachedChapter.paragraphs : undefined;
  const paragraphs = visible ? readyParagraphs : undefined;
  useEffect(() => {
    if (!ready || !current || cachedChapter?.signature === sourceSignature) return;
    let active = true;
    void getChapterTranslation(bookId, current.index, language).then(saved => {
      if (active && saved?.signature === sourceSignature) {
        setCache(previous => ({ ...previous, [currentKey]: saved }));
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [bookId, ready, current, currentKey, language, cachedChapter, sourceSignature]);

  const updatePreferences = (next: BookTranslationPreferences) => {
    setPreferences(next);
    preferenceWrites.current = preferenceWrites.current
      .then(() => saveBookTranslationPreferences(bookId, next))
      .catch(() => {});
  };

  const stop = () => {
    job.current?.abort();
    job.current = null;
    setStatus('idle');
  };

  const changeLanguage = (next: TranslationLanguage) => {
    stop();
    setProgress({ completed: 0, total: 0 });
    updatePreferences({ ...preferences, language: next });
  };

  const start = async () => {
    if (!ready || job.current || !chapters.length) return;
    const order = current ? [current, ...chapters.filter(chapter => chapter !== current)] : chapters;
    const tasks = order.filter(chapter => chapterSource(chapter).length > 0);
    if (!tasks.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    job.current = controller;
    setStatus('running');
    setProgress({ completed: 0, total: tasks.length });
    updatePreferences({ language, visible: true });
    let translateChapter: Awaited<ReturnType<typeof createChapterTranslator>> | undefined;
    let completed = 0;
    try {
      for (const chapter of tasks) {
        signal.throwIfAborted();
        const source = chapterSource(chapter);
        const signature = chapterSignature(source);
        let result = await getChapterTranslation(bookId, chapter.index, language);
        signal.throwIfAborted();
        if (result?.signature !== signature) {
          translateChapter ??= await createChapterTranslator(settings, language, signal);
          result = { signature, paragraphs: await translateChapter(source) };
          signal.throwIfAborted();
          await saveChapterTranslation(bookId, chapter.index, language, result);
        }
        signal.throwIfAborted();
        const saved = result;
        setCache(previous => ({ ...previous, [`${language}:${chapter.index}`]: saved }));
        setProgress({ completed: ++completed, total: tasks.length });
      }
      if (job.current === controller) setStatus('complete');
    } catch {
      if (job.current === controller && !signal.aborted) setStatus('error');
    } finally {
      if (job.current === controller) job.current = null;
    }
  };

  return {
    ready, language, visible, paragraphs, hasChapterTranslation: Boolean(readyParagraphs && Object.keys(readyParagraphs).length),
    progress, status, start, stop, changeLanguage,
    setVisible: (next: boolean) => updatePreferences({ language, visible: next }),
  };
}
