import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { formatDate, translate, useLocale, type Message } from '../../lib/i18n';
import {
  fetchCategoryNews,
  getSavedNewsApiKey,
  isCachedCategoryFresh,
  NEWS_CATEGORIES,
  readCachedCategoryNews,
  searchNewsArticles,
  type NewsArticle,
  type NewsCategory,
} from '../../lib/news/newsClient';
import {
  ArrowLeft,
  Copy,
  ExternalLink,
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
  onToast?: (message: string) => void;
  onOpenSettings?: () => void;
}

export const NewsView = memo(function NewsView({ onToast, onOpenSettings }: NewsViewProps) {
  useLocale();

  const [apiKey, setApiKey] = useState<string>(() => getSavedNewsApiKey());

  const [category, setCategory] = useState<NewsCategory>('general');
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [articles, setArticles] = useState<NewsArticle[]>(() => readCachedCategoryNews('general') ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<NewsArticle | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, true>>({});
  const abortRef = useRef<AbortController | null>(null);

  const loadFeed = useCallback(async (opts: {
    cat: NewsCategory;
    query: string;
    key: string;
    force?: boolean;
  }) => {
    abortRef.current?.abort();
    if (!opts.key.trim()) {
      setArticles([]);
      setLoading(false);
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
        ? await searchNewsArticles(opts.query, opts.key, controller.signal)
        : await fetchCategoryNews(opts.cat, opts.key, controller.signal);
      if (controller.signal.aborted) return;
      setArticles(next);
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
    setSelected(null);
    setActiveQuery(searchInput.trim());
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setActiveQuery('');
    setSelected(null);
  };

  const handleSelectCategory = (next: NewsCategory) => {
    setSelected(null);
    setSearchInput('');
    setActiveQuery('');
    setCategory(next);
  };

  const handleCopyLink = async (url?: string | null) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      onToast?.(translate('已复制原文链接'));
    } catch {
      onToast?.(translate('复制失败'));
    }
  };

  const markImageBroken = (id: string) => {
    setBrokenImages((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  };

  if (selected) {
    const bodyText = selected.content || selected.description;
    const paragraphs = bodyText
      .split(/\n{2,}|\r\n\r\n/)
      .map((part) => part.trim())
      .filter(Boolean);
    const showHero = Boolean(selected.urlToImage && !brokenImages[selected.id]);

    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
        <div className="plip-page-gutter shrink-0 border-b border-[var(--plip-border)]/70 py-2.5">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="-ml-1.5 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              <span>{translate('返回新闻')}</span>
            </button>
            <div className="flex items-center gap-1.5">
              {selected.url && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyLink(selected.url)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    <span>{translate('复制链接')}</span>
                  </button>
                  <a
                    href={selected.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] transition hover:opacity-90"
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    <span>{translate('查看原文')}</span>
                  </a>
                </>
              )}
            </div>
          </div>
        </div>

        <article className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain py-5">
          <div className="mx-auto max-w-3xl space-y-4">
            <header className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--plip-ink-muted)]">
                {selected.source && (
                  <span className="font-medium text-[var(--plip-ink-soft)]">{selected.source}</span>
                )}
                {selected.publishedAt && (
                  <span>{formatNewsTime(selected.publishedAt)}</span>
                )}
                {selected.duplicateCount > 1 && (
                  <span className="rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[11px]">
                    {translate('{count} 家媒体报道', { count: selected.duplicateCount })}
                  </span>
                )}
              </div>
              <h1 className="text-xl leading-snug font-bold tracking-tight text-[var(--plip-ink)] sm:text-2xl">
                {selected.title}
              </h1>
            </header>

            {showHero && (
              <div className="overflow-hidden rounded-xl bg-[var(--plip-surface-muted)]">
                <img
                  src={selected.urlToImage!}
                  alt=""
                  loading="lazy"
                  onError={() => markImageBroken(selected.id)}
                  className="max-h-[360px] w-full object-cover"
                />
              </div>
            )}

            {selected.description && selected.description !== selected.content && (
              <p className="border-l-2 border-[var(--plip-accent)] py-0.5 pl-3.5 text-[14px] leading-relaxed text-[var(--plip-ink-soft)]">
                {selected.description}
              </p>
            )}

            <div className="space-y-3.5 pt-1 text-[15px] leading-[1.8] text-[var(--plip-ink)]">
              {paragraphs.length > 0 ? (
                paragraphs.map((para, idx) => (
                  <p key={idx} className="whitespace-pre-wrap break-words">
                    {para}
                  </p>
                ))
              ) : (
                <p className="text-sm text-[var(--plip-ink-muted)]">
                  {translate('暂无正文内容，可点击右上角查看原文。')}
                </p>
              )}
            </div>
          </div>
        </article>
      </div>
    );
  }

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
                  className="h-8 w-36 rounded-full bg-[var(--plip-surface-muted)] pl-8 pr-7 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--plip-accent)] sm:w-52"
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
        <div className="mx-auto max-w-4xl">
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
                <div className="divide-y divide-[var(--plip-border)]/70">
                  {articles.map((article) => {
                    const showThumb = Boolean(article.urlToImage && !brokenImages[article.id]);
                    return (
                      <button
                        key={article.id}
                        type="button"
                        onClick={() => setSelected(article)}
                        className="group flex w-full cursor-pointer items-start gap-3.5 py-3.5 text-left transition hover:bg-[var(--plip-surface-hover)]/45 sm:gap-4"
                      >
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <h2 className="line-clamp-2 text-[14.5px] leading-snug font-semibold text-[var(--plip-ink)] group-hover:text-[var(--plip-accent)]">
                            {article.title}
                          </h2>
                          {article.description && (
                            <p className="line-clamp-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                              {article.description}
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
                          <img
                            src={article.urlToImage!}
                            alt=""
                            loading="lazy"
                            onError={() => markImageBroken(article.id)}
                            className="h-20 w-28 shrink-0 rounded-xl bg-[var(--plip-surface-muted)] object-cover sm:h-22 sm:w-32"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
