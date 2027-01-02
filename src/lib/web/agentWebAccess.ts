import type { AgentWebSource, WebSearchProvider } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import {
  canUseNativeWebView,
  fetchWebPageResourceNative,
  scrapeWebPageViaWebView,
} from './webNativeBridge';
import { detectBlockedOrInterstitialHtml, shouldPreferDesktopUa } from './webQuality';
import type { FetchedWebResource, WebCaptureSnapshot } from './webTypes';

type DefuddleConstructor = (typeof import('defuddle'))['default'];
let defuddleLoader: Promise<DefuddleConstructor | null> | null = null;

async function loadDefuddle(): Promise<DefuddleConstructor | null> {
  if (typeof DOMParser === 'undefined') return null;
  if (!defuddleLoader) {
    defuddleLoader = import('defuddle')
      .then((mod) => mod.default)
      .catch(() => null);
  }
  return defuddleLoader;
}

export type AgentWebSearchTopic = 'general' | 'news' | 'encyclopedia';
export type AgentWebSearchLanguage = 'auto' | 'zh' | 'en' | 'ja';

export interface AgentWebSearchParams {
  query: string;
  maxResults?: number;
  topic?: AgentWebSearchTopic;
  language?: AgentWebSearchLanguage;
  provider?: WebSearchProvider;
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
}

export interface AgentWebSearchResponse {
  query: string;
  provider: string;
  results: AgentWebSource[];
  warnings: string[];
}

export interface AgentWebFetchParams {
  url: string;
  startChar?: number;
  maxChars?: number;
  signal?: AbortSignal;
}

export interface AgentWebFetchResponse {
  url: string;
  title: string;
  author?: string;
  siteName?: string;
  publishedAt?: string;
  contentType: string;
  content: string;
  snippet: string;
  startChar: number;
  totalChars: number;
  nextChar: number | null;
}

export interface AgentWebAccessTransport {
  search?: (params: AgentWebSearchParams) => Promise<AgentWebSearchResponse>;
  fetchResource?: (url: string, signal?: AbortSignal) => Promise<FetchedWebResource>;
  scrapeViaWebView?: (url: string, desktopMode?: boolean) => Promise<WebCaptureSnapshot | null>;
}

/**
 * Returns true for aggregator redirect URLs (such as Google News opaque RSS tokens)
 * that cannot be fetched directly into readable article HTML via HTTP GET.
 */
export function isUnfetchableRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'news.google.com' && parsed.pathname.includes('/rss/articles/');
  } catch {
    return false;
  }
}

const DEFAULT_FETCH_MAX_CHARS = 4_500;
const MIN_FETCH_MAX_CHARS = 800;
const MAX_FETCH_MAX_CHARS = 12_000;
const MAX_EXTRACTED_TEXT_CHARS = 80_000;

function isPrivateIpv4Literal(ip: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return false;
  const [a, b, c, d] = match.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean) return true;
  if (
    clean === 'localhost'
    || clean.endsWith('.localhost')
    || clean.endsWith('.local')
    || clean === 'internal'
    || clean.endsWith('.internal')
    || clean === 'home.arpa'
    || clean.endsWith('.home.arpa')
  ) {
    return true;
  }
  if (/^\d+(?:\.\d+){3}$/.test(clean)) {
    return isPrivateIpv4Literal(clean);
  }
  // Reject non-dotted numeric IPv4 encodings (e.g. http://2130706433 or 0x7f000001).
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(clean)) {
    return true;
  }
  if (clean.includes(':')) {
    // Reject loopback, unspecified, ULA, link-local, site-local, multicast, NAT64, and IPv4-mapped private IPv6.
    if (
      clean === '::'
      || clean === '::1'
      || /^(?:fc|fd|fe[89ab]|fec|fed|fee|fef|ff)/i.test(clean)
      || /^0*:(?:0*:)*0*(?:1)?$/.test(clean)
      || /^64:ff9b:/i.test(clean)
      || /^2001:db8:/i.test(clean)
      || /^100::/i.test(clean)
    ) {
      return true;
    }
    const v4Tail = clean.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4Tail && isPrivateIpv4Literal(v4Tail[1])) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a model- or user-supplied URL is a public http(s) URL without embedded credentials.
 */
