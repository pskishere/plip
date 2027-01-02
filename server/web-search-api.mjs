import {
  ApiError,
  assertSameOrigin,
  createRequestAbort,
  isBlockedHost,
  readJsonBody,
  sendJson,
  verifyPublicUrl,
} from './http-guard.mjs';

const PLIP_USER_AGENT = 'Plip/1.0 (+https://plip.ycheung.cn)';
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_QUERY_CHARS = 400;

function collapseWhitespace(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('');
}

export function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39' || lower === '#x27') return "'";
    if (lower === 'nbsp' || lower === '#160') return ' ';
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
    } else if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
    }
    return full;
  });
}

export function stripHtmlTags(input) {
  let raw = String(input ?? '');
  if (raw.includes('&lt;')) raw = decodeHtmlEntities(raw);
  const plain = raw.replace(/<(\/?[a-z0-9]+)(?:\s[^>]*)?>/gi, (_m, tag) => {
    const name = String(tag).replace(/^\//, '').toLowerCase();
    return /^(?:br|p|div|li|tr|td|th|h[1-6])$/.test(name) ? ' ' : '';
  });
  return collapseWhitespace(decodeHtmlEntities(plain));
}

function siteNameFromUrl(raw) {
  try {
    return new URL(raw).hostname.replace(/^www\./i, '');
  } catch {
    return undefined;
  }
}

export function normalizePublicResultUrl(raw) {
  const trimmed = decodeHtmlEntities(String(raw ?? '').trim());
  if (!trimmed || trimmed.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (isBlockedHost(parsed.hostname)) return null;
  return parsed.toString();
}

export function unwrapBingNewsLink(rawLink) {
  const decoded = decodeHtmlEntities(String(rawLink ?? '').trim());
  try {
    const parsed = new URL(decoded);
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.includes('apiclick.aspx')) {
      const dest = parsed.searchParams.get('url');
      if (dest && /^https?:\/\//i.test(dest)) return dest;
    }
  } catch {
    // ignore malformed URL
  }
  return decoded;
}

function canonicalDedupeKey(raw) {
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || lower === 'fbclid' || lower === 'gclid') {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return String(raw ?? '').toLowerCase();
  }
}

export function detectSearchLang(query, hint) {
  const normalizedHint = String(hint ?? '').trim().toLowerCase();
  if (normalizedHint === 'zh' || normalizedHint === 'zh-cn' || normalizedHint === 'zh-tw') return 'zh';
  if (normalizedHint === 'ja' || normalizedHint === 'jp') return 'ja';
  if (normalizedHint === 'en') return 'en';
  if (/[\u3040-\u30ff]/.test(query)) return 'ja';
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(query)) return 'zh';
  return 'en';
}

function extractXmlTag(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const match = re.exec(block);
    if (match) {
      let inner = match[1].trim();
      const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
      if (cdata) inner = cdata[1];
      return inner;
    }
  }
  return null;
}

export function parseRssItems(xml, engine, maxItems) {
  const results = [];
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRe.exec(String(xml ?? ''))) !== null && results.length < maxItems) {
    const block = match[1];
    const title = stripHtmlTags(extractXmlTag(block, ['title']) ?? '');
    const rawLink = extractXmlTag(block, ['link']) ?? '';
    const url = normalizePublicResultUrl(unwrapBingNewsLink(rawLink));
    if (!title || !url) continue;
    let snippet = stripHtmlTags(extractXmlTag(block, ['description']) ?? '');
    if (snippet === title) snippet = '';
    const rawSource = extractXmlTag(block, ['news:source', 'source']);
    const rawPub = extractXmlTag(block, ['pubDate']);
    const siteName = (rawSource ? stripHtmlTags(rawSource) : '') || siteNameFromUrl(url);
    results.push({
      title: truncateChars(title, 180),
      url,
      snippet: truncateChars(snippet, 360),
      ...(siteName ? { siteName } : {}),
      ...(rawPub ? { publishedAt: collapseWhitespace(rawPub) } : {}),
      engine,
    });
  }
  return results;
}

export function parseWikipediaResults(payload, lang, maxItems) {
  const items = Array.isArray(payload?.query?.search) ? payload.query.search : [];
  const out = [];
  for (const item of items.slice(0, maxItems)) {
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    if (!title) continue;
    const slug = encodeURIComponent(title.replace(/\s+/g, '_'));
    const url = `https://${lang}.wikipedia.org/wiki/${slug}`;
    const snippet = stripHtmlTags(item?.snippet ?? '');
    const publishedAt = typeof item?.timestamp === 'string' && item.timestamp.trim()
      ? item.timestamp.trim()
      : undefined;
    out.push({
      title: truncateChars(title, 180),
      url,
      snippet: truncateChars(snippet, 360),
      siteName: `${lang}.wikipedia.org`,
      ...(publishedAt ? { publishedAt } : {}),
      engine: 'wikipedia',
    });
  }
  return out;
}

