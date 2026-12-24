import Defuddle from 'defuddle';
import { isTauriApp } from '../native/tauriBridge';
import type { BookBlock, BookMeta, ChapterData } from '../../types/book';
import { createBookId } from '../parsers/coverGenerator';
import { pickPlayableVideo, resolveHttpUrl, type VideoSourceCandidate } from '../parsers/videoSource';

export type NewsCategory =
  | 'general'
  | 'business'
  | 'technology'
  | 'entertainment'
  | 'sports'
  | 'science'
  | 'health';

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

function canUseWebViewScraper(): boolean {
  return isTauriApp();
}

async function scrapeHtmlViaWebView(url: string): Promise<string> {
  if (!canUseWebViewScraper()) return '';
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<{ url: string; title: string; html: string }>('scrape_webpage_webview', { url });
    return result?.html || '';
  } catch {
    return '';
  }
}

async function captureLiveReaderWebView(expectedUrl?: string): Promise<{ url: string; title: string; html: string } | null> {
  if (!canUseWebViewScraper()) return null;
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
    const response = await fetch(`./api/news-article?url=${encodeURIComponent(url)}`, {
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
  if (preferWebView && canUseWebViewScraper()) {
    html = await scrapeHtmlViaWebView(url);
    usedWebView = true;
  }

  if (!html) {
    try {
      html = await fetchStaticHtml(url, signal);
    } catch (err) {
      if (!usedWebView && canUseWebViewScraper()) {
        html = await scrapeHtmlViaWebView(url);
        usedWebView = true;
      }
      if (!html) throw err;
    }
  }

  if (html && isBlockedOrInterstitialHtml(html) && !usedWebView && canUseWebViewScraper()) {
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

function isBlockedOrInterstitialHtml(html: string): boolean {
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

function imageCandidate(el: Element, baseUrl: string): string | null {
  const srcset = el.getAttribute('srcset') || el.getAttribute('data-srcset');
  if (srcset) {
    let bestUrl = '';
    let bestWidth = -1;
    for (const part of srcset.split(',')) {
      const bits = part.trim().split(/\s+/);
      const url = bits[0] || '';
      const width = bits[1]?.endsWith('w') ? Number(bits[1].slice(0, -1)) : 0;
      if (url && width >= bestWidth) {
        bestUrl = url;
        bestWidth = Number.isFinite(width) ? width : 0;
      }
    }
    const fromSrcset = resolveImageUrl(bestUrl, baseUrl);
    if (fromSrcset) return fromSrcset;
  }
  return resolveImageUrl(
    el.getAttribute('src') ||
      el.getAttribute('data-src') ||
      el.getAttribute('data-lazy-src') ||
      el.getAttribute('data-original'),
    baseUrl,
  );
}

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i',
  'kbd', 'label', 'mark', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'span', 'strong',
  'sub', 'sup', 'time', 'u', 'var', 'wbr', 'ins', 'del',
]);

function isInlineElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (
    tag === 'img' || tag === 'picture' || tag === 'video' || tag === 'svg' || tag === 'iframe' ||
    tag === 'table' || tag === 'pre' || tag === 'blockquote' || tag === 'ul' || tag === 'ol' ||
    tag === 'figure' || tag === 'figcaption' || tag === 'p' || tag === 'div' || tag === 'section' ||
    tag === 'article' || tag === 'li' || tag === 'tr' || tag === 'td' || tag === 'th' ||
    tag === 'aside' || tag === 'header' || tag === 'footer' || tag === 'nav' || tag === 'form' ||
    /^h[1-6]$/.test(tag)
  ) {
    return false;
  }
  if (INLINE_TAGS.has(tag)) return true;
  return ![...el.children].some((child) => !isInlineElement(child));
}

/** Share of the text that sits inside links. Link-only crumbs are navigation, not the article. */
function linkDensity(el: Element): number {
  const text = normalizeWhitespace(el.textContent || '');
  if (!text) return 0;
  let linked = 0;
  for (const anchor of el.querySelectorAll('a')) {
    linked += normalizeWhitespace(anchor.textContent || '').length;
  }
  return linked / text.length;
}

function isNavigationCrumb(el: Element, text: string): boolean {
  if (linkDensity(el) >= 0.75 && text.length < 80) return true;
  // Province and channel strips: "安徽|北京|重庆|..." with no sentence in them.
  const parts = text.split(/[|｜、]+/).map((part) => part.trim()).filter(Boolean);
  return parts.length >= 5 && parts.every((part) => part.length <= 8);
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

  const emitImage = (node: Element) => {
    const widthAttr = Number(node.getAttribute('width') || '0');
    const heightAttr = Number(node.getAttribute('height') || '0');
    if ((widthAttr > 0 && widthAttr < 160) || (heightAttr > 0 && heightAttr < 100)) return;
    const src = imageCandidate(node, baseUrl);
    if (!src) return;
    const imgKey = imageIdentityKey(src);
    if (seenImages.has(src) || seenImages.has(imgKey)) return;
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
  };

  const emitVideo = (node: Element) => {
    const candidates: VideoSourceCandidate[] = [];
    const own = node.getAttribute('src');
    if (own) candidates.push({ src: own, type: node.getAttribute('type') });
    for (const source of node.querySelectorAll('source')) {
      candidates.push({ src: source.getAttribute('src'), type: source.getAttribute('type') });
    }
    const picked = pickPlayableVideo(candidates, (src) => resolveHttpUrl(src, baseUrl));
    if (!picked || seenImages.has(picked.src)) return;
    seenImages.add(picked.src);
    const poster = resolveImageUrl(node.getAttribute('poster'), baseUrl);
    const figure = node.closest('figure');
    const caption = figure
      ? normalizeWhitespace(figure.querySelector('figcaption')?.textContent || '')
      : '';
    blocks.push({
      type: 'video',
      src: picked.src,
      poster: poster || undefined,
      caption: caption || undefined,
      mime: picked.mime,
    });
  };

  const emitProse = (el: Element, text: string, kind: 'paragraph' | 'quote' | 'list-item', ordered = false) => {
    if (text.length < 8 || isNavigationCrumb(el, text)) return;
    if (kind === 'quote') pushText(text, (clean) => ({ type: 'quote', text: clean }));
    else if (kind === 'list-item') pushText(text, (clean) => ({ type: 'list-item', text: clean, ordered }));
    else pushText(text, (clean) => ({ type: 'paragraph', text: clean }));
  };

  const visit = (el: Element, ordered = false) => {
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'iframe' ||
      tag === 'canvas' || tag === 'template' || tag === 'button' || tag === 'input' || tag === 'select' ||
      tag === 'textarea' || tag === 'nav' || tag === 'form' || tag === 'footer' || tag === 'figcaption'
    ) {
      return;
    }
    const role = el.getAttribute('role');
    if (role === 'navigation' || role === 'banner' || role === 'contentinfo') return;

    if (tag === 'img') {
      emitImage(el);
      return;
    }
    if (tag === 'picture') {
      const img = el.querySelector('img');
      if (img) emitImage(img);
      else {
        const source = el.querySelector('source');
        if (source) emitImage(source);
      }
      return;
    }
    if (tag === 'video') {
      emitVideo(el);
      return;
    }
    if (tag === 'pre') {
      const code = (el.textContent || '').trim();
      if (code.length >= 4) blocks.push({ type: 'code', text: code });
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      const text = normalizeWhitespace(el.textContent || '');
      if (text.length <= 160 && !isNavigationCrumb(el, text)) {
        const level = tag === 'h1' || tag === 'h2' ? 2 : 3;
        pushText(text, (clean) => ({ type: 'heading', level, text: clean }));
      }
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      for (const child of el.children) visit(child, tag === 'ol');
      return;
    }
    if (tag === 'blockquote' && el.querySelector('img, video, pre, ul, ol, table') == null) {
      emitProse(el, normalizeWhitespace(el.textContent || ''), 'quote');
      return;
    }
    if (
      tag === 'li' &&
      el.querySelector('img, video, pre, ul, ol, table') == null &&
      [...el.children].every((child) => isInlineElement(child) || child.tagName.toLowerCase() === 'p')
    ) {
      emitProse(el, normalizeWhitespace(el.textContent || ''), 'list-item', ordered);
      return;
    }

    const childNodes = [...el.childNodes];
    const hasBlock = childNodes.some((node) => node.nodeType === 1 && !isInlineElement(node as Element));
    if (!hasBlock) {
      if (tag === 'table' || tag === 'thead' || tag === 'tbody' || tag === 'tr' || tag === 'figure') return;
      const text = normalizeWhitespace(el.textContent || '');
      const kind = tag === 'li' ? 'list-item' : tag === 'blockquote' ? 'quote' : 'paragraph';
      emitProse(el, text, kind, ordered || el.parentElement?.tagName.toLowerCase() === 'ol');
      return;
    }

    let inlineText = '';
    const flush = () => {
      const text = normalizeWhitespace(inlineText);
      inlineText = '';
      if (!text) return;
      const kind = tag === 'li' ? 'list-item' : tag === 'blockquote' ? 'quote' : 'paragraph';
      emitProse(el, text, kind, ordered);
    };
    for (const child of childNodes) {
      if (child.nodeType === 3 || (child.nodeType === 1 && isInlineElement(child as Element))) {
        inlineText += ` ${child.textContent || ''}`;
        continue;
      }
      if (child.nodeType !== 1) continue;
      flush();
      visit(child as Element, ordered);
    }
    flush();
  };

  visit(root);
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

function blockText(block: BookBlock): string {
  switch (block.type) {
    case 'image':
    case 'video':
    case 'divider':
      return '';
    default:
      return block.text;
  }
}

/** Characters that sit in real sentences. Short leftovers do not cancel a real article. */
function articleScore(blocks: BookBlock[]): number {
  let substantive = 0;
  for (const block of blocks) {
    const text = blockText(block);
    if (text.length >= 40) substantive += text.length;
  }
  return substantive;
}

/**
 * A JSON-LD `articleBody` this long is the article, not a standfirst, so the
 * other two extractors stay unused.
 */
const JSON_LD_ARTICLE_CHARS = 400;

/** Below this, Defuddle found a blurb or a byline rather than the article. */
const THIN_ARTICLE_CHARS = 80;

/**
 * Smallest region that still holds the prose.
 * A page-wide walk treats every div as a paragraph and drowns the article in
 * navigation. Used only when Defuddle comes back too short to be the article.
 */
function contentRoot(doc: Document): Element | null {
  const body = doc.body;
  if (!body) return null;
  const scores = new Map<Element, number>();
  const bump = (el: Element, amount: number) => {
    let current: Element | null = el;
    while (current && current !== doc.documentElement) {
      scores.set(current, (scores.get(current) || 0) + amount);
      current = current.parentElement;
    }
  };
  for (const node of body.querySelectorAll('p, div, li, blockquote, h1, h2, h3, h4')) {
    if ([...node.children].some((child) => !isInlineElement(child))) continue;
    const text = normalizeWhitespace(node.textContent || '');
    if (text.length < 40 || linkDensity(node) >= 0.55) continue;
    bump(node, text.length);
  }
  const total = scores.get(body) || 0;
  if (total < 80) return body;
  // The tightest element that still contains every scored sentence. That is the
  // lowest common ancestor of the prose, so a footer and the article stay together
  // when both are real text, and a single div-paragraph does not hide its siblings.
  let best: Element = body;
  let bestSize = body.textContent?.length ?? 0;
  for (const [el, score] of scores) {
    if (score < total) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'p' || tag === 'li' || tag === 'blockquote' || /^h[1-6]$/.test(tag)) continue;
    const size = el.textContent?.length ?? 0;
    if (size > 0 && size < bestSize) {
      best = el;
      bestSize = size;
    }
  }
  return best;
}

/**
 * Defuddle is the extractor Obsidian Web Clipper uses, and it is better at
 * skipping an author name parked above the article.
 * Hidden-element removal is off: this document is not laid out, and computed
 * styles would treat most of it as invisible.
 */
function blocksFromDefuddle(
  doc: Document,
  baseUrl: string,
  skipTitle: string,
): { blocks: BookBlock[]; title: string; description: string } {
  const empty = { blocks: [] as BookBlock[], title: '', description: '' };
  try {
    const cloned = doc.cloneNode(true) as Document;
    const result = new Defuddle(cloned, {
      url: baseUrl,
      useAsync: false,
      markdown: false,
      removeHiddenElements: false,
    }).parse();
    const title = stripTagsToPlainText(result?.title || '');
    const description = stripTagsToPlainText(result?.description || '');
    const content = result?.content?.trim();
    if (!content) return { ...empty, title, description };
    const contentDoc = new DOMParser().parseFromString(content, 'text/html');
    if (!contentDoc.body) return { ...empty, title, description };
    return {
      blocks: domElementToBlocks(contentDoc.body, baseUrl, {
        skipTitle,
        seenImages: new Set<string>(),
      }),
      title,
      description,
    };
  } catch {
    return empty;
  }
}

/** The div walk, for articles that are not made of `<p>` tags. */
function blocksFromArticleRoot(doc: Document, baseUrl: string, skipTitle: string): BookBlock[] {
  const domDoc = doc.cloneNode(true) as Document;
  domDoc.querySelectorAll(NOISE_SELECTORS).forEach((node) => node.remove());
  const root = contentRoot(domDoc);
  if (!root) return [];
  return domElementToBlocks(root, baseUrl, { skipTitle, seenImages: new Set<string>() });
}

/**
 * JSON-LD when its body is a real article, otherwise Defuddle, and the div walk
 * only when Defuddle is too short to replace that JSON-LD body. Whatever is
 * left is compared once, so a paywall shell does not discard the only prose.
 */
function chooseArticleBlocks(
  doc: Document,
  baseUrl: string,
  skipTitle: string,
): { blocks: BookBlock[]; title: string; description: string } {
  const jsonLdBlocks = extractJsonLdArticleBody(doc, baseUrl);
  if (articleScore(jsonLdBlocks) >= JSON_LD_ARTICLE_CHARS) {
    return { blocks: jsonLdBlocks, title: '', description: '' };
  }

  const defuddle = blocksFromDefuddle(doc, baseUrl, skipTitle);
  const defuddleScore = articleScore(defuddle.blocks);
  // A shorter Defuddle result must not replace the JSON-LD body we already have.
  if (defuddleScore >= THIN_ARTICLE_CHARS && defuddleScore >= articleScore(jsonLdBlocks)) {
    return defuddle;
  }

  const walked = blocksFromArticleRoot(doc, baseUrl, skipTitle);
  let blocks = jsonLdBlocks;
  if (defuddleScore > articleScore(blocks)) blocks = defuddle.blocks;
  if (articleScore(walked) > articleScore(blocks)) blocks = walked;
  return { blocks, title: defuddle.title, description: defuddle.description };
}

/** A 10-character credit above a real paragraph is not the opening. */
function dropLeadingStubs(blocks: BookBlock[]): BookBlock[] {
  let index = 0;
  while (index < blocks.length) {
    const length = blockText(blocks[index]);
    if (length.length === 0 || length.length >= 40) break;
    const restHasBody = blocks.slice(index + 1).some((block) => blockText(block).length >= 80);
    if (!restHasBody) break;
    index += 1;
  }
  return index === 0 ? blocks : blocks.slice(index);
}

export function extractBlocksFromHtml(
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
  const chosen = chooseArticleBlocks(doc, baseUrl, knownTitle || metaTitle);

  return {
    title: metaTitle || chosen.title,
    description: metaDescription || chosen.description,
    heroImage: resolvedHero,
    blocks: dropLeadingStubs(chosen.blocks),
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
      if (!usedWebView && countBlockChars(bodyBlocks) < 280 && canUseWebViewScraper()) {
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
      // Fall back to the feed summary if upstream blocks scraping or times out.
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
  if (force && canUseWebViewScraper()) {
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
  if (!usedWebView && countBlockChars(extracted.blocks) < 280 && canUseWebViewScraper()) {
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

/** Normalize and validate an arbitrary http(s) webpage URL for bookshelf import. */
export function normalizeImportableWebUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('请输入网页链接');
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('请输入有效的网页链接');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http 或 https 网页链接');
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    throw new Error('请输入有效的网页链接');
  }
  return parsed.href;
}

/** Fetch a public webpage and build a persistent bookshelf BookMeta + ChapterData. */
export async function importWebPageAsBook(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<{ meta: BookMeta; chapters: ChapterData[] }> {
  const normalizedUrl = normalizeImportableWebUrl(rawUrl);
  const { book, chapter } = await fetchWebPageAsReaderBook(normalizedUrl, signal);
  const safeStem = (book.title || 'webpage')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
    .slice(0, 60) || 'webpage';
  const fileName = `${safeStem}.html`;
  const bookId = createBookId(normalizedUrl, Math.max(1, book.totalChars));
  const persistedChapter: ChapterData = {
    ...chapter,
    id: `${bookId}:0`,
    bookId,
  };
  const meta: BookMeta = {
    ...book,
    id: bookId,
    fileName,
    group: '默认书架',
    sourceUrl: normalizedUrl,
  };
  return { meta, chapters: [persistedChapter] };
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
