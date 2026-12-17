import { Readability } from '@mozilla/readability';
import { isTauriApp } from '../native/tauriBridge';
import type { BookBlock, BookMeta, ChapterData } from '../../types/book';
import type { NewsArticle } from './newsClient';

const articleBlocksCache = new Map<string, BookBlock[]>();
const articleHtmlCache = new Map<string, string>();

const NOISE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'svg',
  'iframe',
  'canvas',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
  'button',
  'input',
  'select',
  'textarea',
  'template',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="complementary"]',
  '[aria-hidden="true"]',
  '.advertisement',
  '.ad-container',
  '.newsletter',
  '.related-articles',
  '.social-share',
  '.comments',
].join(',');

const BOILERPLATE_PATTERNS = [
  /^(advertisement|sponsored|promoted|subscribe|sign up|log in|sign in)$/i,
  /^read more[:\s]/i,
  /^follow us on\b/i,
  /^share this article\b/i,
  /^get the latest\b/i,
  /^copyright \u00a9/i,
  /^all rights reserved/i,
  /^click here to\b/i,
];

function canUseDesktopWebViewScraper(): boolean {
  if (!isTauriApp() || typeof navigator === 'undefined') return false;
  return !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
}

async function scrapeHtmlViaWebView(url: string): Promise<string> {
  if (!canUseDesktopWebViewScraper()) return '';
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<{ url: string; title: string; html: string }>('scrape_webpage_webview', { url });
    return result?.html || '';
  } catch {
    return '';
  }
}

async function captureLiveReaderWebView(expectedUrl?: string): Promise<{ url: string; title: string; html: string } | null> {
  if (!canUseDesktopWebViewScraper()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const captured = await invoke<{ url: string; title: string; html: string }>('capture_reader_webview_html');
    if (!captured?.html) return null;
    if (expectedUrl) {
      try {
        const expectedHost = new URL(expectedUrl).hostname.replace(/^www\./i, '').toLowerCase();
        const actualHost = new URL(captured.url).hostname.replace(/^www\./i, '').toLowerCase();
        if (expectedHost !== actualHost) return null;
      } catch {
        // ignore URL parse error
      }
    }
    return captured;
  } catch {
    return null;
  }
}