export function validateAgentPublicUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new Error('无效的网页链接');
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('无效的网页链接');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅支持访问 http:// 或 https:// 公开网页');
  }
  if (parsed.username || parsed.password) {
    throw new Error('不支持包含凭据的网页链接');
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new Error('出于安全限制，无法访问本地或内网地址');
  }
  return parsed.toString();
}

function decodeEntitiesBasic(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39' || lower === '#x27') return "'";
    if (lower === 'nbsp' || lower === '#160') return ' ';
    if (lower.startsWith('#x')) {
      const cp = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
    } else if (lower.startsWith('#')) {
      const cp = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
    }
    return full;
  });
}

function normalizeExtractedText(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim());
  const out: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (!line) {
      blankRun += 1;
      if (blankRun === 1 && out.length > 0) out.push('');
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  return out.join('\n').trim().slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

function domNodeToReadableText(root: Element): string {
  const lines: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? '').replace(/\s+/g, ' ');
      if (text.trim()) {
        const last = lines.length - 1;
        if (last >= 0 && lines[last] !== '' && !lines[last].endsWith('\n')) {
          lines[last] = `${lines[last]}${lines[last].endsWith(' ') || text.startsWith(' ') ? '' : ' '}${text.trim()}`;
        } else {
          lines.push(text.trim());
        }
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (/^(?:script|style|noscript|svg|iframe|canvas|template|button|input|select|textarea|nav|footer)$/.test(tag)) {
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (text) {
        const level = Math.min(4, Math.max(2, Number(tag[1]) || 2));
        lines.push('', `${'#'.repeat(level)} ${text}`, '');
      }
      return;
    }
    if (tag === 'pre') {
      const code = (el.textContent ?? '').trim();
      if (code) lines.push('', '```', code.slice(0, 4000), '```', '');
      return;
    }
    if (tag === 'blockquote') {
      const quote = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (quote) lines.push('', `> ${quote}`, '');
      return;
    }
    if (tag === 'li') {
      const item = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (item) lines.push(`- ${item}`);
      return;
    }
    if (tag === 'br') {
      lines.push('');
      return;
    }
    const isBlock = /^(?:p|div|section|article|main|aside|header|table|tr|ul|ol|dl|dt|dd|figure|figcaption)$/.test(tag);
    if (isBlock) lines.push('');
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBlock) lines.push('');
  };
  walk(root);
  return normalizeExtractedText(lines.join('\n'));
}

function fallbackStripHtmlToReadableText(html: string, url: string): {
  title: string;
  content: string;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntitiesBasic(titleMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()) : '';

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<(script|style|noscript|svg|iframe|canvas|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<(?:li)\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '');

  const content = normalizeExtractedText(decodeEntitiesBasic(cleaned));
  const fallbackTitle = title || (() => {
    try { return new URL(url).hostname.replace(/^www\./i, ''); } catch { return url; }
  })();
  return { title: fallbackTitle, content };
}

