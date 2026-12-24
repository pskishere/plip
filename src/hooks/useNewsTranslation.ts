import { useEffect, useMemo, useRef, useState } from 'react';
import { createChapterTranslator, TranslationLanguageError, type TranslationLanguage } from '../lib/ai/bookTranslation';
import { missingChatField } from '../lib/ai/modelSettings';
import type { AiSettings } from '../types/book';

export interface NewsTranslationInput {
  id: string;
  title: string;
  description: string;
}

export interface NewsTranslation {
  title: string;
  description: string;
}

interface NewsTranslationPart {
  index: number;
  text: string;
  id: string;
  field: 'title' | 'description';
}

/** One tagged string per headline and summary, so a whole screen shares one request. */
export function newsTranslationParts(articles: NewsTranslationInput[]): NewsTranslationPart[] {
  const parts: NewsTranslationPart[] = [];
  for (const article of articles) {
    if (!article.title) continue;
    parts.push({ index: parts.length, text: article.title, id: article.id, field: 'title' });
    if (article.description) {
      parts.push({ index: parts.length, text: article.description, id: article.id, field: 'description' });
    }
  }
  return parts;
}

/** Keep an article only when its headline came back; a missing summary stays blank. */
export function newsTranslationsFromResult(
  parts: Array<Pick<NewsTranslationPart, 'index' | 'id' | 'field'>>,
  result: Record<number, string>,
): Record<string, NewsTranslation> {
  const grouped = new Map<string, NewsTranslation>();
  for (const part of parts) {
    const text = result[part.index]?.trim();
    if (!text) continue;
    const current = grouped.get(part.id) ?? { title: '', description: '' };
    current[part.field] = text;
    grouped.set(part.id, current);
  }
  const ready: Record<string, NewsTranslation> = {};
  for (const [id, translation] of grouped) {
    if (translation.title) ready[id] = translation;
  }
  return ready;
}

function cacheKey(article: NewsTranslationInput): string {
  return `${article.id}:${article.title}:${article.description}`;
}

function isSameLanguage(error: unknown): boolean {
  return error instanceof TranslationLanguageError && error.reason === 'same';
}

/** Survives leaving the news page, so a request already sent is not thrown away. */
const rememberedNews = new Map<string, NewsTranslation>();
const newsPainters = new Set<(next: Record<string, NewsTranslation>) => void>();
let newsFlight: { key: string; controller: AbortController } | null = null;

/**
 * Translate news headlines and summaries into the interface language.
 *
 * The feed is mostly foreign-language, so the list is unreadable for a
 * Chinese UI. The visible headlines go out as one request and are cached by
 * id + text. Growing the list does not cancel a request that is already in
 * flight, and a headline that fails stays in its original language.
 */
export function useNewsTranslation(
  articles: NewsTranslationInput[],
  aiSettings: AiSettings | undefined,
  target: TranslationLanguage,
  enabled: boolean,
) {
  const [translations, setTranslations] = useState<Record<string, NewsTranslation>>({});
  const cacheRef = useRef<Map<string, NewsTranslation>>(new Map());
  const aiSettingsRef = useRef(aiSettings);
  aiSettingsRef.current = aiSettings;
  const articlesRef = useRef(articles);
  articlesRef.current = articles;

  // A Chinese interface with Chinese news needs no translation at all.
  const sourceLanguage = useMemo(() => (target === 'zh-CN' ? 'zh' : undefined), [target]);
  // The list hands a new array every time more articles load. Compare the
  // text, so appending past the translated screen does not abort the request.
  const articleKey = useMemo(
    () => articles.map((article) => `${article.id}\0${article.title}\0${article.description}`).join('\n'),
    [articles],
  );

  useEffect(() => {
    if (!enabled) return;
    const settings = aiSettingsRef.current;
    if (!settings || missingChatField(settings) !== null) return;

    const paint = (next: Record<string, NewsTranslation>) => {
      setTranslations((prev) => ({ ...prev, ...next }));
    };
    newsPainters.add(paint);
    const remembered: Record<string, NewsTranslation> = {};
    for (const article of articlesRef.current) {
      const saved = rememberedNews.get(cacheKey(article));
      if (!saved) continue;
      cacheRef.current.set(cacheKey(article), saved);
      remembered[article.id] = saved;
    }
    if (Object.keys(remembered).length) paint(remembered);

    const pending = articlesRef.current.filter((article) => {
      if (!article.title) return false;
      return !cacheRef.current.has(cacheKey(article));
    });
    const flightKey = `${target}\0${articleKey}`;
    if (!pending.length || newsFlight?.key === flightKey) {
      return () => { newsPainters.delete(paint); };
    }
    newsFlight?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    newsFlight = { key: flightKey, controller };

    const publish = (batch: NewsTranslationInput[], translated: Record<string, NewsTranslation>) => {
      if (signal.aborted) return;
      const next: Record<string, NewsTranslation> = {};
      for (const article of batch) {
        const value = translated[article.id];
        if (!value) continue;
        const key = cacheKey(article);
        cacheRef.current.set(key, value);
        rememberedNews.set(key, value);
        next[article.id] = value;
      }
      if (Object.keys(next).length) {
        for (const listener of newsPainters) listener(next);
      }
    };

    const run = async () => {
      const sample = pending.map((article) => article.title).join('\n');
      let translator: Awaited<ReturnType<typeof createChapterTranslator>>;
      try {
        translator = await createChapterTranslator(
          sourceLanguage,
          sample,
          target,
          signal,
          { engine: 'llm', aiSettings: settings },
        );
      } catch (error) {
        if (!signal.aborted && !isSameLanguage(error)) {
          console.warn('news translation failed', error);
        }
        return;
      }

      try {
        const parts = newsTranslationParts(pending);
        try {
          const result = await translator.translate(parts);
          publish(pending, newsTranslationsFromResult(parts, result));
        } catch (error) {
          if (signal.aborted || isSameLanguage(error)) return;
          // One unreadable headline must not drop the rest of the screen.
          for (const article of pending) {
            if (signal.aborted) return;
            if (cacheRef.current.has(cacheKey(article))) continue;
            try {
              const one = newsTranslationParts([article]);
              const result = await translator.translate(one);
              publish([article], newsTranslationsFromResult(one, result));
            } catch (itemError) {
              if (!signal.aborted && !isSameLanguage(itemError)) {
                console.warn('news translation failed', itemError);
              }
            }
          }
        }
      } finally {
        translator.dispose();
      }
    };

    void run().finally(() => {
      if (newsFlight?.controller === controller) newsFlight = null;
    });
    // Leaving the page only stops painting. The request keeps running.
    return () => { newsPainters.delete(paint); };
  }, [aiSettings, articleKey, enabled, sourceLanguage, target]);

  return translations;
}