async function fetchStaticHtml(url: string, signal?: AbortSignal): Promise<string> {
  let html = '';
  if (isTauriApp()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      html = await invoke<string>('fetch_news_article', { url });
    } catch {
      // Fall back to the local dev/web proxy if the running Tauri binary hasn't registered fetch_news_article yet.
    }
  }

  if (!html) {
    const response = await fetch(`/api/news-article?url=${encodeURIComponent(url)}`, {
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    html = await response.text();
  }
  return html;
}

async function fetchArticleHtml(
  url: string,
  signal?: AbortSignal,
  force = false,
  preferWebView = false,
): Promise<{ html: string; usedWebView: boolean }> {
  if (!force) {
    const cached = articleHtmlCache.get(url);
    if (cached) return { html: cached, usedWebView: false };
  }

  let html = '';
  let usedWebView = false;
  if (preferWebView && canUseDesktopWebViewScraper()) {
    html = await scrapeHtmlViaWebView(url);
    usedWebView = true;
  }

  if (!html) {
    try {
      html = await fetchStaticHtml(url, signal);
    } catch (err) {
      if (!usedWebView && canUseDesktopWebViewScraper()) {
        html = await scrapeHtmlViaWebView(url);
        usedWebView = true;
      }
      if (!html) throw err;
    }
  }

  if (html && isBlockedOrInterstitialHtml(html) && !usedWebView && canUseDesktopWebViewScraper()) {
    const rendered = await scrapeHtmlViaWebView(url);
    usedWebView = true;
    if (rendered) {
      html = rendered;
    }
  }

  if (html) {
    articleHtmlCache.set(url, html);
  }
  return { html, usedWebView };
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function isBlockedOrInterstitialHtml(html: string): boolean {
  const sample = html.slice(0, 12000).toLowerCase();
  const hasGatePhrase =
    sample.includes('javascript is disabled') ||
    sample.includes("verify that you're not a robot") ||
    sample.includes('verify you are human') ||
    sample.includes('enable javascript and cookies to continue') ||
    sample.includes('please enable js and disable any ad blocker') ||
    sample.includes('checking if the site connection is secure') ||
    (sample.includes('<title>just a moment') && sample.includes('cloudflare'));
  if (!hasGatePhrase) return false;
  // Treat as interstitial when the document has little actual article text.
  const strippedLen = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
  return strippedLen < 1200;
}

export async function fetchOriginalWebPageSrcDoc(url: string, signal?: AbortSignal, force = false): Promise<string> {
  const { html: rawHtml } = await fetchArticleHtml(url, signal, force);
  if (isBlockedOrInterstitialHtml(rawHtml)) {
    throw new Error('INTERSTITIAL_BLOCKED');
  }
  const stripped = rawHtml.replace(
    /<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi,
    '',
  );
  const baseTag = `<base href="${escapeHtmlAttr(url)}" target="_blank">`;
  if (/<head[\s>]/i.test(stripped)) {
    return stripped.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`);
  }
  return `<!doctype html><html><head>${baseTag}</head><body>${stripped}</body></html>`;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stripTagsToPlainText(raw: string): string {
  if (!raw) return '';
  if (typeof DOMParser !== 'undefined' && /<[a-z!/]|&[a-z#0-9]+;/i.test(raw)) {
    const doc = new DOMParser().parseFromString(`<div>${raw}</div>`, 'text/html');
    return normalizeWhitespace(doc.body.textContent || '');
  }
  return normalizeWhitespace(raw.replace(/<[^>]+>/g, ' '));
}

function isBoilerplateLine(text: string): boolean {
  return BOILERPLATE_PATTERNS.some((re) => re.test(text));
}

function imageIdentityKey(url: string): string {
  try {
    const parsed = new URL(url);
    const file = parsed.pathname.split('/').pop() || parsed.pathname;
    const stem = file
      .toLowerCase()
      .replace(/\.[a-z0-9]{2,5}$/, '')
      .replace(/[-_](\d{2,4}x\d{2,4}|w\d{2,4}|h\d{2,4}|hires|large|medium|small|thumb|scaled)$/i, '');
    return stem.length >= 6 ? stem : `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function resolveImageUrl(rawSrc: string | null | undefined, baseUrl: string): string | null {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed || trimmed.startsWith('data:')) return null;
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    if (!/^https?:\/\//i.test(resolved)) return null;
    if (/(sprite|icon|logo|avatar|pixel|spacer|1x1|blank\.gif)/i.test(resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

function domElementToBlocks(
  root: Element,
  baseUrl: string,
  options: { skipTitle?: string; seenImages?: Set<string> } = {},
): BookBlock[] {
  const blocks: BookBlock[] = [];
  const seenText = new Set<string>();
  const seenImages = options.seenImages ?? new Set<string>();
  const skipTitleKey = options.skipTitle ? normalizeWhitespace(options.skipTitle).toLowerCase() : '';

  const pushText = (text: string, factory: (clean: string) => BookBlock) => {
    const clean = normalizeWhitespace(text);
    if (!clean || clean.length < 2) return;
    if (isBoilerplateLine(clean)) return;
    const key = clean.toLowerCase();
    if (skipTitleKey && key === skipTitleKey) return;
    if (seenText.has(key)) return;
    seenText.add(key);
    blocks.push(factory(clean));
  };

  const nodes = root.querySelectorAll('h1, h2, h3, h4, p, blockquote, pre, li, img');
  for (const node of nodes) {
    const tag = node.tagName.toLowerCase();

    if (tag === 'img') {
      const widthAttr = Number(node.getAttribute('width') || '0');
      const heightAttr = Number(node.getAttribute('height') || '0');
      if ((widthAttr > 0 && widthAttr < 160) || (heightAttr > 0 && heightAttr < 100)) continue;
      const src = resolveImageUrl(
        node.getAttribute('src') || node.getAttribute('data-src') || node.getAttribute('data-lazy-src'),
        baseUrl,
      );
      if (!src) continue;
      const imgKey = imageIdentityKey(src);
      if (seenImages.has(src) || seenImages.has(imgKey)) continue;
      seenImages.add(src);
      seenImages.add(imgKey);
      const figure = node.closest('figure');
      const caption = figure
        ? normalizeWhitespace(figure.querySelector('figcaption')?.textContent || '')
        : '';
      const alt = normalizeWhitespace(node.getAttribute('alt') || '');
      blocks.push({
        type: 'image',
        src,
        alt: alt || undefined,
        caption: caption || undefined,
      });
      continue;
    }

    if (tag === 'p' && node.closest('blockquote, li, figcaption, pre')) continue;
    if (tag === 'li' && node.closest('blockquote')) continue;

    if (tag === 'pre') {
      const code = (node.textContent || '').trim();
      if (code.length >= 4) {
        blocks.push({ type: 'code', text: code });
      }
      continue;
    }

    const text = normalizeWhitespace(node.textContent || '');
    if (!text) continue;

    if (tag === 'h1' || tag === 'h2') {
      if (text.length <= 160) pushText(text, (clean) => ({ type: 'heading', level: 2, text: clean }));
    } else if (tag === 'h3' || tag === 'h4') {
      if (text.length <= 160) pushText(text, (clean) => ({ type: 'heading', level: 3, text: clean }));
    } else if (tag === 'blockquote') {
      if (text.length >= 16) pushText(text, (clean) => ({ type: 'quote', text: clean }));
    } else if (tag === 'li') {
      const ordered = node.parentElement?.tagName.toLowerCase() === 'ol';
      if (text.length >= 4) pushText(text, (clean) => ({ type: 'list-item', text: clean, ordered }));
    } else if (tag === 'p') {
      if (text.length >= 16) pushText(text, (clean) => ({ type: 'paragraph', text: clean }));
    }
  }

  return blocks;
}

function htmlFragmentToBlocks(raw: string, baseUrl: string): BookBlock[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (typeof DOMParser !== 'undefined' && /<[a-z!/][^>]*>/i.test(trimmed)) {
    const doc = new DOMParser().parseFromString(`<div>${trimmed}</div>`, 'text/html');
    const structured = domElementToBlocks(doc.body, baseUrl);
    if (structured.length > 0) return structured;
    const plain = normalizeWhitespace(doc.body.textContent || '');
    return plain ? [{ type: 'paragraph', text: plain }] : [];
  }

  return trimmed
    .split(/\n{2,}|\r\n\r\n|\n/)
    .map((part) => stripTagsToPlainText(part))
    .filter((part) => part.length > 0 && !isBoilerplateLine(part))
    .map((text): BookBlock => ({ type: 'paragraph', text }));
}

function extractJsonLdArticleBody(doc: Document, baseUrl: string): BookBlock[] {
  const scripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'));
  for (const script of scripts) {
    const raw = script.textContent?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        if (Array.isArray(record['@graph'])) {
          queue.push(...record['@graph']);
        }
        if (typeof record.articleBody === 'string' && record.articleBody.trim().length > 160) {
          const blocks = htmlFragmentToBlocks(record.articleBody, baseUrl);
          if (blocks.length > 0) return blocks;
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }
  return [];
}

function countBlockChars(blocks: BookBlock[]): number {
  return blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : 0), 0);
}

function extractBlocksFromHtml(
  html: string,
  baseUrl: string,
  heroImageUrl?: string,
  knownTitle?: string,
): { title: string; description: string; heroImage?: string; blocks: BookBlock[] } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const baseEl = doc.createElement('base');
  baseEl.href = baseUrl;
  doc.head.prepend(baseEl);

  const metaTitle = stripTagsToPlainText(
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
      doc.querySelector('h1')?.textContent ||
      doc.title ||
      '',
  );
  const metaDescription = stripTagsToPlainText(
    doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
      doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
      '',
  );
  const metaImage = resolveImageUrl(
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    baseUrl,
  );
  const resolvedHero = heroImageUrl || metaImage || undefined;

  const jsonLdBlocks = extractJsonLdArticleBody(doc, baseUrl);

  let readabilityBlocks: BookBlock[] = [];
  let readabilityTitle = '';
  let readabilityExcerpt = '';
  try {
    const clonedDoc = doc.cloneNode(true) as Document;
    const parsed = new Readability(clonedDoc, { charThreshold: 120 }).parse();
    if (parsed?.content) {
      readabilityTitle = stripTagsToPlainText(parsed.title || '');
      readabilityExcerpt = stripTagsToPlainText(parsed.excerpt || '');
      const contentDoc = parser.parseFromString(parsed.content, 'text/html');
      const seenImages = new Set<string>();
      readabilityBlocks = domElementToBlocks(contentDoc.body, baseUrl, {
        skipTitle: knownTitle || readabilityTitle || metaTitle,
        seenImages,
      });
    }
  } catch {
    // Fall back to manual DOM extraction below.
  }

  let domBlocks: BookBlock[] = [];
  if (countBlockChars(readabilityBlocks) < 200) {
    doc.querySelectorAll(NOISE_SELECTORS).forEach((node) => node.remove());
    const root =
      doc.querySelector('[itemprop="articleBody"], .RichTextArticleBody, article, main, [role="main"]') ||
      doc.body;
    if (root) {
      const seenImages = new Set<string>();
      domBlocks = domElementToBlocks(root, baseUrl, {
        skipTitle: knownTitle || metaTitle,
        seenImages,
      });
    }
  }

  const candidates = [readabilityBlocks, jsonLdBlocks, domBlocks];
  candidates.sort((a, b) => countBlockChars(b) - countBlockChars(a));
  const bestBlocks = candidates[0] ?? [];

  return {
    title: readabilityTitle || metaTitle,
    description: metaDescription || readabilityExcerpt,
    heroImage: resolvedHero,
    blocks: bestBlocks,
  };
}

function buildFallbackBlocks(article: NewsArticle): BookBlock[] {
  const blocks: BookBlock[] = [];
  const cleanDesc = stripTagsToPlainText(article.description || '');
  if (cleanDesc) {
    blocks.push({ type: 'quote', text: cleanDesc });
  }
  if (article.content && stripTagsToPlainText(article.content) !== cleanDesc) {
    blocks.push(...htmlFragmentToBlocks(article.content, article.url));
  }
  return blocks;
}

export async function fetchFullNewsArticleBlocks(
  article: NewsArticle,
  signal?: AbortSignal,
): Promise<BookBlock[]> {
  const cacheKey = article.url || article.id;
  const cached = articleBlocksCache.get(cacheKey);
  if (cached && cached.length > 0) return cached;

  let bodyBlocks: BookBlock[] = [];
  if (article.url) {
    try {
      const { html, usedWebView } = await fetchArticleHtml(article.url, signal);
      if (!isBlockedOrInterstitialHtml(html)) {
        bodyBlocks = extractBlocksFromHtml(html, article.url, article.urlToImage, article.title).blocks;
      }
      // Firecrawl-style waterfall: if static HTML was an SPA shell with little text, render ONCE in hidden native WebView.
      if (!usedWebView && countBlockChars(bodyBlocks) < 280 && canUseDesktopWebViewScraper()) {
        const renderedHtml = await scrapeHtmlViaWebView(article.url);
        if (renderedHtml && !isBlockedOrInterstitialHtml(renderedHtml)) {
          articleHtmlCache.set(article.url, renderedHtml);
          const renderedBlocks = extractBlocksFromHtml(
            renderedHtml,
            article.url,
            article.urlToImage,
            article.title,
          ).blocks;
          if (countBlockChars(renderedBlocks) > countBlockChars(bodyBlocks)) {
            bodyBlocks = renderedBlocks;
          }
        }
      }
    } catch {
      // Fall back to NewsAPI summary/snippet if upstream blocks scraping or times out.
    }
  }

  if (countBlockChars(bodyBlocks) < 180) {
    bodyBlocks = buildFallbackBlocks(article);
  }

  const finalBlocks: BookBlock[] = [];
  const cleanTitle = stripTagsToPlainText(article.title || '');
  if (cleanTitle) {
    finalBlocks.push({ type: 'heading', level: 1, text: cleanTitle });
  }

  const hasLeadingArticleImage = bodyBlocks.slice(0, 2).some((b) => b.type === 'image');
  if (article.urlToImage && !hasLeadingArticleImage) {
    finalBlocks.push({ type: 'image', src: article.urlToImage, alt: cleanTitle || article.title });
  }

  const cleanDesc = stripTagsToPlainText(article.description || '');
  const firstParagraphText = bodyBlocks.find((b) => b.type === 'paragraph')?.text?.toLowerCase() ?? '';
  if (
    cleanDesc &&
    cleanDesc.toLowerCase() !== cleanTitle.toLowerCase() &&
    !bodyBlocks.some((b) => b.type === 'quote' && b.text === cleanDesc) &&
    !firstParagraphText.includes(cleanDesc.slice(0, 40).toLowerCase())
  ) {
    finalBlocks.push({ type: 'quote', text: cleanDesc });
  }

  finalBlocks.push(...bodyBlocks);

  if (finalBlocks.length > 0) {
    articleBlocksCache.set(cacheKey, finalBlocks);
  }
  return finalBlocks;
}

export async function fetchWebPageAsReaderBook(
  rawUrl: string,
  signal?: AbortSignal,
  force = false,
): Promise<{ book: BookMeta; chapter: ChapterData }> {
  const normalizedUrl = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;

  // If the user is already viewing this page in the live embedded native browser, capture its live DOM directly!
  let initialHtml = '';
  let usedWebView = false;
  let resolvedUrl = normalizedUrl;
  if (force && canUseDesktopWebViewScraper()) {
    const live = await captureLiveReaderWebView(normalizedUrl);
    if (live?.html && !isBlockedOrInterstitialHtml(live.html)) {
      initialHtml = live.html;
      resolvedUrl = live.url || normalizedUrl;
      usedWebView = true;
      articleHtmlCache.set(resolvedUrl, initialHtml);
      articleHtmlCache.set(normalizedUrl, initialHtml);
    }
  }

  if (!initialHtml) {
    const fetched = await fetchArticleHtml(normalizedUrl, signal, force, force);
    initialHtml = fetched.html;
    usedWebView = fetched.usedWebView;
  }

  let extracted = extractBlocksFromHtml(initialHtml, resolvedUrl);
  if (!usedWebView && countBlockChars(extracted.blocks) < 280 && canUseDesktopWebViewScraper()) {
    const renderedHtml = await scrapeHtmlViaWebView(resolvedUrl);
    if (renderedHtml && !isBlockedOrInterstitialHtml(renderedHtml)) {
      articleHtmlCache.set(resolvedUrl, renderedHtml);
      const renderedExtracted = extractBlocksFromHtml(renderedHtml, resolvedUrl);
      if (countBlockChars(renderedExtracted.blocks) > countBlockChars(extracted.blocks)) {
        extracted = renderedExtracted;
      }
    }
  }
  let hostname = normalizedUrl;
  try {
    hostname = new URL(normalizedUrl).hostname.replace(/^www\./i, '');
  } catch {
    // ignore
  }

  const blocks: BookBlock[] = [];
  const resolvedTitle = extracted.title || hostname;
  if (resolvedTitle) {
    blocks.push({ type: 'heading', level: 1, text: resolvedTitle });
  }
  const hasLeadingArticleImage = extracted.blocks.slice(0, 2).some((b) => b.type === 'image');
  if (extracted.heroImage && !hasLeadingArticleImage) {
    blocks.push({ type: 'image', src: extracted.heroImage, alt: resolvedTitle });
  }
  const firstParagraphText = extracted.blocks.find((b) => b.type === 'paragraph')?.text?.toLowerCase() ?? '';
  if (
    extracted.description &&
    extracted.description.toLowerCase() !== resolvedTitle.toLowerCase() &&
    !firstParagraphText.includes(extracted.description.slice(0, 40).toLowerCase())
  ) {
    blocks.push({ type: 'quote', text: extracted.description });
  }
  blocks.push(...extracted.blocks);

  const syntheticArticle: NewsArticle = {
    id: `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: extracted.title || hostname,
    description: extracted.description,
    content: '',
    url: normalizedUrl,
    urlDomain: hostname,
    urlToImage: extracted.heroImage,
    source: hostname,
    category: 'general',
    publishedAt: new Date().toISOString(),
    duplicateCount: 1,
  };

  articleBlocksCache.set(normalizedUrl, blocks);
  return buildNewsReaderBook(syntheticArticle, blocks);
}

export function buildNewsReaderBook(
  article: NewsArticle,
  blocks: BookBlock[],
): { book: BookMeta; chapter: ChapterData } {
  const bookId = `news:${article.id}`;
  const totalChars = countBlockChars(blocks);
  const sampleText = `${article.title} ${article.description}`.trim();
  const language = /[\u4e00-\u9fff]/.test(sampleText) ? 'zh' : 'en';
  const now = Date.now();

  const chapter: ChapterData = {
    id: `${bookId}:0`,
    bookId,
    index: 0,
    title: article.title,
    level: 0,
    charCount: Math.max(1, totalChars),
    blocks: blocks.length > 0 ? blocks : [{ type: 'paragraph', text: article.title }],
  };

  const book: BookMeta = {
    id: bookId,
    title: article.title,
    author: article.source || article.urlDomain || 'News',
    description: article.description || undefined,
    publisher: article.source || undefined,
    language,
    format: 'html',
    fileName: `${article.id}.html`,
    fileSize: Math.max(1, totalChars),
    coverDataUrl: article.urlToImage || undefined,
    coverTheme: 'slate',
    totalChapters: 1,
    totalChars: Math.max(1, totalChars),
    toc: [
      {
        index: 0,
        title: article.title,
        level: 0,
        charCount: Math.max(1, totalChars),
      },
    ],
    group: 'news',
    addedAt: now,
    lastReadAt: now,
    progress: {
      chapterIndex: 0,
      blockIndex: 0,
      scrollRatio: 0,
      percent: 0,
    },
    readingSeconds: 0,
    finished: false,
    sourceUrl: article.url || undefined,
  };

  return { book, chapter };
}
