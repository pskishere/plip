import Defuddle from 'defuddle';
import { translate } from '../i18n';
import { detectSourceLanguage } from '../ai/sourceLanguage';
import type { BookBlock, BookMeta, ChapterData } from '../../types/book';
import { createEphemeralBookId } from '../books/ephemeralBook';
import { createBookId, pickCoverTheme } from '../parsers/coverGenerator';
import { parseBookFile } from '../parsers';
import {
  applySiteAdapter,
  findMatchingSiteRule,
} from './siteAdapters';
import {
  domElementToBlocks,
  isBoilerplateLine,
  isInlineElement,
  linkDensity,
  normalizeWhitespace,
  resolveImageUrl,
  splitWebBlocksIntoChapters,
  stripTagsToPlainText,
} from './webBlockConverter';
import {
  canUseNativeWebView,
  captureLiveReaderWebView,
  fetchWebPageResourceNative,
  localizeWebBookAssets,
  scrapeWebPageViaWebView,
} from './webNativeBridge';
import {
  articleScore,
  blockPlainText,
  countBlockChars,
  detectBlockedOrInterstitialHtml,
  evaluateExtractionQuality,
  isBlockedOrInterstitialHtml,
  isSpaHeavyUrl,
  shouldPreferDesktopUa,
} from './webQuality';
import type {
  ExtractedWebPage,
  FetchedWebResource,
  WebCapturePagination,
  WebCaptureSnapshot,
  WebParseOptions,
} from './webTypes';

export type {
  ExtractedWebPage,
  FetchedWebResource,
  LocalizedWebAsset,
  ReaderWebViewNavState,
  SiteExtractionRule,
  WebCapturePagination,
  WebCaptureSnapshot,
  WebParseOptions,
  WebQualityReport,
} from './webTypes';
export {
  canUseNativeWebView,
  captureLiveReaderWebView,
  getReaderWebViewNavState,
  localizeWebBookAssets,
  readerWebViewGoBack,
  readerWebViewGoForward,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
} from './webNativeBridge';
export { registerSiteExtractionRule } from './siteAdapters';

export interface WebPageDocument {
  id: string;
  title: string;
  author?: string;
  description: string;
  publisher?: string;
  language?: string;
  url: string;
  urlDomain: string;
  heroImage?: string;
  source: string;
  pagination?: WebCapturePagination;
}

const PAGE_HTML_CACHE_MAX_ENTRIES = 12;
const PAGE_HTML_CACHE_TTL_MS = 10 * 60 * 1000;
const pageHtmlCache = new Map<string, { html: string; finalUrl: string; usedWebView: boolean; cachedAt: number }>();

function getCachedPageHtml(url: string) {
  const entry = pageHtmlCache.get(url);
  if (!entry) return undefined;
  if (Date.now() - entry.cachedAt > PAGE_HTML_CACHE_TTL_MS) {
    pageHtmlCache.delete(url);
    return undefined;
  }
  // Refresh LRU order.
  pageHtmlCache.delete(url);
  pageHtmlCache.set(url, entry);
  return entry;
}

