import { useEffect, useMemo, useRef, useState } from 'react';
import { createChapterTranslator, type TranslationLanguage } from '../lib/ai/bookTranslation';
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

/**
 * Translate news headlines and summaries into the interface language.
 *
 * The feed is mostly foreign-language, so the list is unreadable for a
 * Chinese UI. Each article contributes two short strings; they are batched
 * into one request per article pair and cached by id + text, so scrolling
 * never re-translates the same headline.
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

  // A Chinese interface with Chinese news needs no translation at all.
  const sourceLanguage = useMemo(() => (target === 'zh-CN' ? 'zh' : undefined), [target]);

  useEffect(() => {
    if (!enabled) return;
    const settings = aiSettingsRef.current;
    if (!settings || missingChatField(settings) !== null) return;

    const pending = articles.filter((article) => {
      if (!article.title) return false;
      const key = `${article.id}:${article.title}:${article.description}`;
      return !cacheRef.current.has(key);
    });
    if (!pending.length) return;

    const controller = new AbortController();
    const { signal } = controller;

    const run = async () => {
      for (const article of pending) {
        if (signal.aborted) return;
        const key = `${article.id}:${article.title}:${article.description}`;
        try {
          const translator = await createChapterTranslator(
            sourceLanguage,
            article.title,
            target,
            signal,
            { engine: 'llm', aiSettings: settings },
          );
          try {
            const parts = [
              { index: 0, text: article.title },
              ...(article.description ? [{ index: 1, text: article.description }] : []),
            ];
            const result = await translator.translate(parts);
            const title = result[0]?.trim();
            if (!title) continue;
            const translated: NewsTranslation = {
              title,
              description: result[1]?.trim() ?? '',
            };
            cacheRef.current.set(key, translated);
            setTranslations((prev) => ({ ...prev, [article.id]: translated }));
          } finally {
            translator.dispose();
          }
        } catch (error) {
          if (!signal.aborted) {
            // A failed headline must not break the feed; keep the original.
            console.warn('news translation failed', error);
          }
        }
      }
    };

    void run();
    return () => controller.abort();
  }, [aiSettings, articles, enabled, sourceLanguage, target]);

  return translations;
}
