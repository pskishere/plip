'use strict';

/**
 * Plip X Source (`community.x-source`)
 *
 * Pure CommonJS third-party Source Plugin compatible with Agoric SES `Compartment`:
 * - Zero Plip internal imports, zero prototype mutations, zero ambient network globals.
 * - Hybrid mode:
 *   1) Zero-key public extraction via FxTwitter (`api.fxtwitter.com`) + Syndication fallback
 *      for single posts, X Articles (Draft.js -> Markdown), unrolled Threads, and `@handle`
 *      profiles/articles/statuses.
 *   2) Optional API Key mode for in-platform keyword search via official X API v2 (`api.x.com`)
 *      or TwitterAPI-compatible `X-API-Key` endpoints (`api.twitterapi.io`).
 * - Strict classification separating importable long-form resources (`x-article`, `long-thread`,
 *   `external-article`) from non-importable `short-tweet` references.
 */

var FXTWITTER_ORIGIN = 'https://api.fxtwitter.com';
var SYNDICATION_ORIGIN = 'https://cdn.syndication.twimg.com';
var X_API_V2_ORIGIN = 'https://api.x.com';
var TWITTERAPI_COMPAT_ORIGIN = 'https://api.twitterapi.io';

var USER_AGENT = 'Plip-X-Source/1.0 (+https://plip.ycheung.cn)';
var RECENT_CACHE_KEY = 'recent_items_v1';
var MAX_RECENT_CACHE = 12;
var MAX_CHUNK_CHARS = 3500;
var DEFAULT_MIN_LONG_CHARS = 450;

var CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
var X_STATUS_URL_RE = /https?:\/\/(?:www\.|mobile\.|m\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)\/(?:i\/web\/|[A-Za-z0-9_]{1,32}\/)?status(?:es)?\/(\d{6,25})/gi;
var EXPLICIT_STATUS_ID_RE = /\b(?:status|tweet)[:#/\s]+(\d{10,25})\b/gi;
var HANDLE_TOKEN_RE = /(?:^|[\s,，;；(（])@([A-Za-z0-9_]{1,15})\b/g;
var FROM_OPERATOR_RE = /\bfrom:([A-Za-z0-9_]{1,15})\b/gi;
var RAW_HTTPS_URL_RE = /https:\/\/[^\s<>()[\]"'`]+/gi;

var IGNORED_LINK_HOSTS = {
  'x.com': true,
  'www.x.com': true,
  'mobile.x.com': true,
  'twitter.com': true,
  'www.twitter.com': true,
  'mobile.twitter.com': true,
  'm.twitter.com': true,
  't.co': true,
  'pic.x.com': true,
  'pic.twitter.com': true,
  'pbs.twimg.com': true,
  'video.twimg.com': true,
  'abs.twimg.com': true,
  'fxtwitter.com': true,
  'vxtwitter.com': true,
  'fixupx.com': true,
  'fixvx.com': true,
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanSingleLine(value, maxLen) {
  var text = String(value == null ? '' : value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxLen || text.length <= maxLen) return text;
  return text.slice(0, Math.max(1, maxLen - 1)).trim() + '…';
}

function cleanMultiline(value, maxLen) {
  var text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!maxLen || text.length <= maxLen) return text;
  return text.slice(0, Math.max(1, maxLen - 1)).trim() + '…';
}

function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== 'string') return false;
  var trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || !/^https:\/\//i.test(trimmed)) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;
  var rest = trimmed.slice(8);
  var authority = rest.split(/[/?#]/, 1)[0] || '';
  if (!authority || authority.indexOf('@') !== -1 || authority.indexOf('\\') !== -1) return false;
  var host = authority.split(':', 1)[0].toLowerCase().replace(/\.+$/, '');
  if (!host || host.indexOf('.') === -1) return false;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
    || host.indexOf(':') !== -1
  ) {
    return false;
  }
  return true;
}

function normalizeUrlCandidate(raw) {
  if (typeof raw !== 'string') return null;
  var trimmed = raw.trim().replace(/[),.;:!?'"`》）】]+$/, '');
  if (!isSafePublicHttpsUrl(trimmed)) return null;
  return trimmed;
}

function extractUrlHost(url) {
  if (!isSafePublicHttpsUrl(url)) return '';
  var rest = url.slice(8);
  var authority = rest.split(/[/?#]/, 1)[0] || '';
  return authority.split(':', 1)[0].toLowerCase().replace(/\.+$/, '');
}

function isExternalArticleUrl(url) {
  var normalized = normalizeUrlCandidate(url);
  if (!normalized) return false;
  var host = extractUrlHost(normalized);
  if (!host || IGNORED_LINK_HOSTS[host]) return false;
  if (/\.(?:jpg|jpeg|png|gif|webp|avif|mp4|mov|webm)(?:[?#].*)?$/i.test(normalized)) {
    return false;
  }
  return true;
}

function measureEffectiveBodyChars(rawText) {
  var stripped = String(rawText || '')
    .replace(/```[a-z0-9_-]*\n?/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(^|\s)[@#][A-Za-z0-9_]{1,64}\b/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[>\s#*-]+/gm, ' ')
    .replace(/[*_`~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  var score = 0;
  for (var i = 0; i < stripped.length; i += 1) {
    var ch = stripped.charAt(i);
    if (/\s/.test(ch)) continue;
    score += CJK_CHAR_RE.test(ch) ? 1.5 : 1;
  }
  return Math.round(score);
}

function computeSyndicationToken(id) {
  var num = Number(id);
  if (!Number.isFinite(num)) return '0';
  return ((num / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function formatCompactCount(n) {
  var num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(num));
}

function formatShortDate(raw) {
  if (!raw) return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    var ms = raw > 1e12 ? raw : raw * 1000;
    try {
      return new Date(ms).toISOString().slice(0, 10);
    } catch (_err) {
      return '';
    }
  }
  var parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) {
    try {
      return new Date(parsed).toISOString().slice(0, 10);
    } catch (_err2) {
      return '';
    }
  }
  return cleanSingleLine(raw, 24);
}

function safeLocaleIsChinese(locale) {
  var lower = String(locale || 'zh-CN').toLowerCase();
  return lower.indexOf('zh') === 0;
}

async function readPluginSettings() {
  var defaults = {
    searchMode: 'hybrid',
    watchlist: '',
    minLongTextChars: DEFAULT_MIN_LONG_CHARS,
    minLikes: 0,
    includeShortTweets: true,
    hasApiKey: false,
  };
  if (typeof host === 'undefined' || !host || !host.settings) {
    return defaults;
  }
  try {
    var all = (await host.settings.getAll()) || {};
    var hasKey = typeof host.settings.hasSecret === 'function'
      ? Boolean(await host.settings.hasSecret('apiKey'))
      : false;
    var mode = typeof all.searchMode === 'string' ? all.searchMode : defaults.searchMode;
    var minChars = Number(all.minLongTextChars);
    var minLikes = Number(all.minLikes);
    return {
      searchMode: mode,
      watchlist: typeof all.watchlist === 'string' ? all.watchlist : '',
      minLongTextChars:
        Number.isFinite(minChars) && minChars >= 200 && minChars <= 3000
          ? Math.round(minChars)
          : DEFAULT_MIN_LONG_CHARS,
      minLikes:
        Number.isFinite(minLikes) && minLikes >= 0 && minLikes <= 100000
          ? Math.round(minLikes)
          : 0,
      includeShortTweets:
        typeof all.includeShortTweets === 'boolean' ? all.includeShortTweets : true,
      hasApiKey: hasKey,
    };
  } catch (_err) {
    return defaults;
  }
}

function parseWatchlistHandles(raw) {
  if (!raw || typeof raw !== 'string') return [];
  var parts = raw.split(/[\s,，;；]+/);
  var seen = Object.create(null);
  var out = [];
  for (var i = 0; i < parts.length; i += 1) {
    var handle = parts[i].trim().replace(/^@+/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) continue;
    var lower = handle.toLowerCase();
    if (seen[lower]) continue;
    seen[lower] = true;
    out.push(handle);
    if (out.length >= 6) break;
  }
  return out;
}

function extractQueryTargets(rawQuery) {
  var query = String(rawQuery || '').trim();
  var statusIds = [];
  var seenIds = Object.create(null);

  var match;
  X_STATUS_URL_RE.lastIndex = 0;
  while ((match = X_STATUS_URL_RE.exec(query)) !== null) {
    var id = match[1];
    if (id && !seenIds[id]) {
      seenIds[id] = true;
      statusIds.push(id);
    }
  }
  EXPLICIT_STATUS_ID_RE.lastIndex = 0;
  while ((match = EXPLICIT_STATUS_ID_RE.exec(query)) !== null) {
    var explicitId = match[1];
    if (explicitId && !seenIds[explicitId]) {
      seenIds[explicitId] = true;
      statusIds.push(explicitId);
    }
  }

  var handles = [];
  var seenHandles = Object.create(null);
  HANDLE_TOKEN_RE.lastIndex = 0;
  while ((match = HANDLE_TOKEN_RE.exec(query)) !== null) {
    var h = match[1];
    if (h && !seenHandles[h.toLowerCase()]) {
      seenHandles[h.toLowerCase()] = true;
      handles.push(h);
    }
  }
  FROM_OPERATOR_RE.lastIndex = 0;
  while ((match = FROM_OPERATOR_RE.exec(query)) !== null) {
    var fh = match[1];
    if (fh && !seenHandles[fh.toLowerCase()]) {
      seenHandles[fh.toLowerCase()] = true;
      handles.push(fh);
    }
  }

  var remaining = query
    .replace(X_STATUS_URL_RE, ' ')
    .replace(EXPLICIT_STATUS_ID_RE, ' ')
    .replace(HANDLE_TOKEN_RE, ' ')
    .replace(FROM_OPERATOR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    rawQuery: query,
    statusIds: statusIds.slice(0, 3),
    handles: handles.slice(0, 3),
    keywordsText: remaining,
  };
}

function tokenizeKeywords(text) {
  var cleaned = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim();
  if (!cleaned) return [];
  var raw = cleaned.split(/\s+/);
  var out = [];
  var seen = Object.create(null);
  var stop = {
    twitter: true,
    tweet: true,
    tweets: true,
    x: true,
    thread: true,
    threads: true,
    article: true,
    articles: true,
    the: true,
    and: true,
    for: true,
    with: true,
    from: true,
    about: true,
    recent: true,
    latest: true,
  };
  for (var i = 0; i < raw.length; i += 1) {
    var token = raw[i];
    if (!token || token.length < 2 || stop[token] || seen[token]) continue;
    seen[token] = true;
    out.push(token);
  }
  return out;
}

async function fetchJson(url, options) {
  if (typeof host === 'undefined' || !host || !host.http || typeof host.http.fetch !== 'function') {
    return null;
  }
  var opts = options || {};
  var headers = Object.assign(
    {
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    opts.headers || {},
  );
  var req = {
    url: url,
    method: 'GET',
    headers: headers,
    timeoutMs: opts.timeoutMs || 8500,
    redirect: 'deny',
  };
  if (opts.auth) {
    req.auth = opts.auth;
  }
  var res = await host.http.fetch(req);
  if (!res || typeof res.status !== 'number') return null;
  if (res.status === 401 || res.status === 403) {
    return { __errorCode: 'auth_required', __status: res.status };
  }
  if (res.status === 429) {
    return { __errorCode: 'rate_limited', __status: res.status };
  }
  if (res.status < 200 || res.status >= 300) {
    return { __errorCode: 'unavailable', __status: res.status };
  }
  try {
    return JSON.parse(res.bodyText || '{}');
  } catch (_err) {
    return null;
  }
}

function buildEntityLookup(entityMap) {
  var lookup = Object.create(null);
  if (Array.isArray(entityMap)) {
    for (var i = 0; i < entityMap.length; i += 1) {
      var entry = entityMap[i];
      if (!isPlainObject(entry)) continue;
      var k = entry.key !== undefined ? String(entry.key) : String(i);
      lookup[k] = entry.value || entry;
    }
  } else if (isPlainObject(entityMap)) {
    var keys = Object.keys(entityMap);
    for (var j = 0; j < keys.length; j += 1) {
      lookup[keys[j]] = entityMap[keys[j]];
    }
  }
  return lookup;
}

function applyDraftLinkEntities(text, entityRanges, entityLookup) {
  if (!text || !Array.isArray(entityRanges) || entityRanges.length === 0) return text;
  var ranges = entityRanges
    .filter(function (r) {
      return isPlainObject(r) && typeof r.offset === 'number' && typeof r.length === 'number' && r.length > 0;
    })
    .slice()
    .sort(function (a, b) {
      return b.offset - a.offset;
    });

  var out = text;
  for (var i = 0; i < ranges.length; i += 1) {
    var range = ranges[i];
    var entity = entityLookup[String(range.key)];
    if (!isPlainObject(entity)) continue;
    var eType = String(entity.type || '').toUpperCase();
    var data = isPlainObject(entity.data) ? entity.data : {};
    var linkUrl = normalizeUrlCandidate(data.url || data.href || '');
    if (eType === 'LINK' && linkUrl) {
      var start = Math.max(0, Math.min(out.length, range.offset));
      var end = Math.max(start, Math.min(out.length, range.offset + range.length));
      var label = out.slice(start, end).trim();
      if (label && label.indexOf('](') === -1) {
        out = out.slice(0, start) + '[' + label + '](' + linkUrl + ')' + out.slice(end);
      }
    }
  }
  return out;
}

/**
 * Converts FxTwitter `status.article` Draft.js content blocks & entityMap into clean Markdown.
 */
function renderFxArticleMarkdown(article) {
  if (!isPlainObject(article)) return '';
  var content = isPlainObject(article.content) ? article.content : {};
  var blocks = Array.isArray(content.blocks) ? content.blocks : [];
  var entityLookup = buildEntityLookup(content.entityMap);
  var lines = [];
  var orderedCounter = 0;

  for (var i = 0; i < blocks.length; i += 1) {
    var block = blocks[i];
    if (!isPlainObject(block)) continue;
    var bType = String(block.type || 'unstyled').toLowerCase();
    var rawText = typeof block.text === 'string' ? block.text : '';
    var text = applyDraftLinkEntities(rawText, block.entityRanges, entityLookup).trim();

    if (bType !== 'ordered-list-item') {
      orderedCounter = 0;
    }

    if (bType === 'atomic') {
      var ranges = Array.isArray(block.entityRanges) ? block.entityRanges : [];
      for (var r = 0; r < ranges.length; r += 1) {
        var entity = entityLookup[String(ranges[r].key)];
        if (!isPlainObject(entity)) continue;
        var entityType = String(entity.type || '').toUpperCase();
        var data = isPlainObject(entity.data) ? entity.data : {};
        if (entityType === 'MARKDOWN' && typeof data.markdown === 'string' && data.markdown.trim()) {
          lines.push(data.markdown.trim());
        } else if (entityType === 'TWEET' && data.tweetId) {
          lines.push('> [引用推文](https://x.com/i/web/status/' + String(data.tweetId) + ')');
        }
      }
      continue;
    }

    if (!text) continue;

    if (bType === 'header-one') {
      lines.push('# ' + text);
    } else if (bType === 'header-two') {
      lines.push('## ' + text);
    } else if (bType === 'header-three') {
      lines.push('### ' + text);
    } else if (bType === 'unordered-list-item') {
      lines.push('- ' + text);
    } else if (bType === 'ordered-list-item') {
      orderedCounter += 1;
      lines.push(orderedCounter + '. ' + text);
    } else if (bType === 'blockquote') {
      lines.push('> ' + text.replace(/\n/g, '\n> '));
    } else if (bType === 'code-block') {
      lines.push('```\n' + rawText + '\n```');
    } else {
      lines.push(text);
    }
  }

  if (lines.length === 0 && typeof article.preview_text === 'string' && article.preview_text.trim()) {
    return cleanMultiline(article.preview_text);
  }
  return cleanMultiline(lines.join('\n\n'));
}

function expandFxStatusText(status) {
  if (!isPlainObject(status)) return '';
  var rawTextObj = isPlainObject(status.raw_text) ? status.raw_text : null;
  var baseText = rawTextObj && typeof rawTextObj.text === 'string'
    ? rawTextObj.text
    : typeof status.text === 'string'
      ? status.text
      : '';

  if (rawTextObj && Array.isArray(rawTextObj.facets)) {
    var facets = rawTextObj.facets;
    for (var i = 0; i < facets.length; i += 1) {
      var f = facets[i];
      if (!isPlainObject(f)) continue;
      if (f.type === 'url' && typeof f.original === 'string' && typeof f.replacement === 'string') {
        if (isSafePublicHttpsUrl(f.replacement)) {
          baseText = baseText.split(f.original).join(f.replacement);
        }
      }
    }
  }
  return cleanMultiline(baseText);
}

function extractExternalLinksFromFxStatus(status) {
  var links = [];
  var seen = Object.create(null);

  function addLink(candidate, titleHint) {
    var normalized = normalizeUrlCandidate(candidate);
    if (!normalized || !isExternalArticleUrl(normalized) || seen[normalized]) return;
    seen[normalized] = true;
    links.push({
      url: normalized,
      title: titleHint ? cleanSingleLine(titleHint, 120) : '',
    });
  }

  if (!isPlainObject(status)) return links;

  if (isPlainObject(status.raw_text) && Array.isArray(status.raw_text.facets)) {
    var facets = status.raw_text.facets;
    for (var i = 0; i < facets.length; i += 1) {
      var f = facets[i];
      if (isPlainObject(f) && f.type === 'url') {
        addLink(f.replacement || f.original, f.display);
      }
    }
  }

  if (isPlainObject(status.card)) {
    addLink(status.card.url || status.card.expanded_url, status.card.title);
  }

  if (isPlainObject(status.embed_card)) {
    addLink(status.embed_card.url, status.embed_card.title);
  }

  var text = typeof status.text === 'string' ? status.text : '';
  var matches = text.match(RAW_HTTPS_URL_RE) || [];
  for (var m = 0; m < matches.length; m += 1) {
    addLink(matches[m], '');
  }

  if (isPlainObject(status.quote)) {
    var quoteLinks = extractExternalLinksFromFxStatus(status.quote);
    for (var q = 0; q < quoteLinks.length; q += 1) {
      addLink(quoteLinks[q].url, quoteLinks[q].title);
    }
  }

  return links;
}

function canonicalTweetUrl(status, fallbackId) {
  var raw = isPlainObject(status) && typeof status.url === 'string' ? status.url.trim() : '';
  if (isSafePublicHttpsUrl(raw)) {
    return raw.replace(/^https:\/\/twitter\.com\//i, 'https://x.com/');
  }
  var id = (isPlainObject(status) && status.id) || fallbackId;
  var handle =
    isPlainObject(status) && isPlainObject(status.author) && status.author.screen_name
      ? String(status.author.screen_name).trim()
      : 'i/web';
  if (id) {
    return 'https://x.com/' + handle + '/status/' + String(id);
  }
  return undefined;
}

/**
 * Normalizes a FxTwitter status (plus optional unrolled thread posts) into a structured
 * resource record with explicit classification (`x-article` / `long-thread` / `external-article` / `short-tweet`).
 */
function normalizeFxResource(focalStatus, threadPosts, settings) {
  if (!isPlainObject(focalStatus)) return null;
  var author = isPlainObject(focalStatus.author) ? focalStatus.author : {};
  var handle = String(author.screen_name || '').trim();
  var displayName = String(author.name || handle || 'Unknown').trim();
  var authorLabel = handle ? displayName + ' (@' + handle + ')' : displayName;
  var tweetUrl = canonicalTweetUrl(focalStatus, focalStatus.id);
  var createdAt = formatShortDate(focalStatus.created_timestamp || focalStatus.created_at);
  var likes = Number(focalStatus.likes || 0) || 0;
  var reposts = Number(focalStatus.reposts || focalStatus.retweets || 0) || 0;
  var bookmarks = Number(focalStatus.bookmarks || 0) || 0;
  var views = Number(focalStatus.views || 0) || 0;

  var externalLinks = extractExternalLinksFromFxStatus(focalStatus);

  // 1. Native X Article (highest priority long-form resource)
  if (isPlainObject(focalStatus.article)) {
    var articleTitle = cleanSingleLine(focalStatus.article.title, 180)
      || cleanSingleLine(expandFxStatusText(focalStatus), 90)
      || ('X Article by ' + authorLabel);
    var articleMd = renderFxArticleMarkdown(focalStatus.article);
    var effectiveArticleChars = measureEffectiveBodyChars(articleMd);
    return {
      id: String(focalStatus.id || ''),
      resourceType: 'x-article',
      importable: true,
      importKind: 'x-article',
      title: articleTitle,
      author: authorLabel,
      handle: handle,
      createdAt: createdAt,
      url: tweetUrl,
      externalLinks: externalLinks,
      likes: likes,
      reposts: reposts,
      bookmarks: bookmarks,
      views: views,
      postCount: 1,
      effectiveChars: effectiveArticleChars,
      bodyMarkdown: articleMd || cleanMultiline(focalStatus.article.preview_text || expandFxStatusText(focalStatus)),
      summaryText: cleanSingleLine(focalStatus.article.preview_text || articleMd, 320),
    };
  }

  // 2. Unrolled author self-thread (combine same-author posts in order)
  var authorPosts = [];
  var seenPostIds = Object.create(null);
  var candidates = Array.isArray(threadPosts) && threadPosts.length > 0 ? threadPosts : [focalStatus];
  for (var i = 0; i < candidates.length; i += 1) {
    var post = candidates[i];
    if (!isPlainObject(post) || post.type === 'tombstone') continue;
    var postHandle = isPlainObject(post.author) && post.author.screen_name
      ? String(post.author.screen_name).toLowerCase()
      : '';
    if (handle && postHandle && postHandle !== handle.toLowerCase()) continue;
    var pid = String(post.id || i);
    if (seenPostIds[pid]) continue;
    seenPostIds[pid] = true;
    authorPosts.push(post);
    var extraLinks = extractExternalLinksFromFxStatus(post);
    for (var l = 0; l < extraLinks.length; l += 1) {
      if (!externalLinks.some(function (existing) { return existing.url === extraLinks[l].url; })) {
        externalLinks.push(extraLinks[l]);
      }
    }
  }
  if (authorPosts.length === 0) {
    authorPosts = [focalStatus];
  }

  var postTexts = [];
  for (var p = 0; p < authorPosts.length; p += 1) {
    var expanded = expandFxStatusText(authorPosts[p]);
    if (expanded) postTexts.push(expanded);
  }
  var combinedMarkdown = authorPosts.length > 1
    ? postTexts
        .map(function (segment, idx) {
          return '### Part ' + (idx + 1) + '\n\n' + segment;
        })
        .join('\n\n---\n\n')
    : (postTexts[0] || '');

  if (isPlainObject(focalStatus.quote)) {
    var quoteAuthor = isPlainObject(focalStatus.quote.author) && focalStatus.quote.author.screen_name
      ? '@' + focalStatus.quote.author.screen_name
      : 'Quoted post';
    var quoteText = expandFxStatusText(focalStatus.quote);
    if (quoteText) {
      combinedMarkdown = combinedMarkdown + '\n\n> **' + quoteAuthor + '**: ' + quoteText.replace(/\n/g, '\n> ');
    }
  }

  var effectiveChars = measureEffectiveBodyChars(combinedMarkdown);
  var threshold = settings.minLongTextChars || DEFAULT_MIN_LONG_CHARS;
  var isLongThread =
    effectiveChars >= threshold
    || (authorPosts.length >= 3 && effectiveChars >= Math.round(threshold * 0.75))
    || (Boolean(focalStatus.is_note_tweet) && effectiveChars >= Math.round(threshold * 0.8));

  var leadLine = (postTexts[0] || '').split('\n')[0] || '';
  var firstTitle = cleanSingleLine(leadLine, 110) || ('Post by ' + authorLabel);

  if (isLongThread) {
    return {
      id: String(focalStatus.id || ''),
      resourceType: 'long-thread',
      importable: true,
      importKind: authorPosts.length > 1 ? 'long-thread' : 'long-post',
      title: firstTitle,
      author: authorLabel,
      handle: handle,
      createdAt: createdAt,
      url: tweetUrl,
      externalLinks: externalLinks,
      likes: likes,
      reposts: reposts,
      bookmarks: bookmarks,
      views: views,
      postCount: authorPosts.length,
      effectiveChars: effectiveChars,
      bodyMarkdown: combinedMarkdown,
      summaryText: cleanSingleLine(postTexts[0] || combinedMarkdown, 320),
    };
  }

  if (externalLinks.length > 0) {
    return {
      id: String(focalStatus.id || ''),
      resourceType: 'external-article',
      importable: true,
      importKind: 'web-article',
      title: externalLinks[0].title || firstTitle,
      author: authorLabel,
      handle: handle,
      createdAt: createdAt,
      url: externalLinks[0].url,
      tweetUrl: tweetUrl,
      externalLinks: externalLinks,
      likes: likes,
      reposts: reposts,
      bookmarks: bookmarks,
      views: views,
      postCount: authorPosts.length,
      effectiveChars: effectiveChars,
      bodyMarkdown: combinedMarkdown,
      summaryText: cleanSingleLine(postTexts[0] || combinedMarkdown, 320),
    };
  }

  return {
    id: String(focalStatus.id || ''),
    resourceType: 'short-tweet',
    importable: false,
    importKind: 'short-tweet',
    title: firstTitle,
    author: authorLabel,
    handle: handle,
    createdAt: createdAt,
    url: tweetUrl,
    externalLinks: [],
    likes: likes,
    reposts: reposts,
    bookmarks: bookmarks,
    views: views,
    postCount: authorPosts.length,
    effectiveChars: effectiveChars,
    bodyMarkdown: combinedMarkdown,
    summaryText: cleanSingleLine(postTexts[0] || combinedMarkdown, 280),
  };
}

function normalizeSyndicationTweet(data, id, settings) {
  if (!isPlainObject(data) || !data.text) return null;
  var user = isPlainObject(data.user) ? data.user : {};
  var entities = isPlainObject(data.entities) ? data.entities : {};
  var urlEntities = Array.isArray(entities.urls) ? entities.urls : [];
  var text = String(data.text || '');
  var facets = [];
  for (var i = 0; i < urlEntities.length; i += 1) {
    var u = urlEntities[i];
    if (isPlainObject(u) && u.url && u.expanded_url) {
      facets.push({
        type: 'url',
        original: u.url,
        replacement: u.expanded_url,
        display: u.display_url || '',
      });
    }
  }
  var adapted = {
    id: String(data.id_str || id || ''),
    text: text,
    created_at: data.created_at || '',
    likes: Number(data.favorite_count || 0) || 0,
    reposts: Number(data.retweet_count || 0) || 0,
    replies: Number(data.conversation_count || 0) || 0,
    author: {
      name: user.name || user.screen_name || 'Unknown',
      screen_name: user.screen_name || '',
    },
    raw_text: {
      text: text,
      facets: facets,
    },
  };
  return normalizeFxResource(adapted, null, settings);
}

function normalizeXApiV2Tweet(tweet, usersById, settings) {
  if (!isPlainObject(tweet) || !tweet.id) return null;
  var noteTweet = isPlainObject(tweet.note_tweet) ? tweet.note_tweet : null;
  var text = noteTweet && typeof noteTweet.text === 'string' && noteTweet.text.trim()
    ? noteTweet.text
    : String(tweet.text || '');
  var entities = (noteTweet && isPlainObject(noteTweet.entities) ? noteTweet.entities : null)
    || (isPlainObject(tweet.entities) ? tweet.entities : {});
  var urls = Array.isArray(entities.urls) ? entities.urls : [];
  var facets = [];
  for (var i = 0; i < urls.length; i += 1) {
    var u = urls[i];
    if (!isPlainObject(u)) continue;
    var unwound = isPlainObject(u.unwound) ? u.unwound : null;
    var expanded = (unwound && unwound.url) || u.expanded_url || u.url;
    if (expanded) {
      facets.push({
        type: 'url',
        original: u.url || expanded,
        replacement: expanded,
        display: (unwound && unwound.title) || u.title || u.display_url || '',
      });
    }
  }
  var user = usersById[String(tweet.author_id || '')] || {};
  var metrics = isPlainObject(tweet.public_metrics) ? tweet.public_metrics : {};
  var adapted = {
    id: String(tweet.id),
    text: text,
    created_at: tweet.created_at || '',
    likes: Number(metrics.like_count || 0) || 0,
    reposts: Number(metrics.retweet_count || 0) || 0,
    bookmarks: Number(metrics.bookmark_count || 0) || 0,
    views: Number(metrics.impression_count || 0) || 0,
    is_note_tweet: Boolean(noteTweet),
    author: {
      name: user.name || user.username || 'Unknown',
      screen_name: user.username || '',
    },
    raw_text: {
      text: text,
      facets: facets,
    },
  };
  return normalizeFxResource(adapted, null, settings);
}

function normalizeTwitterApiCompatTweet(tweet, settings) {
  if (!isPlainObject(tweet) || !tweet.id) return null;
  var author = isPlainObject(tweet.author) ? tweet.author : {};
  var entities = isPlainObject(tweet.entities) ? tweet.entities : {};
  var urls = Array.isArray(entities.urls) ? entities.urls : [];
  var facets = [];
  for (var i = 0; i < urls.length; i += 1) {
    var u = urls[i];
    if (isPlainObject(u) && (u.expanded_url || u.url)) {
      facets.push({
        type: 'url',
        original: u.url || u.expanded_url,
        replacement: u.expanded_url || u.url,
        display: u.display_url || '',
      });
    }
  }
  var adapted = {
    id: String(tweet.id),
    url: typeof tweet.url === 'string' ? tweet.url : undefined,
    text: String(tweet.text || ''),
    created_at: tweet.createdAt || tweet.created_at || '',
    likes: Number(tweet.likeCount || tweet.likes || 0) || 0,
    reposts: Number(tweet.retweetCount || tweet.reposts || 0) || 0,
    bookmarks: Number(tweet.bookmarkCount || tweet.bookmarks || 0) || 0,
    views: Number(tweet.viewCount || tweet.views || 0) || 0,
    is_note_tweet: Boolean(tweet.isNoteTweet || tweet.is_note_tweet),
    author: {
      name: author.name || author.userName || author.screen_name || 'Unknown',
      screen_name: author.userName || author.screen_name || '',
    },
    raw_text: {
      text: String(tweet.text || ''),
      facets: facets,
    },
  };
  return normalizeFxResource(adapted, null, settings);
}

function computeResourceScore(resource, keywordTokens) {
  var base = 0.35;
  if (resource.resourceType === 'x-article') base = 0.86;
  else if (resource.resourceType === 'long-thread') base = 0.78;
  else if (resource.resourceType === 'external-article') base = 0.74;
  else base = 0.38;

  var engagement = (resource.likes || 0) + (resource.bookmarks || 0) * 3 + (resource.reposts || 0) * 2;
  if (engagement > 0) {
    base += Math.min(0.08, Math.log10(engagement + 1) * 0.02);
  }

  if (keywordTokens && keywordTokens.length > 0) {
    var haystack = (
      resource.title + ' ' + resource.author + ' ' + resource.bodyMarkdown
    ).toLowerCase();
    var hits = 0;
    for (var i = 0; i < keywordTokens.length; i += 1) {
      if (haystack.indexOf(keywordTokens[i]) !== -1) hits += 1;
    }
    base += (hits / keywordTokens.length) * 0.08;
  }

  return Math.min(0.98, Math.max(0.1, Number(base.toFixed(3))));
}

function resourceTypeLabel(type, zh) {
  if (type === 'x-article') return zh ? 'X 长文章 (X Article)' : 'X Article';
  if (type === 'long-thread') return zh ? '深度长推 / Thread' : 'Long Post / Thread';
  if (type === 'external-article') return zh ? '外链文章资源' : 'External Article Link';
  return zh ? '短推（仅参考，勿入库）' : 'Short Tweet (Ref only, DO NOT import)';
}

function buildResourceMetadataHeader(resource, zh) {
  var metrics = [];
  if (resource.likes > 0) metrics.push((zh ? '赞 ' : 'Likes ') + formatCompactCount(resource.likes));
  if (resource.bookmarks > 0) metrics.push((zh ? '藏 ' : 'Bookmarks ') + formatCompactCount(resource.bookmarks));
  if (resource.reposts > 0) metrics.push((zh ? '转 ' : 'Reposts ') + formatCompactCount(resource.reposts));
  if (resource.views > 0) metrics.push((zh ? '阅 ' : 'Views ') + formatCompactCount(resource.views));

  var lines = [
    '[TYPE: ' + resource.resourceType + ' | ' + resourceTypeLabel(resource.resourceType, zh) + ']',
    '[IMPORTABLE: ' + (resource.importable ? 'YES (suggested content_kind=' + resource.importKind + ')' : 'NO — 短推仅作对话参考，严禁入库') + ']',
    (zh ? '作者: ' : 'Author: ') + resource.author
      + (resource.createdAt ? ' | ' + resource.createdAt : '')
      + (metrics.length > 0 ? ' | ' + metrics.join(' · ') : ''),
  ];

  if (resource.postCount > 1) {
    lines.push((zh ? '连载篇幅: ' : 'Thread Length: ') + resource.postCount + (zh ? ' 条推文' : ' posts') + ' (~' + resource.effectiveChars + ' chars)');
  } else {
    lines.push((zh ? '有效字数: ' : 'Effective Length: ') + '~' + resource.effectiveChars + ' chars');
  }

  if (resource.tweetUrl && resource.tweetUrl !== resource.url) {
    lines.push((zh ? '原推链接: ' : 'Tweet URL: ') + resource.tweetUrl);
  }
  if (resource.externalLinks && resource.externalLinks.length > 0) {
    var linkList = resource.externalLinks
      .slice(0, 4)
      .map(function (item) {
        return item.title ? item.title + ' (' + item.url + ')' : item.url;
      })
      .join(' ; ');
    lines.push((zh ? '展开外链: ' : 'Expanded Links: ') + linkList);
  }

  return lines.join('\n');
}

function splitMarkdownIntoChunks(text, maxChunkChars) {
  var clean = cleanMultiline(text);
  if (!clean) return [''];
  if (clean.length <= maxChunkChars) return [clean];

  var paragraphs = clean.split(/\n{2,}/);
  var chunks = [];
  var current = '';

  for (var i = 0; i < paragraphs.length; i += 1) {
    var para = paragraphs[i];
    if (!para) continue;
    if (para.length > maxChunkChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      var cursor = 0;
      while (cursor < para.length) {
        chunks.push(para.slice(cursor, cursor + maxChunkChars));
        cursor += maxChunkChars;
      }
      continue;
    }
    var candidate = current ? current + '\n\n' + para : para;
    if (candidate.length > maxChunkChars && current) {
      chunks.push(current);
      current = para;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [clean.slice(0, maxChunkChars)];
}

function resourceToKnowledgeItems(resource, options) {
  var zh = options.zh;
  var fullTextMode = Boolean(options.fullTextMode);
  var maxParts = Math.max(1, Math.min(8, options.maxParts || 1));
  var score = computeResourceScore(resource, options.keywordTokens);
  var header = buildResourceMetadataHeader(resource, zh);
  var kind = resource.importable ? 'summary' : 'note';

  if (!fullTextMode) {
    var excerptBudget = resource.importable ? 1200 : 480;
    var bodySnippet = cleanMultiline(resource.bodyMarkdown || resource.summaryText, excerptBudget);
    var hint = resource.importable && resource.resourceType !== 'external-article' && (resource.bodyMarkdown || '').length > excerptBudget
      ? (zh ? '\n\n[提示: 可将原推链接传入 search_knowledge_providers 获取未截断全文后入库]' : '\n\n[Tip: Pass the tweet URL to search_knowledge_providers to fetch the full unabridged text before importing]')
      : '';
    return [
      {
        title: '[' + resource.resourceType + '] ' + resource.title,
        content: header + '\n\n' + bodySnippet + hint,
        kind: kind,
        bookTitle: 'X / Twitter · ' + resource.author,
        score: score,
        ...(resource.url ? { url: resource.url } : {}),
      },
    ];
  }

  // Full-text mode (single post / X Article / unrolled Thread lookup)
  var bodyChunks = splitMarkdownIntoChunks(resource.bodyMarkdown || resource.summaryText, MAX_CHUNK_CHARS - header.length - 40);
  var cappedChunks = bodyChunks.slice(0, maxParts);
  var total = cappedChunks.length;
  var items = [];
  for (var idx = 0; idx < total; idx += 1) {
    var partSuffix = total > 1 ? ' (Part ' + (idx + 1) + '/' + total + ')' : '';
    var prefix = idx === 0
      ? header + '\n\n'
      : '[TYPE: ' + resource.resourceType + ' | Part ' + (idx + 1) + '/' + total + ' | Author: ' + resource.author + ']\n\n';
    items.push({
      title: '[' + resource.resourceType + '] ' + resource.title + partSuffix,
      content: prefix + cappedChunks[idx],
      kind: kind,
      bookTitle: 'X / Twitter · ' + resource.author,
      chapterTitle: total > 1 ? 'Part ' + (idx + 1) + '/' + total : resourceTypeLabel(resource.resourceType, zh),
      score: Math.max(0.1, Number((score - idx * 0.01).toFixed(3))),
      ...(resource.url ? { url: resource.url } : {}),
    });
  }
  return items;
}

async function fetchStatusOrThread(id, settings) {
  // 1. Try FxTwitter unrolled thread endpoint first (returns both focal status + full thread + X Article blocks)
  var threadPayload = await fetchJson(FXTWITTER_ORIGIN + '/2/thread/' + encodeURIComponent(id));
  if (isPlainObject(threadPayload) && !threadPayload.__errorCode) {
    var focal = isPlainObject(threadPayload.status)
      ? threadPayload.status
      : isPlainObject(threadPayload.tweet)
        ? threadPayload.tweet
        : null;
    if (focal && focal.type !== 'tombstone') {
      var posts = Array.isArray(threadPayload.thread) ? threadPayload.thread : null;
      return normalizeFxResource(focal, posts, settings);
    }
  }

  // 2. Fallback to FxTwitter single status endpoint
  var statusPayload = await fetchJson(FXTWITTER_ORIGIN + '/2/status/' + encodeURIComponent(id));
  if (isPlainObject(statusPayload) && !statusPayload.__errorCode) {
    var single = isPlainObject(statusPayload.status)
      ? statusPayload.status
      : isPlainObject(statusPayload.tweet)
        ? statusPayload.tweet
        : null;
    if (single && single.type !== 'tombstone') {
      return normalizeFxResource(single, null, settings);
    }
  }

  // 3. Final free public fallback: Twitter Syndication endpoint
  var token = computeSyndicationToken(id);
  var synUrl = SYNDICATION_ORIGIN + '/tweet-result?id=' + encodeURIComponent(id)
    + '&token=' + encodeURIComponent(token) + '&lang=en';
  var synPayload = await fetchJson(synUrl);
  if (isPlainObject(synPayload) && !synPayload.__errorCode && synPayload.text) {
    return normalizeSyndicationTweet(synPayload, id, settings);
  }

  return null;
}

function unwrapTimelineResults(payload, settings) {
  if (!isPlainObject(payload) || !Array.isArray(payload.results)) return [];
  var resources = [];
  for (var i = 0; i < payload.results.length; i += 1) {
    var entry = payload.results[i];
    if (!isPlainObject(entry)) continue;
    if (entry.type === 'status' || entry.text || entry.article) {
      var normalized = normalizeFxResource(entry, null, settings);
      if (normalized) resources.push(normalized);
    } else if (Array.isArray(entry.thread) && entry.thread.length > 0) {
      var lead = entry.thread[0];
      var grouped = normalizeFxResource(lead, entry.thread, settings);
      if (grouped) resources.push(grouped);
    } else if (isPlainObject(entry.status)) {
      var wrapped = normalizeFxResource(entry.status, null, settings);
      if (wrapped) resources.push(wrapped);
    }
  }
  return resources;
}

async function fetchProfileResources(handle, settings) {
  var safeHandle = encodeURIComponent(handle.replace(/^@+/, ''));
  var results = await Promise.all([
    fetchJson(FXTWITTER_ORIGIN + '/2/profile/' + safeHandle + '/articles?count=10').catch(function () { return null; }),
    fetchJson(FXTWITTER_ORIGIN + '/2/profile/' + safeHandle + '/statuses?count=20').catch(function () { return null; }),
  ]);

  var combined = [];
  var seen = Object.create(null);
  for (var r = 0; r < results.length; r += 1) {
    var list = unwrapTimelineResults(results[r], settings);
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      var dedupeKey = item.id || item.url || (item.author + ':' + item.title);
      if (seen[dedupeKey]) continue;
      seen[dedupeKey] = true;
      combined.push(item);
    }
  }
  return combined;
}

async function searchWithXApiV2(queryText, limit, settings) {
  var finalQuery = queryText;
  if (!/\bis:retweet\b/i.test(finalQuery)) {
    finalQuery = finalQuery + ' -is:retweet';
  }
  var maxResults = Math.max(10, Math.min(30, limit * 2));
  var url = X_API_V2_ORIGIN + '/2/tweets/search/recent?query=' + encodeURIComponent(finalQuery)
    + '&max_results=' + maxResults
    + '&tweet.fields=created_at,public_metrics,entities,note_tweet,conversation_id,lang'
    + '&expansions=author_id&user.fields=name,username,verified';

  var payload = await fetchJson(url, {
    auth: { kind: 'bearer', secretKey: 'apiKey' },
  });
  if (!isPlainObject(payload) || payload.__errorCode || !Array.isArray(payload.data)) {
    return { ok: false, errorCode: payload && payload.__errorCode ? payload.__errorCode : 'unavailable', items: [] };
  }

  var usersById = Object.create(null);
  var includesUsers = isPlainObject(payload.includes) && Array.isArray(payload.includes.users)
    ? payload.includes.users
    : [];
  for (var u = 0; u < includesUsers.length; u += 1) {
    var user = includesUsers[u];
    if (isPlainObject(user) && user.id) {
      usersById[String(user.id)] = user;
    }
  }

  var resources = [];
  for (var i = 0; i < payload.data.length; i += 1) {
    var res = normalizeXApiV2Tweet(payload.data[i], usersById, settings);
    if (!res) continue;
    if (settings.minLikes > 0 && res.likes < settings.minLikes) continue;
    resources.push(res);
  }
  return { ok: true, items: resources };
}

async function searchWithTwitterApiCompat(queryText, settings) {
  var finalQuery = queryText;
  if (settings.minLikes > 0 && !/\bmin_faves:/i.test(finalQuery)) {
    finalQuery = finalQuery + ' min_faves:' + settings.minLikes;
  }
  var url = TWITTERAPI_COMPAT_ORIGIN + '/twitter/tweet/advanced_search?query='
    + encodeURIComponent(finalQuery) + '&queryType=Top';
  var payload = await fetchJson(url, {
    auth: { kind: 'header', headerName: 'X-API-Key', secretKey: 'apiKey' },
  });
  if (!isPlainObject(payload) || payload.__errorCode || !Array.isArray(payload.tweets)) {
    return { ok: false, errorCode: payload && payload.__errorCode ? payload.__errorCode : 'unavailable', items: [] };
  }
  var resources = [];
  for (var i = 0; i < payload.tweets.length; i += 1) {
    var res = normalizeTwitterApiCompatTweet(payload.tweets[i], settings);
    if (!res) continue;
    if (settings.minLikes > 0 && res.likes < settings.minLikes) continue;
    resources.push(res);
  }
  return { ok: true, items: resources };
}

async function saveRecentCache(resources) {
  if (typeof host === 'undefined' || !host || !host.storage || typeof host.storage.set !== 'function') {
    return;
  }
  if (!Array.isArray(resources) || resources.length === 0) return;
  try {
    var compact = resources.slice(0, MAX_RECENT_CACHE).map(function (r) {
      return {
        id: r.id,
        resourceType: r.resourceType,
        importable: Boolean(r.importable),
        importKind: r.importKind,
        title: cleanSingleLine(r.title, 120),
        author: cleanSingleLine(r.author, 80),
        createdAt: r.createdAt || '',
        url: r.url || '',
        tweetUrl: r.tweetUrl || '',
        likes: r.likes || 0,
        bookmarks: r.bookmarks || 0,
        effectiveChars: r.effectiveChars || 0,
        summaryText: cleanSingleLine(r.summaryText, 180),
      };
    });
    await host.storage.set(RECENT_CACHE_KEY, JSON.stringify({ updatedAt: Date.now(), items: compact }));
  } catch (_err) {
    // Cache is best-effort only.
  }
}

async function loadRecentCache() {
  if (typeof host === 'undefined' || !host || !host.storage || typeof host.storage.get !== 'function') {
    return [];
  }
  try {
    var raw = await host.storage.get(RECENT_CACHE_KEY);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    return isPlainObject(parsed) && Array.isArray(parsed.items) ? parsed.items : [];
  } catch (_err) {
    return [];
  }
}

function buildZeroKeySearchGuidanceItem(queryText, settings, zh) {
  var topic = cleanSingleLine(queryText, 80) || 'AI';
  var title = zh
    ? 'X / 推特免密钥搜索协同指引'
    : 'X / Twitter Zero-Key Hybrid Workflow Guide';
  var content = zh
    ? [
        '[TYPE: guide | IMPORTABLE: NO]',
        '当前处于免密钥公开模式（未配置 X API Key' + (settings.watchlist ? '' : '，且未填写关注博主 watchlist') + '）。',
        '推荐 AI 立即执行混合检索流程：',
        '1. 先调用 Plip 内置 `web_search` 搜索 `site:x.com ' + topic + '`（或 `site:x.com/i/article ' + topic + '`）找到候选推文/长文章链接；',
        '2. 将找到的 `https://x.com/.../status/...` 链接传入 `search_knowledge_providers`，本插件会免密钥调用 FxTwitter 自动展开完整 X Article、连载 Thread 与外链文章；',
        '3. 也可直接传 `@博主名`（如 `@karpathy`）检索该博主的 X 长文章与近期推文，或在「设置 → 插件 → X 信息源 → 配置」填入关注博主列表或可选 API Key 开启站内按热度搜推。',
      ].join('\n')
    : [
        '[TYPE: guide | IMPORTABLE: NO]',
        'Running in zero-key public mode (no X API Key configured' + (settings.watchlist ? '' : ' and empty watchlist') + ').',
        'Recommended hybrid AI workflow:',
        '1. Call Plip built-in `web_search` with `site:x.com ' + topic + '` to discover candidate X post or X Article URLs;',
        '2. Pass discovered `https://x.com/.../status/...` URLs into `search_knowledge_providers` so this plugin extracts full X Articles, unrolled Threads, and expanded external links via FxTwitter;',
        '3. Or query `@handle` directly (e.g. `@karpathy`), or add a watchlist / optional API Key in Plugin Settings.',
      ].join('\n');

  return {
    title: title,
    content: content,
    kind: 'summary',
    score: 0.25,
  };
}

async function searchKnowledge(request) {
  var req = isPlainObject(request) ? request : {};
  var rawQuery = typeof req.query === 'string' ? req.query.trim() : '';
  var limit = typeof req.limit === 'number' && Number.isFinite(req.limit)
    ? Math.max(1, Math.min(20, Math.floor(req.limit)))
    : 8;
  var zh = safeLocaleIsChinese(req.locale);

  if (!rawQuery) {
    return { items: [] };
  }

  var settings = await readPluginSettings();
  var targets = extractQueryTargets(rawQuery);
  var keywordTokens = tokenizeKeywords(targets.keywordsText);

  // Route 1: Direct X/Twitter status URL(s) or explicit status ID(s) -> Full unabridged extraction
  if (targets.statusIds.length > 0) {
    var fetchedStatuses = await Promise.all(
      targets.statusIds.map(function (id) {
        return fetchStatusOrThread(id, settings).catch(function () { return null; });
      }),
    );
    var resolvedResources = fetchedStatuses.filter(Boolean);
    if (resolvedResources.length > 0) {
      await saveRecentCache(resolvedResources);
      var outItems = [];
      var fullTextMode = resolvedResources.length === 1;
      var maxPartsEach = fullTextMode ? Math.min(limit, 8) : Math.max(1, Math.floor(limit / resolvedResources.length));
      for (var s = 0; s < resolvedResources.length && outItems.length < limit; s += 1) {
        var converted = resourceToKnowledgeItems(resolvedResources[s], {
          zh: zh,
          fullTextMode: fullTextMode,
          maxParts: Math.min(maxPartsEach, limit - outItems.length),
          keywordTokens: keywordTokens,
        });
        for (var c = 0; c < converted.length && outItems.length < limit; c += 1) {
          outItems.push(converted[c]);
        }
      }
      return { items: outItems };
    }
    return { items: [] };
  }

  // Route 2: Explicit @handle / from:handle lookup -> Free FxTwitter articles + statuses
  if (targets.handles.length > 0) {
    var profileBatches = await Promise.all(
      targets.handles.map(function (handle) {
        return fetchProfileResources(handle, settings).catch(function () { return []; });
      }),
    );
    var merged = [];
    for (var pb = 0; pb < profileBatches.length; pb += 1) {
      for (var pi = 0; pi < profileBatches[pb].length; pi += 1) {
        merged.push(profileBatches[pb][pi]);
      }
    }

    var filtered = merged.filter(function (item) {
      return settings.includeShortTweets || item.importable;
    });

    if (keywordTokens.length > 0) {
      var kwMatched = filtered.filter(function (item) {
        var hay = (item.title + ' ' + item.bodyMarkdown).toLowerCase();
        return keywordTokens.some(function (tok) { return hay.indexOf(tok) !== -1; });
      });
      if (kwMatched.length > 0) {
        filtered = kwMatched;
      }
    }

    filtered.sort(function (a, b) {
      return computeResourceScore(b, keywordTokens) - computeResourceScore(a, keywordTokens);
    });

    var topProfile = filtered.slice(0, limit);
    if (topProfile.length > 0) {
      await saveRecentCache(topProfile);
      return {
        items: topProfile.map(function (res) {
          return resourceToKnowledgeItems(res, {
            zh: zh,
            fullTextMode: false,
            keywordTokens: keywordTokens,
          })[0];
        }),
      };
    }

    // If an API key is configured, fall back to in-platform search `from:<handle>`.
    var canUseApiForHandle = settings.hasApiKey && settings.searchMode !== 'public-only';
    if (canUseApiForHandle) {
      var handleQuery = targets.handles
        .map(function (h) { return 'from:' + h; })
        .join(' OR ');
      if (targets.keywordsText) {
        handleQuery = '(' + handleQuery + ') ' + targets.keywordsText;
      }
      var handleApiResult = settings.searchMode === 'twitterapi-compat'
        ? await searchWithTwitterApiCompat(handleQuery, settings)
        : await searchWithXApiV2(handleQuery, limit, settings);
      if (handleApiResult && handleApiResult.ok && handleApiResult.items.length > 0) {
        var apiFiltered = handleApiResult.items
          .filter(function (item) { return settings.includeShortTweets || item.importable; })
          .sort(function (a, b) { return computeResourceScore(b, keywordTokens) - computeResourceScore(a, keywordTokens); })
          .slice(0, limit);
        if (apiFiltered.length > 0) {
          await saveRecentCache(apiFiltered);
          return {
            items: apiFiltered.map(function (res) {
              return resourceToKnowledgeItems(res, {
                zh: zh,
                fullTextMode: false,
                keywordTokens: keywordTokens,
              })[0];
            }),
          };
        }
      }
    }

    // Zero-key hybrid fallback when FxTwitter profile endpoint has no articles or upstream 404/500.
    var primaryHandle = targets.handles[0];
    return {
      items: [
        {
          title: zh
            ? '未直接拉取到 @' + primaryHandle + ' 的公开列表（可改用混合检索）'
            : 'No public FxTwitter list returned for @' + primaryHandle + ' (use hybrid lookup)',
          content: zh
            ? [
                '[TYPE: guide | IMPORTABLE: NO]',
                'FxTwitter 公开接口暂未返回 @' + primaryHandle + ' 的公开 X 长文章或动态列表（可能账号无 X Article、用户名有误或上游时间线受限）。',
                '建议 AI 立即执行两步混合检索：',
                '1. 调用 `web_search` 搜索 `site:x.com/' + primaryHandle + (targets.keywordsText ? ' ' + targets.keywordsText : '') + '` 找到具体 `https://x.com/.../status/...` 链接；',
                '2. 将找到的 status 链接传入 `search_knowledge_providers`，本插件会直接调用 FxTwitter `/2/thread/{id}` 免密钥解析完整长文章或连载 Thread。',
              ].join('\n')
            : [
                '[TYPE: guide | IMPORTABLE: NO]',
                'FxTwitter public profile endpoints did not return items for @' + primaryHandle + ' (no X Articles, renamed handle, or upstream timeline limit).',
                'Recommended hybrid fallback:',
                '1. Call `web_search` with `site:x.com/' + primaryHandle + (targets.keywordsText ? ' ' + targets.keywordsText : '') + '` to find concrete `https://x.com/.../status/...` URLs;',
                '2. Pass those status URLs into `search_knowledge_providers` so X Source extracts the full X Article or unrolled Thread via `/2/thread/{id}`.',
              ].join('\n'),
          kind: 'summary',
          score: 0.25,
        },
      ],
    };
  }

  // Route 3: Free-text keyword search -> Optional API Key search and/or Watchlist scan
  var collected = [];
  var canUseApi = settings.hasApiKey && settings.searchMode !== 'public-only';

  if (canUseApi) {
    var apiResult;
    if (settings.searchMode === 'twitterapi-compat') {
      apiResult = await searchWithTwitterApiCompat(rawQuery, settings);
    } else {
      apiResult = await searchWithXApiV2(rawQuery, limit, settings);
    }
    if (apiResult && apiResult.ok && Array.isArray(apiResult.items)) {
      for (var ai = 0; ai < apiResult.items.length; ai += 1) {
        collected.push(apiResult.items[ai]);
      }
    } else if (apiResult && apiResult.errorCode && typeof host !== 'undefined' && host && host.log) {
      host.log.warn('X API search unavailable: ' + apiResult.errorCode);
    }
  }

  // Watchlist free scan when configured (especially helpful in hybrid/public-only mode)
  var watchlistHandles = parseWatchlistHandles(settings.watchlist);
  if (collected.length < limit && watchlistHandles.length > 0) {
    var watchBatches = await Promise.all(
      watchlistHandles.slice(0, 4).map(function (handle) {
        return fetchProfileResources(handle, settings).catch(function () { return []; });
      }),
    );
    var seenIds = Object.create(null);
    for (var ci = 0; ci < collected.length; ci += 1) {
      if (collected[ci].id) seenIds[collected[ci].id] = true;
    }
    for (var wb = 0; wb < watchBatches.length; wb += 1) {
      var list = watchBatches[wb];
      for (var wi = 0; wi < list.length; wi += 1) {
        var entry = list[wi];
        if (entry.id && seenIds[entry.id]) continue;
        if (keywordTokens.length > 0) {
          var text = (entry.title + ' ' + entry.author + ' ' + entry.bodyMarkdown).toLowerCase();
          var anyHit = keywordTokens.some(function (tok) { return text.indexOf(tok) !== -1; });
          if (!anyHit) continue;
        }
        if (entry.id) seenIds[entry.id] = true;
        collected.push(entry);
      }
    }
  }

  var visible = collected.filter(function (item) {
    return settings.includeShortTweets || item.importable;
  });

  visible.sort(function (a, b) {
    return computeResourceScore(b, keywordTokens) - computeResourceScore(a, keywordTokens);
  });

  if (visible.length > 0) {
    var chosen = visible.slice(0, limit);
    await saveRecentCache(chosen);
    return {
      items: chosen.map(function (res) {
        return resourceToKnowledgeItems(res, {
          zh: zh,
          fullTextMode: false,
          keywordTokens: keywordTokens,
        })[0];
      }),
    };
  }

  // Zero-key hybrid fallback: guide AI to pair built-in `web_search` (`site:x.com`) with FxTwitter extraction.
  if (!canUseApi) {
    return {
      items: [buildZeroKeySearchGuidanceItem(rawQuery, settings, zh)],
    };
  }

  return { items: [] };
}

async function renderCard(request) {
  var req = isPlainObject(request) ? request : {};
  var zh = safeLocaleIsChinese(req.locale);
  var query = cleanSingleLine(req.query || req.text || '', 240);
  var settings = await readPluginSettings();

  var items = [];
  if (query) {
    var targets = extractQueryTargets(query);
    if (targets.statusIds.length > 0) {
      var fetched = await fetchStatusOrThread(targets.statusIds[0], settings).catch(function () { return null; });
      if (fetched) {
        items = [fetched];
        await saveRecentCache(items);
      }
    } else if (targets.handles.length > 0) {
      var profileItems = await fetchProfileResources(targets.handles[0], settings).catch(function () { return []; });
      items = profileItems.slice(0, 6);
      if (items.length > 0) await saveRecentCache(items);
    }
  }

  if (items.length === 0) {
    items = await loadRecentCache();
  }

  var modeLabel = settings.hasApiKey && settings.searchMode !== 'public-only'
    ? (zh ? '混合增强模式（API + FxTwitter）' : 'Hybrid (API + FxTwitter)')
    : (zh ? '免密钥公开模式（FxTwitter）' : 'Zero-Key Mode (FxTwitter)');

  if (items.length === 0) {
    return {
      title: zh ? 'X 信息源' : 'X Source',
      spec: {
        version: 1,
        root: {
          type: 'card',
          title: zh ? 'X 信息源' : 'X Source',
          subtitle: query
            ? (zh ? '主题：' + query : 'Topic: ' + query)
            : (zh ? '让 AI 自动筛出长文章、Thread 与外链干货（短推不入库）' : 'Curate long X Articles, threads & linked essays (short tweets excluded)'),
          badge: modeLabel,
          tone: 'accent',
          children: [
            {
              type: 'text',
              variant: 'body',
              content: zh
                ? '直接在 AI 对话中贴入 x.com 链接、询问 @博主（如 @karpathy）或输入研究主题，AI 会优先提取 X 长文章、连载 Thread 与外链博客，并在确认审批后导入书架。'
                : 'Paste an x.com link, ask about an @handle (e.g. @karpathy), or search a topic in AI chat. Long articles & threads can be imported after your approval; short tweets stay in chat only.',
            },
            {
              type: 'action_bar',
              buttons: [
                {
                  label: zh ? '搜近期 AI 长文' : 'Find AI Long Reads',
                  variant: 'primary',
                  action: {
                    type: 'send_prompt',
                    prompt: zh
                      ? '请先用联网搜索 site:x.com 找几篇近期高质量 AI Agent 长文章或 Thread，再用 X 信息源解析全文，只把真正有深度的长文章推荐入库（短推不入库）。'
                      : 'Use web search on site:x.com to find recent high-signal AI Agent long articles or threads, inspect them via X Source, and recommend only substantial long-form reads to save to the library.',
                  },
                },
              ],
            },
          ],
        },
      },
    };
  }

  var importableItems = items.filter(function (it) { return Boolean(it.importable); });
  var shortCount = items.length - importableItems.length;

  var rows = items.slice(0, 6).map(function (it) {
    return [
      cleanSingleLine(it.title, 48) || '-',
      resourceTypeLabel(it.resourceType, zh),
      cleanSingleLine(it.author, 28) || '-',
      it.importable
        ? (zh ? '建议入库' : 'Importable')
        : (zh ? '短推不入库' : 'Skip (short)'),
    ];
  });

  var buttons = [];
  var primaryImportable = importableItems[0];
  if (primaryImportable && isSafePublicHttpsUrl(primaryImportable.url)) {
    buttons.push({
      label: zh ? '导入首篇长文' : 'Import Top Long Read',
      variant: 'primary',
      action: {
        type: 'send_prompt',
        prompt: zh
          ? '请解析并把这篇长文章导入我的书架：' + primaryImportable.url + '（标题：' + cleanSingleLine(primaryImportable.title, 60) + '）'
          : 'Please inspect and import this long-form article into my library: ' + primaryImportable.url + ' (Title: ' + cleanSingleLine(primaryImportable.title, 60) + ')',
      },
    });
    buttons.push({
      label: zh ? '打开原文链接' : 'Open Source',
      variant: 'secondary',
      action: {
        type: 'open_url',
        url: primaryImportable.url,
      },
    });
  } else if (items[0] && isSafePublicHttpsUrl(items[0].url)) {
    buttons.push({
      label: zh ? '查看原帖' : 'Open Post',
      variant: 'secondary',
      action: {
        type: 'open_url',
        url: items[0].url,
      },
    });
  }

  var children = [
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'sm',
      children: [
        {
          type: 'stat',
          label: zh ? '可入库长文 / 外链' : 'Importable Long Reads',
          value: String(importableItems.length),
        },
        {
          type: 'stat',
          label: zh ? '短推（已过滤不入库）' : 'Short Tweets (Ref Only)',
          value: String(shortCount),
        },
      ],
    },
    {
      type: 'comparison_table',
      caption: zh ? '近期解析的 X / 推特资源清单' : 'Recently Inspected X / Twitter Resources',
      headers: zh ? ['标题 / 摘要', '类型', '作者', '入库建议'] : ['Title / Excerpt', 'Type', 'Author', 'Import'],
      rows: rows,
    },
  ];

  if (buttons.length > 0) {
    children.push({
      type: 'action_bar',
      buttons: buttons,
    });
  }

  return {
    title: zh ? 'X 信息源摘要' : 'X Source Digest',
    spec: {
      version: 1,
      root: Object.assign(
        {
          type: 'card',
          title: zh ? 'X 信息源摘要' : 'X Source Digest',
          badge: modeLabel,
          tone: importableItems.length > 0 ? 'accent' : 'neutral',
          children: children,
        },
        query ? { subtitle: zh ? '检索：' + query : 'Query: ' + query } : {},
      ),
    },
  };
}

module.exports = {
  searchKnowledge: searchKnowledge,
  renderCard: renderCard,
};