function setCachedPageHtml(url: string, value: { html: string; finalUrl: string; usedWebView: boolean }) {
  pageHtmlCache.delete(url);
  pageHtmlCache.set(url, { ...value, cachedAt: Date.now() });
  while (pageHtmlCache.size > PAGE_HTML_CACHE_MAX_ENTRIES) {
    const oldest = pageHtmlCache.keys().next().value;
    if (oldest === undefined) break;
    pageHtmlCache.delete(oldest);
  }
}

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
  '[data-plip-hidden="1"]',
  '[data-plip-fixed="1"]',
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

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function fetchOriginalWebPageSrcDoc(url: string, signal?: AbortSignal, force = false): Promise<string> {
  const fetched = await fetchPageHtmlWaterfall(url, { signal, force });
  if (isBlockedOrInterstitialHtml(fetched.html)) {
    throw new Error('INTERSTITIAL_BLOCKED');
  }
  const stripped = fetched.html.replace(
    /<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi,
    '',
  );
  const baseTag = `<base href="${escapeHtmlAttr(fetched.finalUrl)}" target="_blank">`;
  if (/<head[\s>]/i.test(stripped)) {
    return stripped.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`);
  }
  return `<!doctype html><html><head>${baseTag}</head><body>${stripped}</body></html>`;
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

interface JsonLdArticleInfo {
  blocks: BookBlock[];
  title?: string;
  author?: string;
  publisher?: string;
  publishedAt?: string;
  image?: string;
}

function readJsonLdName(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizeWhitespace(value) || undefined;
  if (Array.isArray(value)) {
    const names = value.map(readJsonLdName).filter((v): v is string => Boolean(v));
    return names.length > 0 ? names.join(', ') : undefined;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.name === 'string') return normalizeWhitespace(rec.name) || undefined;
  }
  return undefined;
}

function readJsonLdImage(value: unknown, baseUrl: string): string | undefined {
  if (typeof value === 'string') return resolveImageUrl(value, baseUrl) ?? undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = readJsonLdImage(item, baseUrl);
      if (resolved) return resolved;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.url === 'string') return resolveImageUrl(rec.url, baseUrl) ?? undefined;
  }
  return undefined;
}

function extractJsonLdInfo(doc: Document, baseUrl: string): JsonLdArticleInfo {
  const info: JsonLdArticleInfo = { blocks: [] };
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
        if (!info.title && typeof record.headline === 'string') {
          info.title = stripTagsToPlainText(record.headline);
        }
        if (!info.author && record.author) {
          info.author = readJsonLdName(record.author);
        }
        if (!info.publisher && record.publisher) {
          info.publisher = readJsonLdName(record.publisher);
        }
        if (!info.publishedAt && typeof record.datePublished === 'string') {
          info.publishedAt = record.datePublished.trim();
        }
        if (!info.image && record.image) {
          info.image = readJsonLdImage(record.image, baseUrl);
        }
        if (info.blocks.length === 0 && typeof record.articleBody === 'string' && record.articleBody.trim().length > 160) {
          const blocks = htmlFragmentToBlocks(record.articleBody, baseUrl);
          if (blocks.length > 0) info.blocks = blocks;
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }
  return info;
}

const JSON_LD_ARTICLE_CHARS = 400;
const THIN_ARTICLE_CHARS = 80;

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

function preCleanDocument(doc: Document): void {
  // Remove layout-verified hidden & fixed overlay elements stamped by the live WebView collector.
  doc.querySelectorAll('[data-plip-hidden="1"], [data-plip-fixed="1"]').forEach((node) => {
    if (node.getAttribute('data-plip-picked') === '1') return;
    if (node.id === 'js_content') return;
    const testId = node.getAttribute('data-testid');
    if (testId === 'twitterArticleReadView' || testId === 'twitterArticleRichTextView' || testId === 'tweet') return;
    if (node.classList.contains('x-article-body')) return;
    if (node.querySelector('math, .katex-mathml, [data-latex], [data-tex], [data-plip-picked="1"], [data-testid="twitterArticleRichTextView"], .x-article-body, article[data-testid="tweet"]')) return;
    node.remove();
  });

  // Unwrap <noscript> image fallbacks in static HTTP documents.
  doc.querySelectorAll('noscript').forEach((ns) => {
    const raw = ns.textContent || '';
    if (/<img\b/i.test(raw) && raw.length < 24000) {
      const wrapper = doc.createElement('div');
      wrapper.innerHTML = raw;
      ns.replaceWith(wrapper);
    }
  });
}

function blocksFromDefuddle(
  doc: Document,
  baseUrl: string,
  skipTitle: string,
  contentSelector?: string,
): {
  blocks: BookBlock[];
  title: string;
  description: string;
  author: string;
  site: string;
  published: string;
  language: string;
  image?: string;
  extractorType?: string;
} {
  const empty = {
    blocks: [] as BookBlock[],
    title: '',
    description: '',
    author: '',
    site: '',
    published: '',
    language: '',
    image: undefined as string | undefined,
    extractorType: undefined as string | undefined,
  };
  try {
    const cloned = doc.cloneNode(true) as Document;
    const result = new Defuddle(cloned, {
      url: baseUrl,
      useAsync: false,
      markdown: false,
      removeHiddenElements: false,
      contentSelector: contentSelector || undefined,
    }).parse();
    const title = stripTagsToPlainText(result?.title || '');
    const description = stripTagsToPlainText(result?.description || '');
    const author = stripTagsToPlainText(result?.author || '');
    const site = stripTagsToPlainText(result?.site || '');
    const published = stripTagsToPlainText(result?.published || '');
    const language = (result?.language || '').trim();
    const image = resolveImageUrl(result?.image, baseUrl) ?? undefined;
    const content = result?.content?.trim();
    if (!content) {
      return { ...empty, title, description, author, site, published, language, image, extractorType: result?.extractorType };
    }
    const contentDoc = new DOMParser().parseFromString(content, 'text/html');
    if (!contentDoc.body) {
      return { ...empty, title, description, author, site, published, language, image, extractorType: result?.extractorType };
    }
    return {
      blocks: domElementToBlocks(contentDoc.body, baseUrl, {
        skipTitle,
        seenImages: new Set<string>(),
      }),
      title,
      description,
      author,
      site,
      published,
      language,
      image,
      extractorType: result?.extractorType,
    };
  } catch {
    return empty;
  }
}

function blocksFromArticleRoot(doc: Document, baseUrl: string, skipTitle: string): BookBlock[] {
  const domDoc = doc.cloneNode(true) as Document;
  domDoc.querySelectorAll(NOISE_SELECTORS).forEach((node) => node.remove());
  const root = contentRoot(domDoc);
  if (!root) return [];
  return domElementToBlocks(root, baseUrl, { skipTitle, seenImages: new Set<string>() });
}

function dropLeadingStubs(blocks: BookBlock[]): BookBlock[] {
  let index = 0;
  while (index < blocks.length) {
    const text = blockPlainText(blocks[index]!);
    if (text.length === 0 || text.length >= 40) break;
    const restHasBody = blocks.slice(index + 1).some((block) => blockPlainText(block).length >= 80);
    if (!restHasBody) break;
    index += 1;
  }
  return index === 0 ? blocks : blocks.slice(index);
}

function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return rawUrl;
  }
}

function extractWebPageFromHtml(
  html: string,
  baseUrl: string,
  options?: {
    heroImageUrl?: string;
    knownTitle?: string;
    pickedSelector?: string;
    selectedHtml?: string;
    selectionOnly?: boolean;
    canonicalUrl?: string;
    langHint?: string;
    pagination?: WebCapturePagination;
    usedWebView?: boolean;
  },
): ExtractedWebPage {
  const hostname = extractHostname(baseUrl);
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const baseEl = doc.createElement('base');
  baseEl.href = baseUrl;
  doc.head.prepend(baseEl);

  const jsonLd = extractJsonLdInfo(doc, baseUrl);
  const metaTitle = stripTagsToPlainText(
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
      doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content') ||
      doc.querySelector('h1')?.textContent ||
      doc.title ||
      '',
  );
  const metaDescription = stripTagsToPlainText(
    doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
      doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
      '',
  );
  const metaAuthor = stripTagsToPlainText(
    doc.querySelector('meta[name="author"]')?.getAttribute('content') ||
      doc.querySelector('meta[property="article:author"]')?.getAttribute('content') ||
      '',
  );
  const metaSite = stripTagsToPlainText(
    doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || '',
  );
  const metaImage = resolveImageUrl(
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content') ||
      doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content'),
    baseUrl,
  );
  const canonicalUrl =
    options?.canonicalUrl ||
    doc.querySelector('link[rel="canonical"]')?.getAttribute('href') ||
    undefined;
  const htmlLang = options?.langHint || doc.documentElement.getAttribute('lang') || undefined;

  // Mode 1: Selection-only clipping from live WebView.
  if (options?.selectionOnly && options.selectedHtml) {
    const selBlocks = htmlFragmentToBlocks(options.selectedHtml, baseUrl);
    if (selBlocks.length > 0) {
      return {
        title: options.knownTitle || metaTitle || hostname,
        author: metaAuthor || jsonLd.author || hostname,
        publisher: metaSite || jsonLd.publisher || hostname,
        description: metaDescription,
        publishedAt: jsonLd.publishedAt,
        language: htmlLang,
        canonicalUrl,
        heroImage: options.heroImageUrl || metaImage || jsonLd.image,
        blocks: selBlocks,
        pagination: options.pagination,
        extractorUsed: 'selection',
        usedWebView: Boolean(options.usedWebView),
        hasSelection: true,
      };
    }
  }

  preCleanDocument(doc);

  // Mode 2: Explicit visually picked element from the live WebView Element Picker.
  const pickedNode =
    doc.querySelector('[data-plip-picked="1"]') ||
    (options?.pickedSelector ? (() => {
      try { return doc.querySelector(options.pickedSelector!); } catch { return null; }
    })() : null);
  if (pickedNode) {
    const pickedBlocks = domElementToBlocks(pickedNode, baseUrl, {
      skipTitle: options?.knownTitle || metaTitle,
      seenImages: new Set<string>(),
    });
    if (pickedBlocks.length > 0) {
      return {
        title: options?.knownTitle || metaTitle || jsonLd.title || hostname,
        author: metaAuthor || jsonLd.author || hostname,
        publisher: metaSite || jsonLd.publisher || hostname,
        description: metaDescription,
        publishedAt: jsonLd.publishedAt,
        language: htmlLang,
        canonicalUrl,
        heroImage: options?.heroImageUrl || metaImage || jsonLd.image,
        blocks: pickedBlocks,
        pagination: options?.pagination,
        extractorUsed: 'element-picker',
        usedWebView: Boolean(options?.usedWebView),
        hasSelection: Boolean(options?.selectedHtml),
      };
    }
  }

  // Mode 3: Built-in or custom site adapter (WeChat, Zhihu, Juejin, Sspai, Yuque, Feishu, etc.).
  const adapter = applySiteAdapter(doc, baseUrl);
  const skipTitle = options?.knownTitle || adapter?.title || metaTitle;
  const adapterBlocks = adapter?.contentRoot
    ? domElementToBlocks(adapter.contentRoot, baseUrl, { skipTitle, seenImages: new Set<string>() })
    : [];
  const adapterScore = articleScore(adapterBlocks);

  // Run Defuddle (now benefiting from layout-cleaned DOM & hydrated natural image dimensions).
  const defuddle = blocksFromDefuddle(doc, baseUrl, skipTitle);
  const defuddleScore = articleScore(defuddle.blocks);
  const jsonLdScore = articleScore(jsonLd.blocks);

  let chosenBlocks: BookBlock[] = [];
  let extractorUsed = 'defuddle';

  if (adapterBlocks.length > 0 && (adapterScore >= THIN_ARTICLE_CHARS || adapterBlocks.some((b) => b.type === 'image'))) {
    // Prefer dedicated site adapter whenever it captures at least 75% of Defuddle's score
    // (avoids Defuddle grabbing sidebars/related recommendations on Chinese platforms).
    if (adapterScore >= defuddleScore * 0.75) {
      chosenBlocks = adapterBlocks;
      extractorUsed = `adapter:${adapter!.ruleId}`;
    } else {
      chosenBlocks = defuddle.blocks;
      extractorUsed = defuddle.extractorType ? `defuddle:${defuddle.extractorType}` : 'defuddle';
    }
  } else if (jsonLdScore >= JSON_LD_ARTICLE_CHARS && jsonLdScore > defuddleScore * 1.25) {
    chosenBlocks = jsonLd.blocks;
    extractorUsed = 'json-ld';
  } else if (defuddleScore >= THIN_ARTICLE_CHARS && defuddleScore >= jsonLdScore) {
    chosenBlocks = defuddle.blocks;
    extractorUsed = defuddle.extractorType ? `defuddle:${defuddle.extractorType}` : 'defuddle';
  } else {
    const walked = blocksFromArticleRoot(doc, baseUrl, skipTitle);
    const walkedScore = articleScore(walked);
    chosenBlocks = jsonLd.blocks;
    extractorUsed = 'json-ld';
    if (defuddleScore > articleScore(chosenBlocks)) {
      chosenBlocks = defuddle.blocks;
      extractorUsed = 'defuddle';
    }
    if (adapterScore > articleScore(chosenBlocks)) {
      chosenBlocks = adapterBlocks;
      extractorUsed = `adapter:${adapter!.ruleId}`;
    }
    if (walkedScore > articleScore(chosenBlocks)) {
      chosenBlocks = walked;
      extractorUsed = 'content-root';
    }
  }

  const resolvedTitle =
    adapter?.title ||
    (defuddle.extractorType === 'xarticle' && defuddle.title ? defuddle.title : '') ||
    metaTitle ||
    defuddle.title ||
    jsonLd.title ||
    hostname;
  const resolvedAuthor =
    adapter?.author ||
    defuddle.author ||
    metaAuthor ||
    jsonLd.author ||
    adapter?.siteName ||
    defuddle.site ||
    metaSite ||
    hostname;
  const resolvedPublisher =
    adapter?.siteName ||
    defuddle.site ||
    metaSite ||
    jsonLd.publisher ||
    hostname;
  const resolvedHero =
    options?.heroImageUrl ||
    metaImage ||
    defuddle.image ||
    jsonLd.image ||
    undefined;

  return {
    title: resolvedTitle,
    author: resolvedAuthor,
    publisher: resolvedPublisher,
    description: metaDescription || defuddle.description,
    publishedAt: adapter?.publishedAt || defuddle.published || jsonLd.publishedAt,
    language: defuddle.language || htmlLang,
    canonicalUrl,
    heroImage: resolvedHero,
    blocks: dropLeadingStubs(chosenBlocks),
    pagination: options?.pagination,
    extractorUsed,
    usedWebView: Boolean(options?.usedWebView),
    hasSelection: Boolean(options?.selectedHtml),
  };
}

async function fetchPageHtmlWaterfall(
  rawUrl: string,
  options?: WebParseOptions,
): Promise<{
  html: string;
  finalUrl: string;
  usedWebView: boolean;
  snapshot?: WebCaptureSnapshot;
  resource?: FetchedWebResource;
}> {
  const normalizedUrl = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
  const siteRule = findMatchingSiteRule(normalizedUrl);
  const desktopMode = options?.desktopMode ?? siteRule?.preferDesktopUa ?? shouldPreferDesktopUa(normalizedUrl);

  if (options?.snapshot?.html) {
    return {
      html: options.snapshot.html,
      finalUrl: options.snapshot.url || normalizedUrl,
      usedWebView: true,
      snapshot: options.snapshot,
    };
  }

  // Tier 3 (Live WebView): If user is actively viewing/interacting with the embedded browser, capture live DOM first.
  if ((options?.preferLiveWebView || options?.force) && canUseNativeWebView()) {
    const live = await captureLiveReaderWebView({
      expectedUrl: normalizedUrl,
      allowCrossHost: options?.allowCrossHostLiveCapture ?? Boolean(options?.pickedSelector || options?.selectionOnly),
      pickedSelector: options?.pickedSelector,
    });
    if (live?.html) {
      const liveGate = detectBlockedOrInterstitialHtml(live.html);
      const hasLiveArticleMarkup =
        /<article\b/i.test(live.html) ||
        live.html.includes('x-article-body') ||
        live.html.includes('twitterArticleRichTextView') ||
        live.html.includes('data-testid="tweet"');
      // When the user explicitly extracts from their visible live WebView, don't discard a
      // rendered page just because a sidebar carries "Sign in to X" / login prompts.
      const allowLiveSnapshot =
        !liveGate.blocked ||
        (Boolean(options?.preferLiveWebView) && liveGate.reason === 'login_wall' && hasLiveArticleMarkup);
      if (allowLiveSnapshot) {
        const resolvedUrl = live.url || normalizedUrl;
        setCachedPageHtml(resolvedUrl, { html: live.html, finalUrl: resolvedUrl, usedWebView: true });
        if (normalizedUrl !== resolvedUrl) {
          setCachedPageHtml(normalizedUrl, { html: live.html, finalUrl: resolvedUrl, usedWebView: true });
        }
        return { html: live.html, finalUrl: resolvedUrl, usedWebView: true, snapshot: live };
      }
    }
  }

  if (!options?.force && !options?.preferWebView) {
    const cached = getCachedPageHtml(normalizedUrl);
    if (cached) {
      return { html: cached.html, finalUrl: cached.finalUrl, usedWebView: cached.usedWebView };
    }
  }

  // Tier 2 shortcut when site rule explicitly demands WebView (e.g. Notion/Feishu/Yuque).
  if ((options?.preferWebView || siteRule?.preferWebView) && canUseNativeWebView()) {
    const scraped = await scrapeWebPageViaWebView(normalizedUrl, desktopMode);
    if (scraped?.html) {
      const resolvedUrl = scraped.url || normalizedUrl;
      setCachedPageHtml(resolvedUrl, { html: scraped.html, finalUrl: resolvedUrl, usedWebView: true });
      return { html: scraped.html, finalUrl: resolvedUrl, usedWebView: true, snapshot: scraped };
    }
  }

  // Tier 0: Fast hardened HTTP fetch.
  let resource: FetchedWebResource | undefined;
  let html = '';
  let finalUrl = normalizedUrl;
  let usedWebView = false;
  let snapshot: WebCaptureSnapshot | undefined;

  try {
    resource = await fetchWebPageResourceNative(normalizedUrl, options?.signal);
    finalUrl = resource.url || normalizedUrl;
    if (resource.binaryBase64) {
      return { html: '', finalUrl, usedWebView: false, resource };
    }
    html = resource.html;
  } catch (err) {
    if (canUseNativeWebView()) {
      const scraped = await scrapeWebPageViaWebView(normalizedUrl, desktopMode);
      if (scraped?.html) {
        html = scraped.html;
        finalUrl = scraped.url || normalizedUrl;
        usedWebView = true;
        snapshot = scraped;
      }
    }
    if (!html) throw err;
  }

  // Escalate blocked/interstitial HTTP responses to offscreen WebView.
  if (html && detectBlockedOrInterstitialHtml(html).blocked && !usedWebView && canUseNativeWebView()) {
    const scraped = await scrapeWebPageViaWebView(finalUrl, desktopMode);
    if (scraped?.html) {
      html = scraped.html;
      finalUrl = scraped.url || finalUrl;
      usedWebView = true;
      snapshot = scraped;
    }
  }

  if (html) {
    setCachedPageHtml(normalizedUrl, { html, finalUrl, usedWebView });
    if (finalUrl !== normalizedUrl) {
      setCachedPageHtml(finalUrl, { html, finalUrl, usedWebView });
    }
  }
  return { html, finalUrl, usedWebView, snapshot, resource };
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function tryParseDirectDocumentResource(
  resource: FetchedWebResource,
): Promise<{ meta: BookMeta; chapters: ChapterData[] } | null> {
  const mime = (resource.contentType || '').toLowerCase();
  const urlPath = (() => {
    try { return new URL(resource.url).pathname.toLowerCase(); } catch { return ''; }
  })();

  let file: File | null = null;
  if (resource.binaryBase64) {
    const ext =
      mime === 'application/pdf' || urlPath.endsWith('.pdf') ? '.pdf' :
      mime === 'application/epub+zip' || urlPath.endsWith('.epub') ? '.epub' :
      mime.includes('wordprocessingml') || urlPath.endsWith('.docx') ? '.docx' :
      mime.includes('rtf') || urlPath.endsWith('.rtf') ? '.rtf' : '';
    if (!ext) return null;
    const rawName = resource.fileName || `document${ext}`;
    const fileName = rawName.toLowerCase().endsWith(ext) ? rawName : `${rawName}${ext}`;
    file = new File([base64ToBytes(resource.binaryBase64)], fileName, { type: mime });
  } else if (
    (mime === 'text/markdown' || mime === 'text/x-markdown' || urlPath.endsWith('.md') || urlPath.endsWith('.markdown')) &&
    resource.html.trim().length > 0
  ) {
    const rawName = resource.fileName || 'article.md';
    const fileName = /\.m(?:d|arkdown)$/i.test(rawName) ? rawName : `${rawName}.md`;
    file = new File([resource.html], fileName, { type: 'text/markdown' });
  } else if (mime === 'text/plain' && urlPath.endsWith('.txt') && resource.html.trim().length > 0) {
    const rawName = resource.fileName || 'document.txt';
    const fileName = rawName.toLowerCase().endsWith('.txt') ? rawName : `${rawName}.txt`;
    file = new File([resource.html], fileName, { type: 'text/plain' });
  }

  if (!file) return null;
  const parsed = await parseBookFile(file);
  return {
    meta: { ...parsed.meta, sourceUrl: resource.url },
    chapters: parsed.chapters,
  };
}

function assembleArticleBlocks(extracted: ExtractedWebPage): BookBlock[] {
  const blocks: BookBlock[] = [];
  if (extracted.title) {
    blocks.push({ type: 'heading', level: 1, text: extracted.title });
  }
  const hasLeadingArticleImage = extracted.blocks.slice(0, 2).some((b) => b.type === 'image');
  if (extracted.heroImage && !hasLeadingArticleImage) {
    blocks.push({ type: 'image', src: extracted.heroImage, alt: extracted.title });
  }
  const firstParagraphText = extracted.blocks.find((b) => b.type === 'paragraph')?.text?.toLowerCase() ?? '';
  if (
    extracted.description &&
    extracted.description.toLowerCase() !== extracted.title.toLowerCase() &&
    !firstParagraphText.includes(extracted.description.slice(0, 40).toLowerCase())
  ) {
    blocks.push({ type: 'quote', text: extracted.description });
  }
  blocks.push(...extracted.blocks);
  return blocks;
}

/**
 * Download remote images referenced by web chapters & cover into Plip's
 * `plipasset://{bookId}/...` local store (bypassing anti-hotlink Referer checks,
 * enabling offline reading + automatic Cloud Sync page-packs).
 */
async function localizeWebBookImages(
  bookId: string,
  pageUrl: string,
  chapters: ChapterData[],
  coverUrl?: string,
  useWebviewCookies = true,
): Promise<{ chapters: ChapterData[]; coverDataUrl?: string }> {
  const remoteUrls: string[] = [];
  if (coverUrl && /^https?:\/\//i.test(coverUrl)) {
    remoteUrls.push(coverUrl);
  }
  for (const chapter of chapters) {
    for (const block of chapter.blocks) {
      if (block.type === 'image' && /^https?:\/\//i.test(block.src)) {
        remoteUrls.push(block.src);
      }
    }
  }
  if (remoteUrls.length === 0) {
    return { chapters, coverDataUrl: coverUrl };
  }

  const localized = await localizeWebBookAssets(bookId, pageUrl, remoteUrls, useWebviewCookies);
  if (localized.length === 0) {
    return { chapters, coverDataUrl: coverUrl };
  }
  const byUrl = new Map(localized.map((item) => [item.originalUrl, item]));
  const nextChapters = chapters.map((chapter) => ({
    ...chapter,
    blocks: chapter.blocks.map((block) => {
      if (block.type !== 'image') return block;
      const hit = byUrl.get(block.src);
      if (!hit) return block;
      return {
        ...block,
        src: hit.assetUrl,
        width: hit.width ?? block.width,
        height: hit.height ?? block.height,
      };
    }),
  }));
  const localizedCover = coverUrl ? byUrl.get(coverUrl)?.assetUrl ?? coverUrl : undefined;
  return { chapters: nextChapters, coverDataUrl: localizedCover };
}

async function fetchAndExtractWebPage(
  rawUrl: string,
  options?: WebParseOptions,
): Promise<{
  finalUrl: string;
  extracted: ExtractedWebPage;
  directDocument?: { meta: BookMeta; chapters: ChapterData[] };
}> {
  const normalizedUrl = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
  const fetched = await fetchPageHtmlWaterfall(normalizedUrl, options);

  if (fetched.resource) {
    const direct = await tryParseDirectDocumentResource(fetched.resource);
    if (direct) {
      return {
        finalUrl: fetched.finalUrl,
        extracted: {
          title: direct.meta.title,
          author: direct.meta.author,
          publisher: direct.meta.publisher || extractHostname(fetched.finalUrl),
          description: direct.meta.description || '',
          language: typeof direct.meta.language === 'string' ? direct.meta.language : undefined,
          blocks: direct.chapters[0]?.blocks ?? [],
          extractorUsed: `direct:${direct.meta.format}`,
          usedWebView: false,
        },
        directDocument: direct,
      };
    }
  }

  let extracted = extractWebPageFromHtml(fetched.html, fetched.finalUrl, {
    pickedSelector: options?.pickedSelector || fetched.snapshot?.pickedSelector,
    selectedHtml: fetched.snapshot?.selectedHtml,
    selectionOnly: options?.selectionOnly,
    canonicalUrl: fetched.snapshot?.canonicalUrl,
    langHint: fetched.snapshot?.lang,
    pagination: fetched.snapshot?.pagination,
    usedWebView: fetched.usedWebView,
  });

  // Tier 1 -> Tier 2 Quality Gate: escalate thin/SPA/unhydrated static pages to offscreen native WebView.
  if (!fetched.usedWebView && !options?.selectionOnly && canUseNativeWebView()) {
    const quality = evaluateExtractionQuality(fetched.html, extracted.blocks, fetched.finalUrl);
    if (quality.needsWebView || isSpaHeavyUrl(fetched.finalUrl)) {
      const desktopMode = options?.desktopMode ?? shouldPreferDesktopUa(fetched.finalUrl);
      const rendered = await scrapeWebPageViaWebView(fetched.finalUrl, desktopMode);
      if (rendered?.html && !isBlockedOrInterstitialHtml(rendered.html)) {
        const renderedUrl = rendered.url || fetched.finalUrl;
        setCachedPageHtml(renderedUrl, { html: rendered.html, finalUrl: renderedUrl, usedWebView: true });
        const renderedExtracted = extractWebPageFromHtml(rendered.html, renderedUrl, {
          canonicalUrl: rendered.canonicalUrl,
          langHint: rendered.lang,
          pagination: rendered.pagination,
          usedWebView: true,
        });
        if (
          articleScore(renderedExtracted.blocks) > articleScore(extracted.blocks) ||
          (countBlockChars(renderedExtracted.blocks) > countBlockChars(extracted.blocks) * 1.15)
        ) {
          extracted = renderedExtracted;
          return { finalUrl: renderedUrl, extracted };
        }
      }
    }
  }

  return { finalUrl: fetched.finalUrl, extracted };
}

export async function fetchWebPageAsReaderBook(
  rawUrl: string,
  signal?: AbortSignal,
  force = false,
  extraOptions?: Omit<WebParseOptions, 'signal' | 'force'>,
): Promise<{
  book: BookMeta;
  chapter: ChapterData;
  chapters: ChapterData[];
  extracted: ExtractedWebPage;
}> {
  const { finalUrl, extracted, directDocument } = await fetchAndExtractWebPage(rawUrl, {
    ...extraOptions,
    signal,
    force,
    preferLiveWebView: extraOptions?.preferLiveWebView ?? force,
  });

  if (directDocument) {
    return {
      book: directDocument.meta,
      chapter: directDocument.chapters[0]!,
      chapters: directDocument.chapters,
      extracted,
    };
  }

  const hostname = extractHostname(finalUrl);
  const blocks = assembleArticleBlocks(extracted);
  const sampleText = `${extracted.title} ${extracted.description} ${blocks.slice(0, 6).map(blockPlainText).join(' ')}`.slice(0, 1200);
  const detectedLanguage = await detectSourceLanguage(extracted.language, sampleText).catch(() => undefined);

  const pageDoc: WebPageDocument = {
    id: `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: extracted.title || hostname,
    author: extracted.author || hostname,
    description: extracted.description,
    publisher: extracted.publisher || hostname,
    language: detectedLanguage || (/[\u4e00-\u9fff]/.test(sampleText) ? 'zh' : 'en'),
    url: finalUrl,
    urlDomain: hostname,
    heroImage: extracted.heroImage,
    source: extracted.publisher || hostname,
    pagination: extracted.pagination,
  };

  const built = buildWebPageReaderBook(pageDoc, blocks);
  return { ...built, extracted };
}

/**
 * Build a Plip reader book directly from an already-captured live DOM snapshot
 * (used by browser extensions and embedded live captures without re-fetching).
 */
export async function buildReaderBookFromWebSnapshot(
  snapshot: WebCaptureSnapshot,
  options?: {
    selectionOnly?: boolean;
    pickedSelector?: string;
    knownTitle?: string;
    /** Optional deterministic book ID so annotations/bookmarks/translations persist across revisits. */
    bookId?: string;
  },
): Promise<{
  book: BookMeta;
  chapter: ChapterData;
  chapters: ChapterData[];
  extracted: ExtractedWebPage;
}> {
  const finalUrl = snapshot.url?.trim() || 'https://plip.local/article';
  const extracted = extractWebPageFromHtml(snapshot.html, finalUrl, {
    knownTitle: options?.knownTitle || snapshot.title || undefined,
    pickedSelector: options?.pickedSelector || snapshot.pickedSelector,
    selectedHtml: snapshot.selectedHtml,
    selectionOnly: options?.selectionOnly,
    canonicalUrl: snapshot.canonicalUrl,
    langHint: snapshot.lang,
    pagination: snapshot.pagination,
    usedWebView: true,
  });

  const hostname = extractHostname(finalUrl);
  const blocks = assembleArticleBlocks(extracted);
  const sampleText = `${extracted.title} ${extracted.description} ${blocks.slice(0, 6).map(blockPlainText).join(' ')}`.slice(0, 1200);
  const detectedLanguage = await detectSourceLanguage(extracted.language, sampleText).catch(() => undefined);

  const pageDoc: WebPageDocument = {
    id: `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: extracted.title || snapshot.title || hostname,
    author: extracted.author || hostname,
    description: extracted.description,
    publisher: extracted.publisher || hostname,
    language: detectedLanguage || (/[\u4e00-\u9fff]/.test(sampleText) ? 'zh' : 'en'),
    url: finalUrl,
    urlDomain: hostname,
    heroImage: extracted.heroImage,
    source: extracted.publisher || hostname,
    pagination: extracted.pagination,
  };

  const built = buildWebPageReaderBook(pageDoc, blocks, options?.bookId);
  return { ...built, extracted };
}

/** Normalize and validate an arbitrary http(s) webpage URL for bookshelf import. */
export function normalizeImportableWebUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error(translate('请输入网页链接'));
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(translate('请输入有效的网页链接'));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(translate('仅支持 http 或 https 网页链接'));
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    throw new Error(translate('请输入有效的网页链接'));
  }
  return parsed.href;
}

