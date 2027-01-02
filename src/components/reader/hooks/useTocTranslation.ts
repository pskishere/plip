import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate } from '../../../lib/i18n';
import {
  createChapterTranslator,
  isBaihuaTranslationLanguage,
  loadBookGlossary,
  type TranslationEngine,
  type TranslationLanguage,
} from '../../../lib/ai/bookTranslation';
import { classifyTranslationProblem } from '../../../lib/ai/wholeBookTranslationCore';
import { missingChatField } from '../../../lib/ai/modelSettings';
import { useHasLiveTranslationDesktop } from '../../../lib/media/deviceEventBus';
import {
  DesktopLiveTranslationError,
  requestDesktopLiveTranslation,
} from '../../../lib/media/liveDesktopTranslation';
import { isHandheldDevice } from '../../../lib/mobilePerf';
import {
  getBookTocTranslationKv,
  saveBookTocTranslationKv,
  type BookTocTranslationKvPayload,
} from '../../../lib/storage/db';
import type { AiSettings, BookMeta } from '../../../types/book';

const TOC_BOOK_TITLE_INDEX = -1;
const memoryCache = new Map<string, BookTocTranslationKvPayload>();

function tocCacheKey(bookId: string, language: TranslationLanguage): string {
  return `${bookId}:${language}`;
}

/** Deterministic fingerprint of a book's TOC entries so stale caches invalidate cleanly. */
export function buildTocSignature(toc: BookMeta['toc'], bookTitle: string): string {
  let hash = 2166136261;
  const feed = (value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  feed(bookTitle.trim());
  feed('\u001e');
  for (const item of toc) {
    feed(String(item.index));
    feed(':');
    feed(item.title.trim());
    feed('\u001f');
  }
  return `v1:${toc.length}:${(hash >>> 0).toString(36)}`;
}

function normalizeStoredTitles(raw: unknown): Record<number, string> {
  if (!raw || typeof raw !== 'object') return {};
  const result: Record<number, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(k);
    if (Number.isInteger(idx) && typeof v === 'string' && v.trim()) {
      result[idx] = v.trim();
    }
  }
  return result;
}

export interface TocTranslationError {
  message: string;
  needsSettings?: boolean;
  canRetry?: boolean;
}

export interface UseTocTranslationResult {
  showTranslated: boolean;
  translatedTitles: Record<number, string>;
  translatedBookTitle?: string;
  hasAnyTranslated: boolean;
  translating: boolean;
  translatedCount: number;
  totalCount: number;
  error: TocTranslationError | null;
  toggle: () => void;
  retry: () => void;
  clearError: () => void;
}