export function parseBaikeResult(payload) {
  const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
  if (!title) return null;
  const rawUrl = typeof payload?.url === 'string' ? payload.url
    : typeof payload?.wapUrl === 'string' ? payload.wapUrl : '';
  const url = normalizePublicResultUrl(rawUrl);
  if (!url) return null;
  const snippet = stripHtmlTags(payload?.abstract || payload?.desc || '');
  return {
    title: truncateChars(title, 180),
    url,
    snippet: truncateChars(snippet, 420),
    siteName: 'baike.baidu.com',
    engine: 'baidu_baike',
  };
}

export function parseDdgInstantAnswer(payload, maxItems) {
  const out = [];
  const heading = typeof payload?.Heading === 'string' ? payload.Heading.trim() : '';
  const abstractText = stripHtmlTags(payload?.AbstractText ?? '');
  const abstractUrl = normalizePublicResultUrl(payload?.AbstractURL ?? '');
  if (abstractUrl && abstractText) {
    out.push({
      title: truncateChars(heading || abstractUrl, 180),
      url: abstractUrl,
      snippet: truncateChars(abstractText, 400),
      ...(siteNameFromUrl(abstractUrl) ? { siteName: siteNameFromUrl(abstractUrl) } : {}),
      engine: 'duckduckgo',
    });
  }
  const topics = Array.isArray(payload?.RelatedTopics) ? payload.RelatedTopics : [];
  const flatTopics = [];
  for (const t of topics) {
    if (Array.isArray(t?.Topics)) flatTopics.push(...t.Topics);
    else flatTopics.push(t);
  }
  for (const topic of flatTopics) {
    if (out.length >= maxItems) break;
    const url = normalizePublicResultUrl(topic?.FirstURL ?? '');
    const text = stripHtmlTags(topic?.Text ?? '');
    if (!url || !text) continue;
    const dash = text.indexOf(' - ');
    const title = dash > 0 ? text.slice(0, dash).trim() : truncateChars(text, 80);
    const snippet = dash > 0 ? text.slice(dash + 3).trim() : text;
    out.push({
      title: truncateChars(title, 180),
      url,
      snippet: truncateChars(snippet, 340),
      ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
      engine: 'duckduckgo',
    });
  }
  return out;
}

export function cleanOpenLibraryQuery(query) {
  let text = String(query ?? '');
  const cjkFluff = [
    '推荐几本', '推荐一本', '帮我推荐', '帮我找', '帮我查', '技术书籍', '技术书',
    '阅读书单', '书单', '推荐', '几本', '好书', '必读', '最新', '哪些', '什么',
    '书籍', '图书', '有关', '关于', '适合', '值得看', '值得读',
  ];
  for (const phrase of cjkFluff) {
    text = text.split(phrase).join(' ');
  }
  const asciiFluff = new Set([
    'best', 'top', 'good', 'great', 'recommended', 'recommend', 'recommendations',
    'recommendation', 'book', 'books', 'ebook', 'ebooks', 'reading', 'list',
    'latest', 'new', 'newest', 'must', 'read', 'popular', 'technical', 'tech',
  ]);
  const kept = text
    .split(/\s+/)
    .filter((tok) => {
      const clean = tok.replace(/^[^a-zA-Z0-9\u3400-\u9fff'-]+|[^a-zA-Z0-9\u3400-\u9fff'-]+$/g, '');
      if (!clean) return false;
      if (/^20[12]\d$/.test(clean)) return false;
      return !asciiFluff.has(clean.toLowerCase());
    });
  const result = collapseWhitespace(kept.join(' '));
  const charCount = Array.from(result).length;
  const hasCjk = /[\u3400-\u9fff]/.test(result);
  if ((hasCjk && charCount >= 2) || (!hasCjk && charCount >= 4)) {
    return result;
  }
  return null;
}