export function extractReadableWebText(
  html: string,
  url: string,
  DefuddleCtor?: DefuddleConstructor | null,
): {
  title: string;
  author?: string;
  siteName?: string;
  publishedAt?: string;
  content: string;
  blockedReason?: string;
} {
  const gate = detectBlockedOrInterstitialHtml(html);
  if (gate.blocked) {
    return {
      title: (() => {
        try { return new URL(url).hostname.replace(/^www\./i, ''); } catch { return url; }
      })(),
      content: '',
      blockedReason: gate.reason,
    };
  }

  let hostname = url;
  try {
    hostname = new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    // keep raw url
  }

  if (typeof DOMParser === 'undefined') {
    const fallback = fallbackStripHtmlToReadableText(html, url);
    return {
      title: fallback.title,
      siteName: hostname,
      content: fallback.content,
    };
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');
  let title = '';
  let author: string | undefined;
  let siteName: string | undefined;
  let publishedAt: string | undefined;
  let content = '';

  if (DefuddleCtor) {
    try {
      const clone = doc.cloneNode(true) as Document;
      const defuddled = new DefuddleCtor(clone, { url }).parse();
      title = (defuddled.title ?? '').trim();
      author = defuddled.author?.trim() || undefined;
      siteName = defuddled.site?.trim() || undefined;
      publishedAt = defuddled.published?.trim() || undefined;
      if (defuddled.content?.trim()) {
        const contentDoc = new DOMParser().parseFromString(`<div>${defuddled.content}</div>`, 'text/html');
        content = domNodeToReadableText(contentDoc.body);
      }
    } catch {
      // Fall back to direct DOM extraction below.
    }
  }

  if (content.length < 120) {
    const root = doc.querySelector('article, main, [role="main"]') ?? doc.body;
    if (root) {
      const direct = domNodeToReadableText(root);
      if (direct.length > content.length) content = direct;
    }
  }

  if (!title) {
    const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim();
    title = ogTitle || doc.title?.trim() || hostname;
  }
  if (!siteName) {
    const ogSite = doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content')?.trim();
    siteName = ogSite || hostname;
  }

  return {
    title,
    author,
    siteName,
    publishedAt,
    content,
  };
}

function isBinaryNonTextContentType(contentType: string, resource: FetchedWebResource): boolean {
  if (resource.binaryBase64) return true;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if (
    mime.startsWith('image/')
    || mime.startsWith('audio/')
    || mime.startsWith('video/')
    || mime.startsWith('font/')
  ) {
    return true;
  }
  return [
    'application/pdf',
    'application/zip',
    'application/gzip',
    'application/octet-stream',
    'application/epub+zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ].includes(mime);
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function sanitizeSearchItems(items: readonly AgentWebSource[], limit: number): AgentWebSource[] {
  const out: AgentWebSource[] = [];
  for (const item of items) {
    if (out.length >= limit) break;
    if (!item || typeof item.url !== 'string') continue;
    let validUrl: string;
    try {
      validUrl = validateAgentPublicUrl(item.url);
    } catch {
      continue;
    }
    const title = String(item.title ?? '').trim() || validUrl;
    const snippet = String(item.snippet ?? '').trim();
    out.push({
      url: validUrl,
      title,
      snippet,
      ...(item.siteName ? { siteName: String(item.siteName).trim() } : {}),
      ...(item.publishedAt ? { publishedAt: String(item.publishedAt).trim() } : {}),
      ...(item.engine ? { engine: String(item.engine).trim() } : {}),
      ...(item.fetched ? { fetched: true } : {}),
    });
  }
  return out;
}

export async function searchWebForAgent(
  params: AgentWebSearchParams,
  transport?: AgentWebAccessTransport,
): Promise<AgentWebSearchResponse> {
  params.signal?.throwIfAborted();
  const query = params.query.replace(/\s+/g, ' ').trim();
  if (!query) throw new Error('搜索关键词不能为空');
  const maxResults = Math.min(10, Math.max(1, Math.trunc(params.maxResults ?? 5)));
  const provider: WebSearchProvider = params.provider ?? 'auto';

  if (transport?.search) {
    const raw = await transport.search({ ...params, query, maxResults, provider });
    return {
      query: raw.query || query,
      provider: raw.provider || provider,
      results: sanitizeSearchItems(raw.results ?? [], maxResults),
      warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    };
  }

  const requestPayload = {
    query,
    maxResults,
    topic: params.topic ?? 'general',
    language: params.language ?? 'auto',
    provider,
    ...(params.apiKey?.trim() ? { apiKey: params.apiKey.trim() } : {}),
    ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
  };

  if (isTauriApp()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await raceWithAbort(
      invoke<AgentWebSearchResponse>('web_search', { request: requestPayload }),
      params.signal,
    );
    return {
      query: raw?.query || query,
      provider: raw?.provider || provider,
      results: sanitizeSearchItems(raw?.results ?? [], maxResults),
      warnings: Array.isArray(raw?.warnings) ? raw.warnings : [],
    };
  }

  const response = await fetch('./api/web-search', {
    method: 'POST',
    signal: params.signal,
    headers: {
      'Content-Type': 'application/json',
      'X-Plip-Fetch': '1',
    },
    body: JSON.stringify(requestPayload),
  });
  if (!response.ok) {
    let detail = '';
    try {
      const errBody = await response.json() as { message?: unknown };
      if (typeof errBody?.message === 'string') detail = errBody.message.trim();
    } catch {
      // ignore malformed JSON
    }
    throw new Error(detail || `HTTP ${response.status}`);
  }
  const raw = await response.json() as AgentWebSearchResponse;
  return {
    query: raw?.query || query,
    provider: raw?.provider || provider,
    results: sanitizeSearchItems(raw?.results ?? [], maxResults),
    warnings: Array.isArray(raw?.warnings) ? raw.warnings : [],
  };
}

export async function fetchWebPageForAgent(
  params: AgentWebFetchParams,
  transport?: AgentWebAccessTransport,
): Promise<AgentWebFetchResponse> {
  params.signal?.throwIfAborted();
  const safeUrl = validateAgentPublicUrl(params.url);
  if (!transport?.fetchResource && isUnfetchableRedirectUrl(safeUrl)) {
    throw new Error('该链接为聚合跳转地址，无法直接读取正文；请参考搜索摘要或换用其他直链来源');
  }

  const startChar = Math.max(0, Math.trunc(params.startChar ?? 0));
  const maxChars = Math.min(
    MAX_FETCH_MAX_CHARS,
    Math.max(MIN_FETCH_MAX_CHARS, Math.trunc(params.maxChars ?? DEFAULT_FETCH_MAX_CHARS)),
  );

  const webViewScraper = transport?.scrapeViaWebView
    ?? (canUseNativeWebView() ? scrapeWebPageViaWebView : undefined);

  const tryWebViewFallback = async (): Promise<{
    url: string;
    title: string;
    author?: string;
    siteName?: string;
    publishedAt?: string;
    content: string;
    blockedReason?: string;
  } | null> => {
    if (!webViewScraper) return null;
    params.signal?.throwIfAborted();
    try {
      const snapshot = await raceWithAbort(
        webViewScraper(safeUrl, shouldPreferDesktopUa(safeUrl)),
        params.signal,
      );
      params.signal?.throwIfAborted();
      if (!snapshot?.html) return null;
      const renderedUrl = validateAgentPublicUrl(snapshot.url || safeUrl);
      const DefuddleCtor = await loadDefuddle();
      const extracted = extractReadableWebText(snapshot.html, renderedUrl, DefuddleCtor);
      return { url: renderedUrl, ...extracted };
    } catch (err) {
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      return null;
    }
  };

  let resource: FetchedWebResource | null = null;
  let httpError: Error | null = null;
  try {
    resource = transport?.fetchResource
      ? await transport.fetchResource(safeUrl, params.signal)
      : await raceWithAbort(fetchWebPageResourceNative(safeUrl, params.signal), params.signal);
  } catch (err) {
    params.signal?.throwIfAborted();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    httpError = err instanceof Error ? err : new Error(String(err));
  }

  params.signal?.throwIfAborted();

  let finalUrl = safeUrl;
  let contentType = 'text/html';
  let title = '';
  let author: string | undefined;
  let siteName: string | undefined;
  let publishedAt: string | undefined;
  let fullText = '';

  const hostnameOf = (raw: string): string => {
    try {
      return new URL(raw).hostname.replace(/^www\./i, '');
    } catch {
      return raw;
    }
  };

  if (!resource) {
    // Tier-2 fallback: render JS-heavy or raw-HTTP-rejected pages in native WebView
    // while strictly honoring CAPTCHA/login gates (never bypassing verification).
    const rendered = await tryWebViewFallback();
    if (rendered?.blockedReason) {
      throw new Error(
        rendered.blockedReason === 'captcha'
          ? '该网页需要人机验证，无法直接读取正文'
          : '该网页需要登录或验证，无法直接读取正文',
      );
    }
    if (rendered && rendered.content) {
      finalUrl = rendered.url;
      title = rendered.title || hostnameOf(finalUrl);
      author = rendered.author;
      siteName = rendered.siteName || hostnameOf(finalUrl);
      publishedAt = rendered.publishedAt;
      fullText = rendered.content;
    } else {
      throw new Error(
        httpError?.message
          ? `网页暂时无法读取（${httpError.message}），可参考搜索摘要或换用其他来源`
          : '网页暂时无法读取，可参考搜索摘要或换用其他来源',
      );
    }
  } else {
    finalUrl = validateAgentPublicUrl(resource.url || safeUrl);
    contentType = (resource.contentType || 'text/html').split(';')[0].trim().toLowerCase();

    if (isBinaryNonTextContentType(contentType, resource)) {
      throw new Error(`该链接返回非文本文件（${contentType || 'binary'}），无法直接作为网页文本读取`);
    }

    const hostname = hostnameOf(finalUrl);
    title = hostname;
    siteName = hostname;

    if (contentType === 'application/json' || contentType.endsWith('+json')) {
      try {
        fullText = JSON.stringify(JSON.parse(resource.html), null, 2).slice(0, MAX_EXTRACTED_TEXT_CHARS);
      } catch {
        fullText = normalizeExtractedText(resource.html);
      }
    } else if (contentType === 'text/plain' || contentType === 'text/markdown' || contentType === 'text/x-markdown') {
      fullText = normalizeExtractedText(resource.html);
    } else {
      const DefuddleCtor = await loadDefuddle();
      const extracted = extractReadableWebText(resource.html, finalUrl, DefuddleCtor);
      // Never escalate CAPTCHA or login walls to WebView.
      if (extracted.blockedReason === 'captcha' || extracted.blockedReason === 'login_wall') {
        throw new Error(
          extracted.blockedReason === 'captcha'
            ? '该网页需要人机验证，无法直接读取正文'
            : '该网页需要登录，无法直接读取正文',
        );
      }

      const needsJsRender =
        extracted.blockedReason === 'js_required'
        || extracted.blockedReason === 'spa_shell'
        || extracted.content.length < 120;

      if (needsJsRender && webViewScraper) {
        const rendered = await tryWebViewFallback();
        if (rendered?.blockedReason === 'captcha' || rendered?.blockedReason === 'login_wall') {
          throw new Error(
            rendered.blockedReason === 'captcha'
              ? '该网页需要人机验证，无法直接读取正文'
              : '该网页需要登录，无法直接读取正文',
          );
        }
        if (rendered && rendered.content.length > extracted.content.length) {
          finalUrl = rendered.url;
          title = rendered.title || hostnameOf(finalUrl);
          author = rendered.author;
          siteName = rendered.siteName || hostnameOf(finalUrl);
          publishedAt = rendered.publishedAt;
          fullText = rendered.content;
        } else if (extracted.blockedReason) {
          throw new Error('该网页需要登录或人机验证，无法直接读取正文');
        } else {
          title = extracted.title || hostname;
          author = extracted.author;
          siteName = extracted.siteName || hostname;
          publishedAt = extracted.publishedAt;
          fullText = extracted.content;
        }
      } else if (extracted.blockedReason) {
        throw new Error('该网页需要登录或人机验证，无法直接读取正文');
      } else {
        title = extracted.title || hostname;
        author = extracted.author;
        siteName = extracted.siteName || hostname;
        publishedAt = extracted.publishedAt;
        fullText = extracted.content;
      }
    }
  }

  if (!fullText) {
    throw new Error('未能从该网页提取到可读正文内容');
  }

  const totalChars = fullText.length;
  if (startChar >= totalChars) {
    return {
      url: finalUrl,
      title,
      author,
      siteName,
      publishedAt,
      contentType,
      content: '',
      snippet: fullText.slice(0, 220),
      startChar,
      totalChars,
      nextChar: null,
    };
  }

  const endChar = Math.min(totalChars, startChar + maxChars);
  const content = fullText.slice(startChar, endChar);
  const nextChar = endChar < totalChars ? endChar : null;
  const snippet = fullText.replace(/\s+/g, ' ').trim().slice(0, 220);

  return {
    url: finalUrl,
    title,
    author,
    siteName,
    publishedAt,
    contentType,
    content,
    snippet,
    startChar,
    totalChars,
    nextChar,
  };
}
