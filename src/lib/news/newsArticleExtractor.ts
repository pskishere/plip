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

async function fetchArticleHtml(url: string, signal?: AbortSignal, force = false): Promise<string> {
  if (!force) {
    const cached = articleHtmlCache.get(url);
    if (cached) return cached;
  }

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

  if (html) {
    articleHtmlCache.set(url, html);
  }
  return html;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function fetchOriginalWebPageSrcDoc(url: string, signal?: AbortSignal, force = false): Promise<string> {
  const rawHtml = await fetchArticleHtml(url, signal, force);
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

function isBoilerplateLine(text: string): boolean {
  return BOILERPLATE_PATTERNS.some((re) => re.test(text));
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

function extractJsonLdArticleBody(doc: Document): string[] {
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
          const split = record.articleBody
            .split(/\n{2,}|\r\n\r\n|\n/)
            .map((part) => normalizeWhitespace(part))
            .filter((part) => part.length > 20 && !isBoilerplateLine(part));
          if (split.length > 0) return split;
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }
  return [];
}

function scoreContainer(el: Element): number {
  const paragraphs = Array.from(el.querySelectorAll('p'));
  let score = 0;
  for (const p of paragraphs) {
    const text = normalizeWhitespace(p.textContent || '');
    if (text.length >= 40) {
      score += text.length;
    }
  }
  return score;
}

function findMainContentElement(doc: Document): Element | null {
  const preferredSelectors = [
    '[itemprop="articleBody"]',
    '.RichTextArticleBody',
    '[class*="ArticleBody"]',
    '[class*="article-body"]',
    'article',
    'main',
    '[role="main"]',
    '.article-content',
    '.post-content',
    '.entry-content',
    '.story-body',
  ];

  let best: Element | null = null;
  let bestScore = 0;

  for (const selector of preferredSelectors) {
    const matches = Array.from(doc.querySelectorAll(selector));
    for (const candidate of matches) {
      const score = scoreContainer(candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
  }

  if (best && bestScore >= 240) return best;

  const containers = Array.from(doc.querySelectorAll('div, section'));
  for (const candidate of containers) {
    const score = scoreContainer(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return bestScore >= 120 ? best : doc.body;
}

function extractBlocksFromHtml(
  html: string,
  baseUrl: string,
  heroImageUrl?: string,
): { title: string; description: string; heroImage?: string; blocks: BookBlock[] } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const metaTitle =
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
    doc.querySelector('h1')?.textContent ||
    doc.title ||
    '';
  const metaDescription =
    doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
    doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
    '';
  const metaImage = resolveImageUrl(
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    baseUrl,
  );
  const resolvedHero = heroImageUrl || metaImage || undefined;

  const jsonLdParagraphs = extractJsonLdArticleBody(doc);

  doc.querySelectorAll(NOISE_SELECTORS).forEach((node) => node.remove());

  const root = findMainContentElement(doc);
  const extracted: BookBlock[] = [];
  const seenText = new Set<string>();
  const seenImages = new Set<string>();

  if (resolvedHero) {
    seenImages.add(resolvedHero);
  }

  const pushText = (text: string, factory: (clean: string) => BookBlock) => {
    const clean = normalizeWhitespace(text);
    if (!clean || clean.length < 2) return;
    if (isBoilerplateLine(clean)) return;
    const key = clean.toLowerCase();
    if (seenText.has(key)) return;
    seenText.add(key);
    extracted.push(factory(clean));
  };

  if (root) {
    const nodes = root.querySelectorAll('h2, h3, h4, p, blockquote, li, img');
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
        if (!src || seenImages.has(src)) continue;
        seenImages.add(src);
        const alt = normalizeWhitespace(node.getAttribute('alt') || '');
        extracted.push({ type: 'image', src, alt: alt || undefined });
        continue;
      }

      if (tag === 'p' && node.closest('blockquote, li')) continue;

      const text = normalizeWhitespace(node.textContent || '');
      if (!text) continue;

      if (tag === 'h2') {
        if (text.length <= 140) pushText(text, (clean) => ({ type: 'heading', level: 2, text: clean }));
      } else if (tag === 'h3' || tag === 'h4') {
        if (text.length <= 140) pushText(text, (clean) => ({ type: 'heading', level: 3, text: clean }));
      } else if (tag === 'blockquote') {
        if (text.length >= 20) pushText(text, (clean) => ({ type: 'quote', text: clean }));
      } else if (tag === 'li') {
        if (text.length >= 16) pushText(text, (clean) => ({ type: 'list-item', text: clean }));
      } else if (tag === 'p') {
        if (text.length >= 24) pushText(text, (clean) => ({ type: 'paragraph', text: clean }));
      }
    }
  }

  const domTextChars = extracted.reduce(
    (sum, block) => sum + ('text' in block ? block.text.length : 0),
    0,
  );
  const jsonLdChars = jsonLdParagraphs.reduce((sum, p) => sum + p.length, 0);

  const blocks =
    jsonLdChars > domTextChars && jsonLdParagraphs.length >= 2
      ? jsonLdParagraphs.map((text): BookBlock => ({ type: 'paragraph', text }))
      : extracted;

  return {
    title: normalizeWhitespace(metaTitle),
    description: normalizeWhitespace(metaDescription),
    heroImage: resolvedHero,
    blocks,
  };
}

function buildFallbackBlocks(article: NewsArticle): BookBlock[] {
  const blocks: BookBlock[] = [];
  if (article.description) {
    blocks.push({ type: 'quote', text: article.description });
  }
  if (article.content && article.content !== article.description) {
    const parts = article.content
      .split(/\n{2,}|\r\n\r\n/)
      .map((part) => normalizeWhitespace(part))
      .filter(Boolean);
    for (const part of parts) {
      blocks.push({ type: 'paragraph', text: part });
    }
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
      const html = await fetchArticleHtml(article.url, signal);
      bodyBlocks = extractBlocksFromHtml(html, article.url, article.urlToImage).blocks;
    } catch {
      // Fall back to NewsAPI summary/snippet if upstream blocks scraping or times out.
    }
  }

  const meaningfulTextChars = bodyBlocks.reduce(
    (sum, block) => sum + ('text' in block ? block.text.length : 0),
    0,
  );
  if (meaningfulTextChars < 180) {
    bodyBlocks = buildFallbackBlocks(article);
  }

  const finalBlocks: BookBlock[] = [];
  if (article.urlToImage) {
    finalBlocks.push({ type: 'image', src: article.urlToImage, alt: article.title });
  }

  const firstParagraphText = bodyBlocks.find((b) => b.type === 'paragraph')?.text?.toLowerCase() ?? '';
  if (
    article.description &&
    !bodyBlocks.some((b) => b.type === 'quote' && b.text === article.description) &&
    !firstParagraphText.includes(article.description.slice(0, 40).toLowerCase())
  ) {
    finalBlocks.push({ type: 'quote', text: article.description });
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
  const html = await fetchArticleHtml(normalizedUrl, signal, force);
  const extracted = extractBlocksFromHtml(html, normalizedUrl);
  let hostname = normalizedUrl;
  try {
    hostname = new URL(normalizedUrl).hostname.replace(/^www\./i, '');
  } catch {
    // ignore
  }

  const blocks: BookBlock[] = [];
  if (extracted.heroImage) {
    blocks.push({ type: 'image', src: extracted.heroImage, alt: extracted.title || hostname });
  }
  const firstParagraphText = extracted.blocks.find((b) => b.type === 'paragraph')?.text?.toLowerCase() ?? '';
  if (
    extracted.description &&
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
  const totalChars = blocks.reduce(
    (sum, block) => sum + ('text' in block ? block.text.length : 0),
    0,
  );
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