export function isBookLikeQuery(query) {
  const q = String(query ?? '');
  if (/(?:书|图书|书籍|书单|推荐|作者|出版|译本|译者|原著|小说|传记|名著|经典|阅读|导读|本棚|書籍|著者|小説)/.test(q)) {
    return true;
  }
  return /\b(?:book|books|author|novel|edition|publisher|isbn|oreilly|o'reilly|manning|textbook|handbook|biography|reading list)\b/i.test(q);
}

function isNaPlaceholder(val) {
  const trimmed = String(val ?? '').trim().toLowerCase();
  return !trimmed || trimmed === 'n/a' || trimmed === 'none' || trimmed === 'null' || trimmed === 'unknown';
}

function cleanExaHighlight(raw) {
  const parts = [];
  let len = 0;
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '...' || trimmed === '---') continue;
    const stripped = trimmed.replace(/^[-*•#]+\s*/, '').replace(/^#+\s*/, '').trim();
    if (!stripped || stripped === '...') continue;
    parts.push(stripped);
    len += stripped.length + 1;
    if (len >= 1200) break;
  }
  return collapseWhitespace(parts.join(' '));
}

export function parseExaMcpResponse(rawBody, maxItems) {
  let payload = null;
  for (const line of String(rawBody ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) {
      const candidate = trimmed.slice(5).trim();
      if (candidate.startsWith('{')) {
        try {
          payload = JSON.parse(candidate);
        } catch {
          // keep looking
        }
      }
    }
  }
  if (!payload) {
    try {
      payload = JSON.parse(String(rawBody ?? '').trim());
    } catch {
      return [];
    }
  }
  if (payload?.error) return [];
  const result = payload?.result;
  if (!result || result.isError === true || result?._meta?.['ai.exa/rateLimited'] === true) {
    return [];
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const combined = content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n\n---\n\n');
  if (!combined.trim()) return [];

  const lines = combined.split(/\r?\n/);
  const starts = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (lines[idx].trim().startsWith('Title:')) {
      const hasUrl = lines
        .slice(idx + 1, idx + 5)
        .some((next) => /^URL:\s*https?:\/\//i.test(next.trim()));
      if (hasUrl) starts.push(idx);
    }
  }

  const out = [];
  for (let p = 0; p < starts.length && out.length < maxItems; p += 1) {
    const startIdx = starts[p];
    const endIdx = p + 1 < starts.length ? starts[p + 1] : lines.length;
    let title = '';
    let rawUrl = '';
    let publishedAt;
    let author;
    let bodyStart = endIdx;

    for (let i = startIdx; i < endIdx; i += 1) {
      const trimmed = lines[i].trim();
      if (!title && trimmed.startsWith('Title:')) {
        title = collapseWhitespace(trimmed.slice(6));
      } else if (!rawUrl && trimmed.startsWith('URL:')) {
        rawUrl = trimmed.slice(4).trim();
      } else if (trimmed.startsWith('Published Date:') || trimmed.startsWith('Published:')) {
        const val = collapseWhitespace(trimmed.slice(trimmed.indexOf(':') + 1));
        if (!isNaPlaceholder(val)) publishedAt = val;
      } else if (trimmed.startsWith('Author:')) {
        const val = collapseWhitespace(trimmed.slice(7));
        if (!isNaPlaceholder(val)) author = val;
      } else if (trimmed.startsWith('Highlights:') || trimmed.startsWith('Text:')) {
        bodyStart = i;
        break;
      }
    }

    const url = normalizePublicResultUrl(rawUrl);
    if (!url) continue;
    const safeTitle = title || url;
    let snippetBody = '';
    if (bodyStart < endIdx) {
      const first = lines[bodyStart].trim().replace(/^(?:Highlights|Text):/, '');
      snippetBody = cleanExaHighlight([first, ...lines.slice(bodyStart + 1, endIdx)].join('\n'));
    }
    if (author && !snippetBody.toLowerCase().includes(author.toLowerCase())) {
      snippetBody = snippetBody ? `Author: ${author} · ${snippetBody}` : `Author: ${author}`;
    }

    out.push({
      title: truncateChars(safeTitle, 180),
      url,
      snippet: truncateChars(snippetBody, 520),
      ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      engine: 'exa_mcp',
    });
  }
  return out;
}

export function parseOpenLibraryResults(payload, maxItems) {
  const docs = Array.isArray(payload?.docs) ? payload.docs : [];
  const out = [];
  for (const doc of docs.slice(0, maxItems)) {
    const key = typeof doc?.key === 'string' ? doc.key.trim() : '';
    const title = collapseWhitespace(doc?.title ?? '');
    if (!key.startsWith('/') || !title) continue;
    const url = normalizePublicResultUrl(`https://openlibrary.org${key}`);
    if (!url) continue;
    const authors = Array.isArray(doc?.author_name)
      ? doc.author_name.map((a) => collapseWhitespace(a)).filter(Boolean).slice(0, 3)
      : [];
    const year = Number.isInteger(doc?.first_publish_year)
      && doc.first_publish_year >= 1000
      && doc.first_publish_year <= 2100
      ? doc.first_publish_year
      : undefined;
    const publisher = Array.isArray(doc?.publisher) && typeof doc.publisher[0] === 'string'
      ? collapseWhitespace(doc.publisher[0])
      : '';
    const editions = Number.isInteger(doc?.edition_count) && doc.edition_count > 1
      ? doc.edition_count
      : undefined;
    const parts = [];
    if (authors.length) parts.push(`Author: ${authors.join(', ')}`);
    if (year) parts.push(`First published: ${year}`);
    if (publisher) parts.push(`Publisher: ${publisher}`);
    if (editions) parts.push(`${editions} editions`);

    out.push({
      title: truncateChars(title, 180),
      url,
      snippet: truncateChars(parts.join(' · '), 360),
      siteName: 'openlibrary.org',
      ...(year ? { publishedAt: String(year) } : {}),
      engine: 'open_library',
    });
  }
  return out;
}

export function parseZhipuResults(payload, limit) {
  const rawList = Array.isArray(payload?.search_result)
    ? payload.search_result
    : Array.isArray(payload?.choices)
    ? payload.choices
    : [];
  const items = rawList
    .map((item) => {
      const url = normalizePublicResultUrl(item?.link || item?.url);
      if (!url) return null;
      const siteName = collapseWhitespace(item?.media || '') || siteNameFromUrl(url);
      return {
        title: truncateChars(collapseWhitespace(item?.title || url), 180),
        url,
        snippet: truncateChars(collapseWhitespace(item?.content || item?.snippet || ''), 460),
        ...(siteName ? { siteName } : {}),
        ...(typeof item?.publish_date === 'string' && item.publish_date.trim()
          ? { publishedAt: item.publish_date.trim() }
          : {}),
        engine: 'zhipu',
      };
    })
    .filter(Boolean);
  return dedupeAndCap([items], false, limit);
}

export function parsePerplexityResults(payload, limit) {
  const items = (Array.isArray(payload?.results) ? payload.results : [])
    .map((item) => {
      const url = normalizePublicResultUrl(item?.url);
      if (!url) return null;
      const publishedAt =
        (typeof item?.date === 'string' && item.date.trim())
        || (typeof item?.last_updated === 'string' && item.last_updated.trim())
        || undefined;
      return {
        title: truncateChars(collapseWhitespace(item?.title || url), 180),
        url,
        snippet: truncateChars(collapseWhitespace(item?.snippet || ''), 460),
        ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        engine: 'perplexity',
      };
    })
    .filter(Boolean);
  return dedupeAndCap([items], false, limit);
}

function dedupeAndCap(buckets, interleave, limit) {
  const out = [];
  const seenUrls = new Set();
  const seenNewsTitles = new Set();
  const pushUnique = (item) => {
    if (out.length >= limit) return;
    const urlKey = canonicalDedupeKey(item.url);
    if (seenUrls.has(urlKey)) return;
    const isNewsEngine = item.engine === 'bing_news' || item.engine === 'google_news';
    const titleKey = item.title.toLowerCase();
    if (isNewsEngine && seenNewsTitles.has(titleKey)) return;
    seenUrls.add(urlKey);
    if (isNewsEngine) seenNewsTitles.add(titleKey);
    out.push(item);
  };
  if (interleave) {
    const maxLen = buckets.reduce((max, b) => Math.max(max, b.length), 0);
    for (let i = 0; i < maxLen && out.length < limit; i += 1) {
      for (const bucket of buckets) {
        if (bucket[i]) pushUnique(bucket[i]);
      }
    }
  } else {
    for (const bucket of buckets) {
      for (const item of bucket) {
        pushUnique(item);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

async function readCappedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      chunks.push(Buffer.from(value.byteLength > remaining ? value.subarray(0, remaining) : value));
      total += Math.min(value.byteLength, remaining);
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const TRUSTED_SEARCH_HOSTS = new Set([
  'zh.wikipedia.org',
  'en.wikipedia.org',
  'ja.wikipedia.org',
  'baike.baidu.com',
  'www.bing.com',
  'news.google.com',
  'api.duckduckgo.com',
  'mcp.exa.ai',
  'openlibrary.org',
  'api.tavily.com',
  'api.search.brave.com',
  'api.bochaai.com',
  'open.bigmodel.cn',
  'api.perplexity.ai',
  'api.exa.ai',
  'google.serper.dev',
]);

async function fetchPublicJsonOrText(urlStr, options, { fetchImpl = fetch, lookup, verifyPublic = true } = {}) {
  let currentUrl;
  try {
    currentUrl = new URL(urlStr);
  } catch {
    throw new ApiError('Invalid search endpoint URL', 400);
  }
  const needsDnsCheck = (url) =>
    verifyPublic && !(url.protocol === 'https:' && TRUSTED_SEARCH_HOSTS.has(url.hostname.toLowerCase()));

  if (needsDnsCheck(currentUrl)) {
    const ok = await verifyPublicUrl(currentUrl, {
      allowedProtocols: ['https:', 'http:'],
      ...(lookup ? { lookup } : {}),
    });
    if (!ok) throw new ApiError('Blocked private search host', 400);
  }

  for (let hop = 0; hop <= 3; hop += 1) {
    const res = await fetchImpl(currentUrl.toString(), {
      ...options,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (loc && hop < 3 && (options.method ?? 'GET') === 'GET') {
        currentUrl = new URL(loc, currentUrl);
        if (needsDnsCheck(currentUrl)) {
          const ok = await verifyPublicUrl(currentUrl, {
            allowedProtocols: ['https:', 'http:'],
            ...(lookup ? { lookup } : {}),
          });
          if (!ok) throw new ApiError('Blocked redirect target', 400);
        }
        continue;
      }
      throw new ApiError(`Unexpected redirect (${res.status})`, 502);
    }
    if (!res.ok) {
      throw new ApiError(`HTTP ${res.status}`, 502);
    }
    return readCappedText(res);
  }
  throw new ApiError('Too many redirects', 502);
}

export async function runWebSearch(params, opts = {}) {
  const query = truncateChars(collapseWhitespace(params?.query ?? ''), MAX_QUERY_CHARS);
  if (!query) throw new ApiError('Search query cannot be empty', 400);

  const rawLimit = Number(params?.maxResults ?? params?.max_results ?? 5);
  const limit = Number.isFinite(rawLimit) ? Math.min(10, Math.max(1, Math.trunc(rawLimit))) : 5;
  const topicRaw = String(params?.topic ?? 'general').trim().toLowerCase();
  const topic = topicRaw === 'news' || topicRaw === 'encyclopedia' ? topicRaw : 'general';
  const lang = detectSearchLang(query, params?.language);
  const provider = String(params?.provider ?? 'auto').trim().toLowerCase() || 'auto';
  const apiKey = typeof params?.apiKey === 'string' ? params.apiKey.trim()
    : typeof params?.api_key === 'string' ? params.api_key.trim() : '';
  const baseUrl = typeof params?.baseUrl === 'string' ? params.baseUrl.trim()
    : typeof params?.base_url === 'string' ? params.base_url.trim() : '';
  const signal = opts.signal;

  const baseHeaders = {
    'User-Agent': PLIP_USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
  };

  if (provider === 'tavily') {
    if (!apiKey) throw new ApiError('Tavily API key is required', 400);
    const body = await fetchPublicJsonOrText('https://api.tavily.com/search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: limit,
        topic: topic === 'news' ? 'news' : 'general',
        include_answer: false,
      }),
    }, opts);
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.results) ? parsed.results : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.url);
        if (!url) return null;
        return {
          title: truncateChars(collapseWhitespace(item?.title || url), 180),
          url,
          snippet: truncateChars(collapseWhitespace(item?.content || ''), 420),
          ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
          ...(typeof item?.published_date === 'string' && item.published_date.trim()
            ? { publishedAt: item.published_date.trim() }
            : {}),
          engine: 'tavily',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider === 'brave') {
    if (!apiKey) throw new ApiError('Brave Search API key is required', 400);
    const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
    endpoint.searchParams.set('q', query);
    endpoint.searchParams.set('count', String(limit));
    const body = await fetchPublicJsonOrText(endpoint.toString(), {
      method: 'GET',
      signal,
      headers: { ...baseHeaders, Accept: 'application/json', 'X-Subscription-Token': apiKey },
    }, opts);
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.web?.results) ? parsed.web.results : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.url);
        if (!url) return null;
        return {
          title: truncateChars(stripHtmlTags(item?.title || url), 180),
          url,
          snippet: truncateChars(stripHtmlTags(item?.description || ''), 420),
          ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
          ...(typeof item?.age === 'string' && item.age.trim() ? { publishedAt: item.age.trim() } : {}),
          engine: 'brave',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider === 'bocha') {
    if (!apiKey) throw new ApiError('Bocha API key is required', 400);
    const body = await fetchPublicJsonOrText('https://api.bochaai.com/v1/web-search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, count: limit, summary: true }),
    }, opts);
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.data?.webPages?.value) ? parsed.data.webPages.value : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.url);
        if (!url) return null;
        const siteName = (typeof item?.siteName === 'string' && item.siteName.trim()) || siteNameFromUrl(url);
        return {
          title: truncateChars(collapseWhitespace(item?.name || url), 180),
          url,
          snippet: truncateChars(collapseWhitespace(item?.summary || item?.snippet || ''), 420),
          ...(siteName ? { siteName } : {}),
          ...(typeof item?.datePublished === 'string' && item.datePublished.trim()
            ? { publishedAt: item.datePublished.trim() }
            : {}),
          engine: 'bocha',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider === 'zhipu') {
    if (!apiKey) throw new ApiError('Zhipu API key is required', 400);
    const body = await fetchPublicJsonOrText('https://open.bigmodel.cn/api/paas/v4/web_search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ search_query: query, search_engine: 'search_std', count: limit }),
    }, opts);
    return { query, provider, results: parseZhipuResults(JSON.parse(body), limit), warnings: [] };
  }

  if (provider === 'perplexity') {
    if (!apiKey) throw new ApiError('Perplexity API key is required', 400);
    const body = await fetchPublicJsonOrText('https://api.perplexity.ai/search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, max_results: limit }),
    }, opts);
    return { query, provider, results: parsePerplexityResults(JSON.parse(body), limit), warnings: [] };
  }

  if (provider === 'exa') {
    if (!apiKey) throw new ApiError('Exa API key is required', 400);
    const body = await fetchPublicJsonOrText('https://api.exa.ai/search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ query, numResults: limit, contents: { text: { maxCharacters: 500 } } }),
    }, opts);
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.results) ? parsed.results : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.url);
        if (!url) return null;
        return {
          title: truncateChars(collapseWhitespace(item?.title || url), 180),
          url,
          snippet: truncateChars(collapseWhitespace(item?.text || ''), 420),
          ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
          ...(typeof item?.publishedDate === 'string' && item.publishedDate.trim()
            ? { publishedAt: item.publishedDate.trim() }
            : {}),
          engine: 'exa',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider === 'serper') {
    if (!apiKey) throw new ApiError('Serper API key is required', 400);
    const body = await fetchPublicJsonOrText('https://google.serper.dev/search', {
      method: 'POST',
      signal,
      headers: { ...baseHeaders, 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
      body: JSON.stringify({ q: query, num: limit }),
    }, opts);
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.organic) ? parsed.organic : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.link);
        if (!url) return null;
        return {
          title: truncateChars(collapseWhitespace(item?.title || url), 180),
          url,
          snippet: truncateChars(collapseWhitespace(item?.snippet || ''), 420),
          ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
          ...(typeof item?.date === 'string' && item.date.trim() ? { publishedAt: item.date.trim() } : {}),
          engine: 'serper',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider === 'searxng') {
    if (!baseUrl) throw new ApiError('SearXNG base URL is required', 400);
    let endpoint;
    try {
      endpoint = new URL(baseUrl.replace(/\/+$/, ''));
    } catch {
      throw new ApiError('Invalid SearXNG base URL', 400);
    }
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/search`;
    endpoint.searchParams.set('q', query);
    endpoint.searchParams.set('format', 'json');
    endpoint.searchParams.set('categories', topic === 'news' ? 'news' : 'general');
    const headers = { ...baseHeaders, Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const body = await fetchPublicJsonOrText(endpoint.toString(), {
      method: 'GET',
      signal,
      headers,
    }, { ...opts, verifyPublic: !opts.allowPrivateHosts });
    const parsed = JSON.parse(body);
    const items = (Array.isArray(parsed?.results) ? parsed.results : [])
      .map((item) => {
        const url = normalizePublicResultUrl(item?.url);
        if (!url) return null;
        return {
          title: truncateChars(stripHtmlTags(item?.title || url), 180),
          url,
          snippet: truncateChars(stripHtmlTags(item?.content || ''), 420),
          ...(siteNameFromUrl(url) ? { siteName: siteNameFromUrl(url) } : {}),
          ...(typeof item?.publishedDate === 'string' && item.publishedDate.trim()
            ? { publishedAt: item.publishedDate.trim() }
            : {}),
          engine: 'searxng',
        };
      })
      .filter(Boolean);
    return { query, provider, results: dedupeAndCap([items], false, limit), warnings: [] };
  }

  if (provider !== 'auto' && provider !== 'native') {
    throw new ApiError(`Unsupported web search provider: ${provider}`, 400);
  }

  // Zero-config built-in multi-source search
  const warnings = [];
  const safeRun = async (label, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) throw err;
      warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  const bookLike = isBookLikeQuery(query);
  const runOpenLibrary = bookLike || topic === 'encyclopedia';

  const wikiEndpoint = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  wikiEndpoint.searchParams.set('action', 'query');
  wikiEndpoint.searchParams.set('list', 'search');
  wikiEndpoint.searchParams.set('srsearch', query);
  wikiEndpoint.searchParams.set('srlimit', String(Math.min(limit, 8)));
  wikiEndpoint.searchParams.set('format', 'json');
  wikiEndpoint.searchParams.set('utf8', '1');

  const bingEndpoint = new URL('https://www.bing.com/news/search');
  bingEndpoint.searchParams.set('q', query);
  bingEndpoint.searchParams.set('format', 'rss');

  const gnewsParams = lang === 'zh'
    ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' }
    : lang === 'ja'
    ? { hl: 'ja', gl: 'JP', ceid: 'JP:ja' }
    : { hl: 'en-US', gl: 'US', ceid: 'US:en' };
  const gnewsEndpoint = new URL('https://news.google.com/rss/search');
  gnewsEndpoint.searchParams.set('q', query);
  gnewsEndpoint.searchParams.set('hl', gnewsParams.hl);
  gnewsEndpoint.searchParams.set('gl', gnewsParams.gl);
  gnewsEndpoint.searchParams.set('ceid', gnewsParams.ceid);

  const openLibQuery = runOpenLibrary ? cleanOpenLibraryQuery(query) : null;
  const openLibEndpoint = new URL('https://openlibrary.org/search.json');
  openLibEndpoint.searchParams.set('q', openLibQuery || query);
  openLibEndpoint.searchParams.set('limit', '3');
  openLibEndpoint.searchParams.set('fields', 'key,title,author_name,first_publish_year,publisher,edition_count');

  const ddgEndpoint = new URL('https://api.duckduckgo.com/');
  ddgEndpoint.searchParams.set('q', query);
  ddgEndpoint.searchParams.set('format', 'json');
  ddgEndpoint.searchParams.set('no_html', '1');
  ddgEndpoint.searchParams.set('skip_disambig', '1');

  let exaError = null;
  const [exa, wiki, baike, bing, openlib, ddg] = await Promise.all([
    (async () => {
      try {
        const body = await fetchPublicJsonOrText('https://mcp.exa.ai/mcp', {
          method: 'POST',
          signal,
          headers: {
            ...baseHeaders,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'web_search_exa',
              arguments: {
                query,
                numResults: Math.min(limit, 6),
                contextMaxCharacters: 3600,
              },
            },
          }),
        }, opts);
        return parseExaMcpResponse(body, limit);
      } catch (err) {
        if (signal?.aborted) throw err;
        exaError = err instanceof Error ? err.message : String(err);
        return [];
      }
    })(),
    safeRun('wikipedia', async () => {
      const body = await fetchPublicJsonOrText(wikiEndpoint.toString(), {
        method: 'GET',
        signal,
        headers: { ...baseHeaders, Accept: 'application/json' },
      }, opts);
      return parseWikipediaResults(JSON.parse(body), lang, limit);
    }),
    safeRun('baidu_baike', async () => {
      if (lang !== 'zh' || Array.from(query).length > 40) return [];
      const baikeEndpoint = new URL('https://baike.baidu.com/api/openapi/BaikeLemmaCardApi');
      baikeEndpoint.searchParams.set('scope', '103');
      baikeEndpoint.searchParams.set('format', 'json');
      baikeEndpoint.searchParams.set('appid', '379020');
      baikeEndpoint.searchParams.set('bk_key', query);
      baikeEndpoint.searchParams.set('bk_length', '600');
      const body = await fetchPublicJsonOrText(baikeEndpoint.toString(), {
        method: 'GET',
        signal,
        headers: { ...baseHeaders, Accept: 'application/json' },
      }, opts);
      const item = parseBaikeResult(JSON.parse(body));
      return item ? [item] : [];
    }),
    safeRun('bing_news', async () => {
      const body = await fetchPublicJsonOrText(bingEndpoint.toString(), {
        method: 'GET',
        signal,
        headers: { ...baseHeaders, Accept: 'application/rss+xml, application/xml, text/xml' },
      }, opts);
      return parseRssItems(body, 'bing_news', limit);
    }),
    safeRun('open_library', async () => {
      if (!openLibQuery) return [];
      const body = await fetchPublicJsonOrText(openLibEndpoint.toString(), {
        method: 'GET',
        signal,
        headers: { ...baseHeaders, Accept: 'application/json' },
      }, opts);
      return parseOpenLibraryResults(JSON.parse(body), 3);
    }),
    safeRun('duckduckgo', async () => {
      const body = await fetchPublicJsonOrText(ddgEndpoint.toString(), {
        method: 'GET',
        signal,
        headers: { ...baseHeaders, Accept: 'application/json' },
      }, opts);
      return parseDdgInstantAnswer(JSON.parse(body), 3);
    }),
  ]);

  const needGnews = (topic === 'news' && bing.length < 3) || (exa.length === 0 && bing.length < 2);
  const gnews = needGnews
    ? await safeRun('google_news', async () => {
        const body = await fetchPublicJsonOrText(gnewsEndpoint.toString(), {
          method: 'GET',
          signal,
          headers: { ...baseHeaders, Accept: 'application/rss+xml, application/xml, text/xml' },
        }, opts);
        return parseRssItems(body, 'google_news', limit);
      })
    : [];

  const exaTop = exa.slice(0, 3);
  const exaRest = exa.slice(3);
  const openlibTop = openlib.slice(0, 2);
  const openlibRest = openlib.slice(2);
  const wikiTop = wiki.slice(0, topic === 'encyclopedia' ? 2 : 1);
  const wikiRest = wiki.slice(topic === 'encyclopedia' ? 2 : 1);
  const bingTop = bing.slice(0, topic === 'news' ? 3 : 1);
  const bingRest = bing.slice(topic === 'news' ? 3 : 1);

  const results = topic === 'news'
    ? dedupeAndCap([bingTop, exaTop, bingRest, exaRest, gnews, wikiTop, baike, ddg], false, limit)
    : topic === 'encyclopedia'
    ? dedupeAndCap([wikiTop, baike, openlibTop, exaTop, ddg, wikiRest, openlibRest, exaRest, bingTop, gnews], false, limit)
    : bookLike
    ? dedupeAndCap([exaTop, openlibTop, wikiTop, bingTop, exaRest, openlibRest, wikiRest, bingRest, baike, ddg, gnews], false, limit)
    : dedupeAndCap([exaTop, bingTop, wikiTop, baike, exaRest, bingRest, wikiRest, ddg, gnews], false, limit);

  if (results.length === 0 && exaError) {
    warnings.push(`exa_mcp: ${exaError}`);
  }

  return { query, provider: 'auto', results, warnings };
}

export async function serveWebSearchProxy(req, res, opts = {}) {
  const { signal, cleanup } = createRequestAbort(res, 15_000);
  try {
    if (req.method !== 'POST') {
      throw new ApiError('Method not allowed', 405);
    }
    const payload = await readJsonBody(req, 16 * 1024);
    const result = await runWebSearch(payload, { ...opts, signal });
    sendJson(res, 200, result);
  } catch (err) {
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    sendJson(res, err?.statusCode || err?.status || 502, {
      message: err instanceof Error ? err.message : 'Web search proxy error',
    });
  } finally {
    cleanup();
  }
}

export async function webSearchApi(
  req,
  res,
  notFound,
  { basePath = '', origin = '', fetchImpl, lookup, allowPrivateHosts = false } = {},
) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (parsed.pathname !== `${basePath}/api/web-search`) {
    return notFound();
  }
  if (req.method !== 'POST') {
    return sendJson(res, 405, { message: 'Method not allowed' });
  }
  try {
    assertSameOrigin(req, {
      origin,
      allowMissingOrigin: true,
      checkHost: Boolean(origin),
      requireHeader: ['x-plip-fetch', '1'],
      errorCode: 'Forbidden request',
    });
  } catch (err) {
    return sendJson(res, err?.status || 403, { message: err?.message || 'Forbidden' });
  }
  await serveWebSearchProxy(req, res, {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(lookup ? { lookup } : {}),
    allowPrivateHosts,
  });
}