/** True when a URL points directly to a downloadable ebook/document rather than an HTML page. */
export function isDirectDocumentUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(/^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`);
    return /\.(?:pdf|epub|md|markdown|txt|mobi|azw3?|fb2|cbz|cbr|docx|rtf)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Create a lightweight in-memory staging book so the reader can open the live
 * original webpage first, wait for JS/cookies/rendering to settle, and then
 * extract & persist the real article to the bookshelf.
 */
export function createPendingWebImportBook(
  rawUrl: string,
): { book: BookMeta; chapters: ChapterData[]; normalizedUrl: string } {
  const normalizedUrl = normalizeImportableWebUrl(rawUrl);
  const hostname = extractHostname(normalizedUrl);
  const pageDoc: WebPageDocument = {
    id: `web-import-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: hostname,
    author: hostname,
    description: '',
    publisher: hostname,
    url: normalizedUrl,
    urlDomain: hostname,
    source: hostname,
  };
  const built = buildWebPageReaderBook(pageDoc, [
    { type: 'paragraph', text: translate('正在加载原网页，加载完成后将自动提取正文…') },
  ]);
  return {
    book: { ...built.book, totalChars: 0 },
    chapters: built.chapters,
    normalizedUrl,
  };
}

export interface LiveWebCaptureReadiness {
  blocked: boolean;
  blockReason?: 'captcha' | 'js_required' | 'login_wall' | 'spa_shell';
  substantiveChars: number;
  totalChars: number;
  imageCount: number;
  ready: boolean;
  acceptableIfSettled: boolean;
}