export function useTocTranslation({
  book,
  targetLanguage,
  engine,
  aiSettings,
}: {
  book: BookMeta;
  targetLanguage: TranslationLanguage;
  engine: TranslationEngine;
  aiSettings?: AiSettings;
}): UseTocTranslationResult {
  const signature = useMemo(() => buildTocSignature(book.toc, book.title), [book.toc, book.title]);
  const cacheKey = tocCacheKey(book.id, targetLanguage);
  const initialCached = memoryCache.get(cacheKey);
  const validInitial = initialCached && initialCached.signature === signature ? initialCached : undefined;

  const [showTranslated, setShowTranslated] = useState<boolean>(() => Boolean(validInitial?.enabled && Object.keys(validInitial.titles).length > 0));
  const [translatedTitles, setTranslatedTitles] = useState<Record<number, string>>(() => validInitial?.titles ?? {});
  const [translatedBookTitle, setTranslatedBookTitle] = useState<string | undefined>(() => validInitial?.bookTitle);
  const [translating, setTranslating] = useState(false);
  const [error, setError] = useState<TocTranslationError | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const titlesRef = useRef<Record<number, string>>(translatedTitles);
  const bookTitleRef = useRef<string | undefined>(translatedBookTitle);
  const hasLiveDesktop = useHasLiveTranslationDesktop();

  titlesRef.current = translatedTitles;
  bookTitleRef.current = translatedBookTitle;

  const translatableItems = useMemo(
    () => book.toc.filter((item) => item.title.trim().length > 0),
    [book.toc],
  );
  const totalCount = translatableItems.length;
  const translatedCount = useMemo(
    () => translatableItems.reduce((acc, item) => acc + (translatedTitles[item.index] ? 1 : 0), 0),
    [translatableItems, translatedTitles],
  );
  const hasAnyTranslated = translatedCount > 0;
  const allTranslated = totalCount > 0 && translatedCount >= totalCount;

  const persist = useCallback((
    titles: Record<number, string>,
    nextBookTitle: string | undefined,
    enabled: boolean,
  ) => {
    const payload: BookTocTranslationKvPayload = {
      updatedAt: Date.now(),
      signature,
      titles,
      ...(nextBookTitle ? { bookTitle: nextBookTitle } : {}),
      enabled,
    };
    memoryCache.set(cacheKey, payload);
    void saveBookTocTranslationKv(book.id, targetLanguage, payload).catch(() => {});
  }, [book.id, cacheKey, signature, targetLanguage]);

  // Hydrate persisted TOC translations whenever the book or target language changes.
  useEffect(() => {
    let cancelled = false;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setTranslating(false);
    setError(null);

    const mem = memoryCache.get(cacheKey);
    if (mem && mem.signature === signature) {
      setTranslatedTitles(mem.titles);
      setTranslatedBookTitle(mem.bookTitle);
      setShowTranslated(Boolean(mem.enabled && Object.keys(mem.titles).length > 0));
      return () => {
        cancelled = true;
      };
    }

    setTranslatedTitles({});
    setTranslatedBookTitle(undefined);
    setShowTranslated(false);

    void getBookTocTranslationKv(book.id, targetLanguage)
      .then((stored) => {
        if (cancelled || !stored || stored.signature !== signature) return;
        const normalized = normalizeStoredTitles(stored.titles);
        const nextBookTitle = typeof stored.bookTitle === 'string' && stored.bookTitle.trim()
          ? stored.bookTitle.trim()
          : undefined;
        const hydrated: BookTocTranslationKvPayload = {
          updatedAt: stored.updatedAt || Date.now(),
          signature,
          titles: normalized,
          ...(nextBookTitle ? { bookTitle: nextBookTitle } : {}),
          enabled: stored.enabled,
        };
        memoryCache.set(cacheKey, hydrated);
        setTranslatedTitles(normalized);
        setTranslatedBookTitle(nextBookTitle);
        if (stored.enabled && Object.keys(normalized).length > 0) {
          setShowTranslated(true);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [book.id, cacheKey, signature, targetLanguage]);

  // Abort active translation on unmount.
  useEffect(() => () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const runTranslation = useCallback(async () => {
    if (translatableItems.length === 0) return;

    const existingTitles = { ...titlesRef.current };
    let currentBookTitle = bookTitleRef.current;
    const missingItems = translatableItems
      .filter((item) => !existingTitles[item.index])
      .map((item) => ({ index: item.index, text: item.title.trim() }));
    const trimmedBookTitle = book.title.trim();
    if (trimmedBookTitle && !currentBookTitle) {
      missingItems.unshift({ index: TOC_BOOK_TITLE_INDEX, text: trimmedBookTitle });
    }

    if (missingItems.length === 0) {
      setShowTranslated(true);
      setError(null);
      persist(existingTitles, currentBookTitle, true);
      return;
    }

    const aiReady = Boolean(aiSettings && missingChatField(aiSettings) === null);
    const handheld = isHandheldDevice();
    const canUseDesktopRelay = handheld && hasLiveDesktop && !book.isPrivate && (engine !== 'llm' || !aiReady);

    if (book.isPrivate && engine === 'llm') {
      setError({
        message: translate('私密书籍不会发送目录到在线 AI，请先在翻译设置中切换本地离线翻译。'),
        needsSettings: true,
        canRetry: false,
      });
      return;
    }

    if (engine === 'llm' && !canUseDesktopRelay && typeof navigator !== 'undefined' && navigator.onLine === false) {
      setError({
        message: translate('当前处于离线状态，联网后可翻译目录，或在翻译设置中切换本地离线翻译。'),
        needsSettings: true,
        canRetry: true,
      });
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setShowTranslated(true);
    setTranslating(true);
    setError(null);

    const sample = [
      trimmedBookTitle,
      ...translatableItems.slice(0, 24).map((item) => item.title.trim()),
    ].filter(Boolean).join('\n');
    const glossary = loadBookGlossary(book.id);

    let translator: Awaited<ReturnType<typeof createChapterTranslator>> | null = null;
    try {
      const batchSize = canUseDesktopRelay ? 28 : engine === 'llm' ? 24 : 32;
      let cursor = 0;
      let desktopRelayFailed = !canUseDesktopRelay;

      while (cursor < missingItems.length) {
        controller.signal.throwIfAborted();
        const batch = missingItems.slice(cursor, cursor + batchSize);
        let translatedMap: Record<number, string> | null = null;

        if (!desktopRelayFailed) {
          try {
            const response = await requestDesktopLiveTranslation({
              bookId: book.id,
              bookTitle: book.title,
              bookAuthor: book.author,
              bookLanguage: book.language,
              chapterIndex: -1,
              chapterTitle: translate('目录'),
              signature,
              targetLanguage,
              isPrivate: book.isPrivate,
              items: batch,
              glossary,
              signal: controller.signal,
            });
            translatedMap = response.paragraphs;
          } catch (relayErr) {
            if (controller.signal.aborted) throw relayErr;
            if (relayErr instanceof DesktopLiveTranslationError && !relayErr.fallbackable) {
              throw relayErr;
            }
            desktopRelayFailed = true;
          }
        }

        if (!translatedMap) {
          if (!translator) {
            translator = await createChapterTranslator(
              book.language,
              sample,
              targetLanguage,
              controller.signal,
              {
                engine,
                aiSettings,
                bookContext: {
                  bookTitle: book.title,
                  bookAuthor: book.author,
                  chapterTitle: translate('目录'),
                  glossary,
                },
              },
            );
          }
          translatedMap = await translator.translate(batch, {
            chapterTitle: translate('目录'),
            signal: controller.signal,
          });
        }

        controller.signal.throwIfAborted();
        let changed = false;
        for (const item of batch) {
          const text = translatedMap[item.index]?.trim();
          if (!text) continue;
          if (item.index === TOC_BOOK_TITLE_INDEX) {
            currentBookTitle = text;
            changed = true;
          } else {
            existingTitles[item.index] = text;
            changed = true;
          }
        }
        if (changed) {
          const snapshot = { ...existingTitles };
          setTranslatedTitles(snapshot);
          setTranslatedBookTitle(currentBookTitle);
          persist(snapshot, currentBookTitle, true);
        }
        cursor += batch.length;
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const problem = classifyTranslationProblem(err);
      const hasPartial = Object.keys(existingTitles).length > 0;
      if (!hasPartial) {
        setShowTranslated(false);
      }
      if (problem === 'same') {
        setError({
          message: translate('目录已是当前目标语言，可在翻译设置中切换目标语言。'),
          needsSettings: true,
          canRetry: false,
        });
      } else if (problem === 'ai_unconfigured') {
        setError({
          message: translate(
            handheld
              ? '尚未连接在线服务。请先在设置中连接账号。'
              : '尚未连接在线服务。请先在设置中连接账号，或切换为本地离线翻译。',
          ),
          needsSettings: true,
          canRetry: false,
        });
      } else if (problem === 'hy_mt_not_ready') {
        setError({
          message: translate('离线高精度翻译还没下载，请先下载（约 1.35 GB）或换一种翻译方式。'),
          needsSettings: true,
          canRetry: false,
        });
      } else if (problem === 'unsupported') {
        setError({
          message: translate(
            isBaihuaTranslationLanguage(targetLanguage)
              ? '白话文翻译需使用「在线 AI」或「离线高精度」引擎。'
              : '本机翻译暂不支持这个语言组合。',
          ),
          needsSettings: true,
          canRetry: false,
        });
      } else if (problem === 'unknown') {
        setError({
          message: translate('无法识别原文语言。'),
          needsSettings: true,
          canRetry: true,
        });
      } else {
        setError({
          message: translate('目录翻译中断，已翻译的章节会保留，可以重试。'),
          needsSettings: false,
          canRetry: true,
        });
      }
    } finally {
      translator?.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setTranslating(false);
      }
    }
  }, [
    aiSettings,
    book.author,
    book.id,
    book.isPrivate,
    book.language,
    book.title,
    engine,
    hasLiveDesktop,
    persist,
    signature,
    targetLanguage,
    translatableItems,
  ]);

  const toggle = useCallback(() => {
    if (translating) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      setTranslating(false);
      return;
    }
    if (showTranslated && allTranslated) {
      setShowTranslated(false);
      setError(null);
      persist(titlesRef.current, bookTitleRef.current, false);
      return;
    }
    void runTranslation();
  }, [allTranslated, persist, runTranslation, showTranslated, translating]);

  const retry = useCallback(() => {
    void runTranslation();
  }, [runTranslation]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    showTranslated,
    translatedTitles,
    translatedBookTitle,
    hasAnyTranslated,
    translating,
    translatedCount,
    totalCount,
    error,
    toggle,
    retry,
    clearError,
  };
}
