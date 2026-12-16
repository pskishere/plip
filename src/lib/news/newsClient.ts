import { isTauriApp } from '../native/tauriBridge';

export type NewsCategory =
  | 'general'
  | 'business'
  | 'technology'
  | 'entertainment'
  | 'sports'
  | 'science'
  | 'health';

export const NEWS_CATEGORIES: readonly NewsCategory[] = [
  'general',
  'technology',
  'business',
  'science',
  'health',
  'entertainment',
  'sports',
] as const;

export interface NewsArticle {
  id: string;
  title: string;
  description: string;
  content: string;
  url: string;
  urlDomain: string;
  urlToImage?: string;
  source: string;
  category: NewsCategory;
  publishedAt: string | null;
  duplicateCount: number;
}

const NEWS_API_KEY_STORAGE = 'plip:news-api-key';
const FEED_CACHE_PREFIX = 'plip:newsapi-cache:v1:';
const FEED_CACHE_TTL_MS = 15 * 60 * 1000;

const EVERYTHING_QUERIES: Record<NewsCategory, string> = {
  general: '(breaking OR politics OR world OR economy OR court OR election OR security)',
  business: '(stocks OR markets OR earnings OR "Federal Reserve" OR inflation OR economy OR business)',
  technology: '(AI OR Apple OR Google OR Microsoft OR Nvidia OR OpenAI OR cybersecurity OR software)',
  entertainment: '(film OR music OR celebrity OR streaming OR Netflix OR Disney OR awards)',
  sports: '(NFL OR NBA OR MLB OR soccer OR tennis OR "Formula 1" OR Olympics)',
  science: '(NASA OR science OR space OR climate OR research OR study)',
  health: '(health OR FDA OR CDC OR medicine OR outbreak OR disease OR vaccine)',
};

const TRACKING_PARAMS: Array<string | RegExp> = [
  /^utm_/i,
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'ref',
  'ref_src',
  'rss',
  'cmpid',
  'cid',
  'ocid',
  'smid',
  'source',
];

const BLOCKED_DOMAINS = [
  'accesswire.com',
  'businesswire.com',
  'einnews.com',
  'globenewswire.com',
  'newsfilecorp.com',
  'newswire.com',
  'openpr.com',
  'prnewswire.com',
  'prweb.com',
];

const BLOCKED_SOURCES = [
  'accesswire',
  'business wire',
  'ein news',
  'globenewswire',
  'newsfile',
  'newswire',
  'openpr',
  'pr newswire',
  'prweb',
];

const BAD_TITLE_PATTERNS = [
  /\badvertorial\b/i,
  /\badvertisement\b/i,
  /\bpaid content\b/i,
  /\bpress release\b/i,
  /\bpromoted\b/i,
  /\bsponsored\b/i,
  /\bclass action\b/i,
  /\binvestor alert\b/i,
  /\bshareholder alert\b/i,
];

const NEWS_API_TRUNCATION_PATTERN = /\s*(?:\u2026|\.\.\.)?\s*\[\+\d+\s+chars?\]\s*$/i;

const DEFAULT_NEWS_API_KEY = (
  (import.meta.env?.VITE_NEWS_API_KEY as string | undefined) || ''
).trim();

export function getSavedNewsApiKey(): string {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const saved = (window.localStorage.getItem(NEWS_API_KEY_STORAGE) || '').trim();
      if (saved) return saved;
    } catch {
      // ignore storage errors
    }
  }
  return DEFAULT_NEWS_API_KEY;
}

export function saveNewsApiKey(key: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const clean = key.trim();
    if (clean) window.localStorage.setItem(NEWS_API_KEY_STORAGE, clean);
    else window.localStorage.removeItem(NEWS_API_KEY_STORAGE);
  } catch {
    // ignore quota errors
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    });
}

