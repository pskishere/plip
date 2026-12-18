import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatDate, translate, useLocale, type Message } from '../../lib/i18n';
import { useNewsTranslation } from '../../hooks/useNewsTranslation';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import { resolveTranslationTextColor, type AiSettings, type ReaderSettings } from '../../types/book';
import {
  fetchCategoryNews,
  getSavedNewsApiKey,
  isCachedCategoryFresh,
  mergeNewsArticles,
  NEWS_CATEGORIES,
  readCachedCategoryNews,
  searchNewsArticles,
  writeCachedCategoryNews,
  type NewsArticle,
  type NewsCategory,
} from '../../lib/news/newsClient';
import {
  LoaderCircle,
  RefreshCw,
  Search,
  Sliders,
  X,
} from '../icons/IconfontIcons';

const CATEGORY_LABELS: Record<NewsCategory, Message> = {
  general: '综合',
  technology: '科技',
  business: '商业',
  science: '科学',
  health: '健康',
  entertainment: '娱乐',
  sports: '体育',
};

function formatNewsTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin >= 0 && diffMin < 60) {
    return diffMin <= 1 ? translate('刚刚') : translate('{count} 分钟前', { count: diffMin });
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours >= 0 && diffHours < 24) {
    return translate('{count} 小时前', { count: diffHours });
  }
  return formatDate(ts, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

interface NewsViewProps {
  onOpenArticle: (article: NewsArticle) => Promise<void> | void;
  onOpenSettings?: () => void;
  /** Chat model used to translate headlines into the interface language. */
  aiSettings?: AiSettings;
  /** Reader settings: the translation colour follows the reader's choice. */
  readerSettings?: ReaderSettings;
}

export const NewsView = memo(function NewsView({ onOpenArticle, onOpenSettings, aiSettings, readerSettings }: NewsViewProps) {
  const locale = useLocale();

  const [apiKey, setApiKey] = useState<string>(() => getSavedNewsApiKey());
  const [category, setCategory] = useState<NewsCategory>('general');
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [articles, setArticles] = useState<NewsArticle[]>(() => readCachedCategoryNews('general') ?? []);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, true>>({});
  const abortRef = useRef<AbortController | null>(null);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  const loadFeed = useCallback(async (opts: {
    cat: NewsCategory;
    query: string;
    key: string;
    force?: boolean;
  }) => {
    abortRef.current?.abort();
    setPage(1);
    setHasMore(true);
    setLoadingMore(false);
    if (!opts.key.trim()) {
      setArticles([]);
      setLoading(false);
      setHasMore(false);
      setError('');
      return;
    }

    if (!opts.query && !opts.force) {
      const cached = readCachedCategoryNews(opts.cat);
      if (cached && cached.length > 0) {
        setArticles(cached);
        if (isCachedCategoryFresh(opts.cat)) {
          setLoading(false);
          setError('');
          return;
        }
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError('');

    try {
      const next = opts.query
        ? await searchNewsArticles(opts.query, opts.key, controller.signal, 1)
        : await fetchCategoryNews(opts.cat, opts.key, controller.signal, 1);
      if (controller.signal.aborted) return;
      setArticles(next.articles);
      setHasMore(next.hasMore);
      setPage(1);
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : '';
      setError(msg && msg !== 'MISSING_NEWS_API_KEY' ? msg : translate('加载新闻失败，请稍后重试'));
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  const handleLoadMore = useCallback(async () => {
    if (!apiKey.trim() || loading || loadingMore || !hasMore) return;
    const nextPage = page + 1;
    setLoadingMore(true);
    try {
      const res = activeQuery
        ? await searchNewsArticles(activeQuery, apiKey, undefined, nextPage)
        : await fetchCategoryNews(category, apiKey, undefined, nextPage);
      setArticles((prev) => {
        const merged = mergeNewsArticles(prev, res.articles);
        if (!activeQuery) writeCachedCategoryNews(category, merged);
        return merged;
      });
      setPage(nextPage);
      setHasMore(res.hasMore && res.articles.length > 0);
    } catch {
      setHasMore(false);
    } finally {
      setLoadingMore(false);
    }
  }, [activeQuery, apiKey, category, hasMore, loading, loadingMore, page]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || !hasMore || loading || loadingMore || articles.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void handleLoadMore();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [articles.length, handleLoadMore, hasMore, loading, loadingMore]);

  useEffect(() => {
    const syncKey = () => setApiKey(getSavedNewsApiKey());
    window.addEventListener('storage', syncKey);
    window.addEventListener('focus', syncKey);
    return () => {
      window.removeEventListener('storage', syncKey);
      window.removeEventListener('focus', syncKey);
    };
  }, []);

  useEffect(() => {
    void loadFeed({ cat: category, query: activeQuery, key: apiKey });
    return () => abortRef.current?.abort();
  }, [category, activeQuery, apiKey, loadFeed]);

  const handleSubmitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    setActiveQuery(searchInput.trim());
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setActiveQuery('');
  };

  const handleSelectCategory = (next: NewsCategory) => {
    setSearchInput('');
    setActiveQuery('');
    setCategory(next);
  };

  const handleArticleClick = async (article: NewsArticle) => {
    setOpeningId(article.id);
    try {
      await onOpenArticle(article);
    } finally {
      setOpeningId((current) => (current === article.id ? null : current));
    }
  };

  // Headlines arrive in the publisher's language; translate them into the
  // interface language so the feed is readable.
  const translationTarget = (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en' || locale === 'ja'
    ? locale
    : 'zh-CN') as TranslationLanguage;
  // Only the first batch is translated: the list grows on demand, and a long
  // feed of LLM calls would be slow and expensive for headlines nobody
  // scrolls down to.
  const translationInputs = useMemo(
    () => articles.slice(0, 12).map((article) => ({ id: article.id, title: article.title, description: article.description })),
    [articles],
  );
  const translated = useNewsTranslation(translationInputs, aiSettings, translationTarget, true);
  // The translation colour follows the reader setting, so the news feed and
  // the book pages speak the same visual language.
  const translationColor = resolveTranslationTextColor(readerSettings?.translationTextColor, readerSettings?.theme ?? 'light');

  const markImageBroken = (id: string) => {
    setBrokenImages((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <div className="plip-page-gutter shrink-0 space-y-2.5 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5">
        <div className="flex min-h-8 items-center justify-between gap-2">
          <h1 className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
            {translate('新闻')}
          </h1>
          <div className="flex items-center gap-1.5">
            {apiKey && (
              <form onSubmit={handleSubmitSearch} className="relative flex items-center">
                <Search
                  className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--plip-ink-muted)]"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder={translate('搜索新闻…')}
                  aria-label={translate('搜索新闻…')}
                  className="h-8 w-36 rounded-full bg-[var(--plip-surface-muted)] pl-8 pr-7 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none sm:w-52"
                />
                {(searchInput || activeQuery) && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    aria-label={translate('清除搜索')}
                    className="absolute right-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                )}
              </form>
            )}
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                aria-label={translate('新闻数据源设置')}
                title={translate('新闻数据源设置')}
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                <Sliders className="size-4" aria-hidden="true" />
              </button>
            )}
            {apiKey && (
              <button
                type="button"
                onClick={() => void loadFeed({ cat: category, query: activeQuery, key: apiKey, force: true })}
                disabled={loading}
                aria-label={translate('刷新')}
                title={translate('刷新')}
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                <RefreshCw className={`size-4 ${loading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {apiKey && (
          <div
            role="tablist"
            aria-label={translate('新闻分类')}
            className="-mx-1 flex items-center gap-1 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none]"
          >
            {NEWS_CATEGORIES.map((item) => {
              const active = !activeQuery && category === item;
              return (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleSelectCategory(item)}
                  className={`shrink-0 cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition ${
                    active
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                      : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  {translate(CATEGORY_LABELS[item])}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="w-full">
          {!apiKey ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center text-xs text-[var(--plip-ink-soft)]">
              <p>{translate('尚未配置 NewsAPI 密钥，请先在设置中填写后再浏览新闻。')}</p>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="inline-flex h-7 min-h-0 cursor-pointer items-center rounded-md bg-[var(--plip-accent)] px-3 text-xs font-medium text-white transition hover:opacity-90"
                >
                  {translate('前往设置')}
                </button>
              )}
            </div>
          ) : (
            <>
              {activeQuery && (
                <div className="flex items-center justify-between gap-2 border-b border-[var(--plip-border)]/70 py-2 text-xs text-[var(--plip-ink-soft)]">
                  <span>{translate('搜索「{query}」的结果', { query: activeQuery })}</span>
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="cursor-pointer font-medium text-[var(--plip-accent)] hover:underline"
                  >
                    {translate('返回分类')}
                  </button>
                </div>
              )}

              {loading && articles.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--plip-ink-muted)]">
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  <span>{translate('正在加载新闻…')}</span>
                </div>
              ) : error && articles.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
                  <p className="max-w-md text-xs text-[var(--plip-ink-soft)]">{error}</p>
                  <button
                    type="button"
                    onClick={() => void loadFeed({ cat: category, query: activeQuery, key: apiKey, force: true })}
                    className="cursor-pointer rounded-lg bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--plip-accent)]"
                  >
                    {translate('重试')}
                  </button>
                </div>
              ) : articles.length === 0 ? (
                <div className="py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                  {translate('暂时没有相关新闻')}
                </div>
              ) : (
                <>
                <div className="-mx-3 divide-y divide-[var(--plip-border)]/50">
                  {articles.map((article) => {
                    const showThumb = Boolean(article.urlToImage && !brokenImages[article.id]);
                    const isOpening = openingId === article.id;
                    return (
                      <div key={article.id} className="py-1 first:pt-0">
                        <button
                          type="button"
                          onClick={() => void handleArticleClick(article)}
                          className="group flex w-full cursor-pointer items-start gap-3.5 rounded-xl px-3 py-3 text-left transition-colors duration-150 hover:bg-[var(--plip-surface-muted)]/75 active:bg-[var(--plip-surface-muted)] sm:gap-4"
                        >
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex items-start gap-2">
                              {/* The original headline sits above its translation
                                  and keeps the plain ink colour: the accent is
                                  reserved for the translation itself. */}
                              <h2 className="line-clamp-2 flex-1 text-[14.5px] leading-snug font-semibold text-[var(--plip-ink)]">
                                {article.title}
                              </h2>
                              {isOpening && (
                                <LoaderCircle className="mt-0.5 size-3.5 shrink-0 text-[var(--plip-accent)] motion-safe:animate-spin" aria-hidden="true" />
                              )}
                            </div>
                            {/* The translated headline sits directly under the
                                original one; the summaries follow in the same
                                original-then-translation order. */}
                            {translated[article.id] && (
                              <p
                                className="line-clamp-2 text-[14px] leading-snug font-semibold"
                                style={{ color: translationColor ?? 'var(--plip-accent)' }}
                              >
                                {translated[article.id]!.title}
                              </p>
                            )}
                            {article.description && (
                              <p className="line-clamp-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                                {article.description}
                              </p>
                            )}
                            {translated[article.id]?.description && (
                              <p
                                className="line-clamp-2 text-xs leading-relaxed opacity-85"
                                style={{ color: translationColor ?? 'var(--plip-accent)' }}
                              >
                                {translated[article.id]!.description}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-[var(--plip-ink-muted)]">
                              {article.source && <span className="font-medium">{article.source}</span>}
                              {article.publishedAt && <span>{formatNewsTime(article.publishedAt)}</span>}
                              {article.duplicateCount > 1 && (
                                <span>{translate('{count} 家报道', { count: article.duplicateCount })}</span>
                              )}
                            </div>
                          </div>
                          {showThumb && (
                            <div className="h-20 w-28 shrink-0 overflow-hidden rounded-xl bg-[var(--plip-surface-muted)] sm:h-22 sm:w-32">
                              <img
                                src={article.urlToImage!}
                                alt=""
                                loading="lazy"
                                onError={() => markImageBroken(article.id)}
                                className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                              />
                            </div>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div ref={loadMoreRef} className="flex items-center justify-center py-5">
                  {loadingMore ? (
                    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--plip-ink-muted)]">
                      <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                      <span>{translate('正在加载更多…')}</span>
                    </span>
                  ) : hasMore ? (
                    <button
                      type="button"
                      onClick={() => void handleLoadMore()}
                      className="cursor-pointer rounded-full bg-[var(--plip-surface-muted)] px-4 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                    >
                      {translate('加载更多')}
                    </button>
                  ) : (
                    <span className="text-[11px] text-[var(--plip-ink-muted)]">
                      {translate('已显示全部新闻')}
                    </span>
                  )}
                </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