/** Evaluate whether a live native WebView DOM snapshot is hydrated and ready for auto-extraction. */
export function inspectLiveWebCaptureReadiness(
  snapshot: WebCaptureSnapshot,
  fallbackUrl: string,
): LiveWebCaptureReadiness {
  const gate = detectBlockedOrInterstitialHtml(snapshot.html);
  if (gate.blocked) {
    return {
      blocked: true,
      blockReason: gate.reason,
      substantiveChars: 0,
      totalChars: 0,
      imageCount: 0,
      ready: false,
      acceptableIfSettled: false,
    };
  }
  const targetUrl = snapshot.url || fallbackUrl;
  const extracted = extractWebPageFromHtml(snapshot.html, targetUrl, {
    canonicalUrl: snapshot.canonicalUrl,
    langHint: snapshot.lang,
    pagination: snapshot.pagination,
    usedWebView: true,
  });
  // On X/Twitter article pages (`og:type="article"`), wait briefly if the page only rendered
  // the preview card + replies (`defuddle:twitter`) before the long-form body mounted.
  const waitingForXArticleBody =
    /(?:^|\.)(?:x|twitter)\.com$/i.test(extractHostname(targetUrl)) &&
    /<meta[^>]+property=["']og:type["'][^>]+content=["']article["']/i.test(snapshot.html) &&
    extracted.extractorUsed === 'defuddle:twitter' &&
    !snapshot.html.includes('x-article-body') &&
    !snapshot.html.includes('twitterArticleRichTextView');
  const substantiveChars = articleScore(extracted.blocks);
  const totalChars = countBlockChars(extracted.blocks);
  const imageCount = extracted.blocks.filter((b) => b.type === 'image').length;
  const ready =
    !waitingForXArticleBody &&
    (substantiveChars >= 140 ||
      totalChars >= 180 ||
      (totalChars >= 50 && imageCount >= 1) ||
      imageCount >= 2);
  const acceptableIfSettled = totalChars >= 40 || imageCount >= 1;
  return {
    blocked: false,
    substantiveChars,
    totalChars,
    imageCount,
    ready,
    acceptableIfSettled,
  };
}

/**
 * Fetch a webpage (or direct PDF/EPUB/Markdown URL), localize its images into
 * `plipasset://`, and build a persistent bookshelf `BookMeta` + `ChapterData[]`.
 */
export async function importWebPageAsBook(
  rawUrl: string,
  signal?: AbortSignal,
  options?: Omit<WebParseOptions, 'signal'>,
): Promise<{ meta: BookMeta; chapters: ChapterData[]; extracted: ExtractedWebPage }> {
  const normalizedUrl = normalizeImportableWebUrl(rawUrl);
  const { book, chapters, extracted } = await fetchWebPageAsReaderBook(
    normalizedUrl,
    signal,
    Boolean(options?.force),
    options,
  );

  // If the URL resolved to a direct PDF/EPUB/Markdown book, preserve its native format.
  if (extracted.extractorUsed.startsWith('direct:')) {
    return { meta: book, chapters, extracted };
  }

  const safeStem = (book.title || 'webpage')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
    .slice(0, 60) || 'webpage';
  const fileName = `${safeStem}.html`;
  const bookId = createBookId(book.sourceUrl || normalizedUrl, Math.max(1, book.totalChars));
  const rawChapters: ChapterData[] = chapters.map((chap, idx) => ({
    ...chap,
    id: `${bookId}:${idx}`,
    bookId,
    index: idx,
  }));

  const localized = await localizeWebBookImages(
    bookId,
    book.sourceUrl || normalizedUrl,
    rawChapters,
    book.coverDataUrl,
    extracted.usedWebView,
  );

  const totalChars = localized.chapters.reduce((sum, c) => sum + c.charCount, 0);
  const meta: BookMeta = {
    ...book,
    id: bookId,
    fileName,
    group: '默认书架',
    coverDataUrl: localized.coverDataUrl ?? book.coverDataUrl,
    coverTheme: pickCoverTheme((book.title || '') + (book.author || '')),
    totalChapters: localized.chapters.length,
    totalChars: Math.max(1, totalChars),
    toc: localized.chapters.map((c) => ({
      index: c.index,
      title: c.title,
      level: c.level,
      charCount: c.charCount,
    })),
    sourceUrl: book.sourceUrl || normalizedUrl,
  };
  return { meta, chapters: localized.chapters, extracted };
}

/**
 * Re-parse a webpage in place for an existing persisted bookshelf book
 * (preserving `bookId`, shelf group, collections, and annotations).
 */
export async function reparseWebPageForExistingBook(
  existingBook: BookMeta,
  rawUrl: string,
  options?: WebParseOptions,
): Promise<{
  chapters: ChapterData[];
  metaPatch: {
    title: string;
    author: string;
    coverDataUrl?: string | null;
    totalChapters: number;
    totalChars: number;
    toc: BookMeta['toc'];
  };
  resolvedUrl: string;
  extracted: ExtractedWebPage;
}> {
  const normalizedUrl = normalizeImportableWebUrl(rawUrl);
  const { book, chapters, extracted } = await fetchWebPageAsReaderBook(
    normalizedUrl,
    options?.signal,
    options?.force ?? true,
    options,
  );
  const adopted: ChapterData[] = chapters.map((chap, idx) => ({
    ...chap,
    id: `${existingBook.id}:${idx}`,
    bookId: existingBook.id,
    index: idx,
  }));
  const localized = await localizeWebBookImages(
    existingBook.id,
    book.sourceUrl || normalizedUrl,
    adopted,
    book.coverDataUrl ?? existingBook.coverDataUrl,
    extracted.usedWebView,
  );
  const totalChars = localized.chapters.reduce((sum, c) => sum + c.charCount, 0);
  return {
    chapters: localized.chapters,
    metaPatch: {
      title: book.title || existingBook.title,
      author: book.author || existingBook.author,
      coverDataUrl: localized.coverDataUrl ?? existingBook.coverDataUrl ?? null,
      totalChapters: localized.chapters.length,
      totalChars: Math.max(1, totalChars),
      toc: localized.chapters.map((c) => ({
        index: c.index,
        title: c.title,
        level: c.level,
        charCount: c.charCount,
      })),
    },
    resolvedUrl: book.sourceUrl || normalizedUrl,
    extracted,
  };
}

/**
 * Parse a webpage (e.g. "Next Chapter" in `原网页` browser) and append it as
 * the next chapter of an existing persisted web book.
 */
export async function appendWebPageAsNextChapter(
  existingBook: BookMeta,
  existingChapters: ChapterData[],
  rawUrl: string,
  options?: WebParseOptions,
): Promise<{
  chapters: ChapterData[];
  addedChapterIndex: number;
  addedTitle: string;
  extracted: ExtractedWebPage;
}> {
  const normalizedUrl = normalizeImportableWebUrl(rawUrl);
  const { book, chapters: parsedChapters, extracted } = await fetchWebPageAsReaderBook(
    normalizedUrl,
    options?.signal,
    options?.force ?? true,
    options,
  );
  const startIndex = existingChapters.length;
  const newChapters: ChapterData[] = parsedChapters.map((chap, offset) => ({
    ...chap,
    id: `${existingBook.id}:${startIndex + offset}`,
    bookId: existingBook.id,
    index: startIndex + offset,
  }));
  const localized = await localizeWebBookImages(
    existingBook.id,
    book.sourceUrl || normalizedUrl,
    newChapters,
    undefined,
    extracted.usedWebView,
  );
  const combined = [...existingChapters, ...localized.chapters];
  return {
    chapters: combined,
    addedChapterIndex: startIndex,
    addedTitle: localized.chapters[0]?.title || book.title,
    extracted,
  };
}

function buildWebPageReaderBook(
  page: WebPageDocument,
  blocks: BookBlock[],
  overrideBookId?: string,
): { book: BookMeta; chapter: ChapterData; chapters: ChapterData[] } {
  const bookId = overrideBookId?.trim() || createEphemeralBookId(page.id);
  const chapters = splitWebBlocksIntoChapters(bookId, page.title, blocks);
  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  const sampleText = `${page.title} ${page.description}`.trim();
  const language = page.language || (/[\u4e00-\u9fff]/.test(sampleText) ? 'zh' : 'en');
  const now = Date.now();

  const book: BookMeta = {
    id: bookId,
    title: page.title,
    author: page.author || page.source || page.urlDomain || 'Web',
    description: page.description || undefined,
    publisher: page.publisher || page.source || undefined,
    language,
    format: 'html',
    fileName: `${page.id}.html`,
    fileSize: Math.max(1, totalChars),
    coverDataUrl: page.heroImage || undefined,
    coverTheme: pickCoverTheme(page.title + (page.author || '')),
    totalChapters: chapters.length,
    totalChars: Math.max(1, totalChars),
    toc: chapters.map((c) => ({
      index: c.index,
      title: c.title,
      level: c.level,
      charCount: c.charCount,
    })),
    group: 'webpage',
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
    sourceUrl: page.url || undefined,
  };

  return { book, chapter: chapters[0]!, chapters };
}