export function cleanNewsText(value?: string | null): string {
  if (typeof value !== 'string') return '';
  const stripped = value
    .replace(/<\/(li|p|div|br|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(stripped)
    .replace(NEWS_API_TRUNCATION_PATTERN, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.some((rule) => (rule instanceof RegExp ? rule.test(key) : key.toLowerCase() === rule))) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function normalizeTitleFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s*[-–—|]\s*[^-–—|]{2,40}$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function stripTrailingSourceFromTitle(title: string, source: string): string {
  if (!source) return title;
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return title.replace(new RegExp(`\\s*[-–—|]\\s*${escaped}\\s*$`, 'i'), '').trim() || title;
}

function isBlockedArticle(title: string, source: string, domain: string): boolean {
  if (BAD_TITLE_PATTERNS.some((pattern) => pattern.test(title))) return true;
  const lowerSource = source.toLowerCase();
  if (lowerSource && BLOCKED_SOURCES.some((blocked) => lowerSource.includes(blocked))) return true;
  if (domain && BLOCKED_DOMAINS.some((blocked) => domain === blocked || domain.endsWith(`.${blocked}`))) {
    return true;
  }
  return false;
}

function dedupeAndSort(items: NewsArticle[]): NewsArticle[] {
  const byFingerprint = new Map<string, NewsArticle>();
  for (const item of items) {
    const fingerprint = normalizeTitleFingerprint(item.title) || item.url;
    const existing = byFingerprint.get(fingerprint);
    if (existing) {
      existing.duplicateCount += 1;
      const existingTs = existing.publishedAt ? Date.parse(existing.publishedAt) : 0;
      const candidateTs = item.publishedAt ? Date.parse(item.publishedAt) : 0;
      if (candidateTs > existingTs) {
        existing.publishedAt = item.publishedAt;
        existing.url = item.url;
        existing.source = item.source || existing.source;
        if (item.description && !existing.description) existing.description = item.description;
        if (item.content && !existing.content) existing.content = item.content;
        if (item.urlToImage && !existing.urlToImage) existing.urlToImage = item.urlToImage;
      }
      continue;
    }
    byFingerprint.set(fingerprint, { ...item });
  }
  return Array.from(byFingerprint.values()).sort((a, b) => {
    const ta = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const tb = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return tb - ta;
  });
}

export interface NewsApiArticlePayload {
  title?: string | null;
  description?: string | null;
  content?: string | null;
  url?: string | null;
  urlToImage?: string | null;
  publishedAt?: string | null;
  source?: { name?: string | null } | null;
}

export function normalizeNewsApiArticles(
  rawArticles: NewsApiArticlePayload[],
  category: NewsCategory,
): NewsArticle[] {
  const parsed: NewsArticle[] = [];
  for (const raw of rawArticles) {
    const source = cleanNewsText(raw.source?.name);
    const title = stripTrailingSourceFromTitle(cleanNewsText(raw.title), source);
    if (!title || title === '[Removed]') continue;
    const url = canonicalizeUrl(raw.url || '');
    if (!url) continue;
    const domain = extractDomain(url);
    if (isBlockedArticle(title, source, domain)) continue;
    const parsedDate = raw.publishedAt ? Date.parse(raw.publishedAt) : NaN;
    parsed.push({
      id: url,
      title,
      description: cleanNewsText(raw.description),
      content: cleanNewsText(raw.content),
      url,
      urlDomain: domain,
      urlToImage: raw.urlToImage?.trim() || undefined,
      source: source || domain,
      category,
      publishedAt: Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : null,
      duplicateCount: 1,
    });
  }
  return dedupeAndSort(parsed);
}

async function fetchNewsApiText(url: string, apiKey: string, signal?: AbortSignal): Promise<string> {
  if (isTauriApp()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string>('fetch_news_feed', { url, apiKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (!/not found|unknown command|fetch_news_feed/i.test(msg)) {
        throw err;
      }
    }
  }

  const proxyResponse = await fetch(`/api/news-feed?url=${encodeURIComponent(url)}`, {
    headers: { 'x-news-api-key': apiKey },
    signal,
  });
  const text = await proxyResponse.text();
  if (!proxyResponse.ok) {
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) throw new Error(parsed.message);
    } catch {
      // fall through
    }
    throw new Error(`HTTP ${proxyResponse.status}`);
  }
  return text;
}

export interface NewsPageResult {
  articles: NewsArticle[];
  hasMore: boolean;
}

const NEWS_PAGE_SIZE = 20;
const NEWS_MAX_PAGES = 5;

async function fetchFromNewsApi(
  url: string,
  apiKey: string,
  category: NewsCategory,
  signal?: AbortSignal,
): Promise<{ articles: NewsArticle[]; rawCount: number; totalResults: number }> {
  const text = await fetchNewsApiText(url, apiKey, signal);
  const payload = JSON.parse(text) as {
    status?: string;
    message?: string;
    totalResults?: number;
    articles?: NewsApiArticlePayload[];
  };
  if (payload.status !== 'ok') {
    throw new Error(payload.message || 'NewsAPI error');
  }
  const rawList = payload.articles ?? [];
  return {
    articles: normalizeNewsApiArticles(rawList, category),
    rawCount: rawList.length,
    totalResults: typeof payload.totalResults === 'number' ? payload.totalResults : rawList.length,
  };
}

interface CachedFeed {
  fetchedAt: number;
  articles: NewsArticle[];
}

export function readCachedCategoryNews(category: NewsCategory): NewsArticle[] | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(`${FEED_CACHE_PREFIX}${category}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedFeed;
    if (!Array.isArray(parsed.articles)) return null;
    return parsed.articles;
  } catch {
    return null;
  }
}

export function isCachedCategoryFresh(category: NewsCategory): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const raw = window.localStorage.getItem(`${FEED_CACHE_PREFIX}${category}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as CachedFeed;
    return typeof parsed.fetchedAt === 'number' && Date.now() - parsed.fetchedAt < FEED_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

export function writeCachedCategoryNews(category: NewsCategory, articles: NewsArticle[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const payload: CachedFeed = { fetchedAt: Date.now(), articles: articles.slice(0, 100) };
    window.localStorage.setItem(`${FEED_CACHE_PREFIX}${category}`, JSON.stringify(payload));
  } catch {
    // ignore quota errors
  }
}

export function mergeNewsArticles(existing: NewsArticle[], incoming: NewsArticle[]): NewsArticle[] {
  return dedupeAndSort([...existing, ...incoming]);
}

export async function fetchCategoryNews(
  category: NewsCategory,
  apiKey: string,
  signal?: AbortSignal,
  page = 1,
): Promise<NewsPageResult> {
  const key = apiKey.trim();
  if (!key) throw new Error('MISSING_NEWS_API_KEY');

  if (page === 1) {
    const topUrl = `https://newsapi.org/v2/top-headlines?country=us&category=${encodeURIComponent(category)}&pageSize=${NEWS_PAGE_SIZE}&page=1`;
    const top = await fetchFromNewsApi(topUrl, key, category, signal);
    if (top.articles.length >= 5) {
      writeCachedCategoryNews(category, top.articles);
      return { articles: top.articles, hasMore: true };
    }

    const everythingUrl = `https://newsapi.org/v2/everything?q=${encodeURIComponent(EVERYTHING_QUERIES[category])}&language=en&sortBy=publishedAt&pageSize=${NEWS_PAGE_SIZE}&page=1`;
    const extra = await fetchFromNewsApi(everythingUrl, key, category, signal);
    const merged = dedupeAndSort([...top.articles, ...extra.articles]);
    writeCachedCategoryNews(category, merged);
    return {
      articles: merged,
      hasMore: extra.rawCount >= NEWS_PAGE_SIZE && page < NEWS_MAX_PAGES,
    };
  }

  const everythingPage = Math.max(1, page - 1);
  const everythingUrl = `https://newsapi.org/v2/everything?q=${encodeURIComponent(EVERYTHING_QUERIES[category])}&language=en&sortBy=publishedAt&pageSize=${NEWS_PAGE_SIZE}&page=${everythingPage}`;
  const res = await fetchFromNewsApi(everythingUrl, key, category, signal);
  return {
    articles: res.articles,
    hasMore: res.rawCount >= NEWS_PAGE_SIZE && page < NEWS_MAX_PAGES,
  };
}

export async function searchNewsArticles(
  query: string,
  apiKey: string,
  signal?: AbortSignal,
  page = 1,
): Promise<NewsPageResult> {
  const key = apiKey.trim();
  if (!key) throw new Error('MISSING_NEWS_API_KEY');
  const clean = query.trim();
  if (!clean) return { articles: [], hasMore: false };
  const url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(clean)}&sortBy=publishedAt&pageSize=${NEWS_PAGE_SIZE}&page=${page}`;
  const res = await fetchFromNewsApi(url, key, 'general', signal);
  return {
    articles: res.articles,
    hasMore: res.rawCount >= NEWS_PAGE_SIZE && page < NEWS_MAX_PAGES,
  };
}
