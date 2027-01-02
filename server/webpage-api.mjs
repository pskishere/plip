import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import {
  ApiError,
  assertSameOrigin,
  createRequestAbort,
  isPrivateIp,
  sendJson,
  verifyPublicUrl,
} from './http-guard.mjs';

export { isPrivateIp };

const MAX_WEB_PAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_API_USER_AGENT = 'Plip/1.0 (+https://plip.ycheung.cn)';

const X_HOSTS = new Set([
  'x.com',
  'twitter.com',
  'fxtwitter.com',
  'vxtwitter.com',
  'fixupx.com',
  'fixvx.com',
]);

const PROXY_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_PROXY',
]);

function sniffCharset(contentType, bytes) {
  const headerMatch = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType || '');
  if (headerMatch?.[1]) return headerMatch[1].trim();
  const sample = Buffer.from(bytes.subarray(0, Math.min(4096, bytes.length))).toString('latin1');
  const metaMatch =
    /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(sample) ||
    /<meta[^>]+http-equiv=["']?content-type["']?[^>]+charset\s*=\s*([a-z0-9._-]+)/i.exec(sample);
  return metaMatch?.[1]?.trim() || 'utf-8';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URL
  }
  return '';
}

function hasConfiguredEnvProxy(env = process.env) {
  if (!env) return false;
  const flag = String(env.NODE_USE_ENV_PROXY || '').trim().toLowerCase();
  if (!flag || flag === '0' || flag === 'false') return false;
  return Boolean(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy,
  );
}

function collectErrorSignals(err, out = { codes: new Set(), messages: [] }, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 5) return out;
  if (typeof err.code === 'string' && err.code) out.codes.add(err.code);
  if (typeof err.message === 'string' && err.message) out.messages.push(err.message);
  if (err.cause) collectErrorSignals(err.cause, out, depth + 1);
  if (Array.isArray(err.errors)) {
    for (const nested of err.errors) {
      collectErrorSignals(nested, out, depth + 1);
    }
  }
  return out;
}

export function isProxyConnectionFailure(err, env = process.env) {
  if (!hasConfiguredEnvProxy(env) || !err) return false;
  if (err.name === 'AbortError') return false;
  const { codes, messages } = collectErrorSignals(err);
  for (const code of codes) {
    if (PROXY_FAILURE_CODES.has(code)) return true;
  }
  return messages.some((msg) => /proxy|tunnel/i.test(msg));
}

function createSafeLookup(lookupFn = dns.lookup) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : options;
    const cb = typeof options === 'function' ? options : callback;
    const wantAll = Boolean(opts?.all);
    const bare = String(hostname || '').replace(/^\[|\]$/g, '');
    if (net.isIP(bare)) {
      if (isPrivateIp(bare)) {
        cb(Object.assign(new Error('Unsupported webpage URL'), { code: 'PLIP_PRIVATE_HOST' }));
        return;
      }
      const family = net.isIPv6(bare) ? 6 : 4;
      if (wantAll) cb(null, [{ address: bare, family }]);
      else cb(null, bare, family);
      return;
    }
    void lookupFn(bare, { all: true }).then(
      (records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' }));
          return;
        }
        if (records.some((record) => isPrivateIp(record.address))) {
          cb(Object.assign(new Error('Unsupported webpage URL'), { code: 'PLIP_PRIVATE_HOST' }));
          return;
        }
        const familyFilter = opts?.family === 4 || opts?.family === 6 ? opts.family : 0;
        const filtered = familyFilter ? records.filter((record) => record.family === familyFilter) : records;
        // Prefer IPv4 first so hosts on IPv4-only networks don't stall on unreachable IPv6 routes.
        const ordered = (filtered.length ? filtered : records)
          .slice()
          .sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
        if (wantAll) {
          cb(null, ordered);
        } else {
          cb(null, ordered[0].address, ordered[0].family);
        }
      },
      (err) => cb(err),
    );
  };
}

async function readCappedBuffer(response, maxBytes = MAX_WEB_PAGE_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return Buffer.from(await response.arrayBuffer()).subarray(0, maxBytes);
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
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(Buffer.from(slice));
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function fetchDirectBuffer(targetUrl, { headers, signal, maxBytes = MAX_WEB_PAGE_BYTES, lookup = dns.lookup }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      return;
    }
    const transport = targetUrl.protocol === 'https:' ? https : http;
    let settled = false;
    let req = null;
    let activeRes = null;
    let activeStream = null;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      if (activeStream && !activeStream.destroyed) activeStream.destroy();
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      if (req && !req.destroyed) req.destroy();
      finishReject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req = transport.request(
      targetUrl,
      {
        method: 'GET',
        // Bypass http/https.globalAgent so NODE_USE_ENV_PROXY=1 does not route the direct fallback back through an unreachable proxy.
        agent: false,
        headers: {
          'Accept-Encoding': 'gzip, deflate, br',
          ...headers,
        },
        lookup: createSafeLookup(lookup),
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode || 502;
        const responseHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (Array.isArray(val)) {
            for (const item of val) responseHeaders.append(key, item);
          } else if (typeof val === 'string') {
            responseHeaders.set(key, val);
          }
        }

        if (status >= 300 && status < 400) {
          res.resume();
          finishResolve({ status, headers: responseHeaders, body: Buffer.alloc(0) });
          return;
        }

        const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
        let stream = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          stream = res.pipe(zlib.createGunzip());
        } else if (encoding === 'deflate') {
          stream = res.pipe(zlib.createInflate());
        } else if (encoding === 'br') {
          stream = res.pipe(zlib.createBrotliDecompress());
        }
        activeStream = stream;

        const chunks = [];
        let total = 0;
        let rawBytes = 0;
        let capped = false;
        const maxRawBytes = maxBytes * 2;

        if (stream !== res) {
          res.on('data', (rawChunk) => {
            rawBytes += rawChunk.byteLength;
            if (rawBytes > maxRawBytes && !capped) {
              capped = true;
              stream.destroy();
              res.destroy();
              finishResolve({ status, headers: responseHeaders, body: Buffer.concat(chunks, total) });
            }
          });
          res.on('error', (err) => {
            if (!capped) finishReject(err);
          });
        }

        stream.on('data', (chunk) => {
          if (capped || settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.byteLength === 0) return;
          const remaining = maxBytes - total;
          const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
          chunks.push(slice);
          total += slice.byteLength;
          if (total >= maxBytes) {
            capped = true;
            if (stream !== res) stream.destroy();
            res.destroy();
            finishResolve({ status, headers: responseHeaders, body: Buffer.concat(chunks, total) });
          }
        });
        stream.on('end', () => {
          finishResolve({ status, headers: responseHeaders, body: Buffer.concat(chunks, total) });
        });
        stream.on('error', (err) => {
          if (capped) {
            finishResolve({ status, headers: responseHeaders, body: Buffer.concat(chunks, total) });
          } else {
            finishReject(err);
          }
        });
      },
    );

    req.on('error', (err) => {
      if (err?.code === 'PLIP_PRIVATE_HOST') {
        finishReject(new ApiError('Unsupported webpage URL', 400));
      } else {
        finishReject(err);
      }
    });
    req.end();
  });
}

async function fetchSingleHop(
  targetUrl,
  {
    headers,
    signal,
    maxBytes = MAX_WEB_PAGE_BYTES,
    fetchImpl = fetch,
    directFetchImpl,
    lookup = dns.lookup,
    env = process.env,
    skipProxy = false,
  },
) {
  if (!(await verifyPublicUrl(targetUrl, { lookup }))) {
    throw new ApiError('Unsupported webpage URL', 400);
  }

  const effectiveDirect = directFetchImpl || (fetchImpl === fetch ? fetchDirectBuffer : null);
  const useDirectDirectly = skipProxy && Boolean(effectiveDirect);
  if (!useDirectDirectly) {
    try {
      const upstream = await fetchImpl(targetUrl.toString(), {
        signal,
        redirect: 'manual',
        headers,
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        if (upstream.body?.cancel) await upstream.body.cancel().catch(() => {});
        return {
          status: upstream.status,
          headers: upstream.headers,
          body: Buffer.alloc(0),
          fellBackToDirect: false,
        };
      }
      const body = await readCappedBuffer(upstream, maxBytes);
      return {
        status: upstream.status,
        headers: upstream.headers,
        body,
        fellBackToDirect: false,
      };
    } catch (err) {
      if (
        !effectiveDirect ||
        !isProxyConnectionFailure(err, env) ||
        signal?.aborted
      ) {
        throw err;
      }
    }
  }

  const direct = await effectiveDirect(targetUrl, { headers, signal, maxBytes, lookup });
  return {
    status: direct.status,
    headers: direct.headers,
    body: direct.body,
    fellBackToDirect: true,
  };
}

export function parseXStatusUrl(urlObj) {
  if (!urlObj || (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:')) return null;
  if (urlObj.username || urlObj.password) return null;
  if (urlObj.port && urlObj.port !== '443' && urlObj.port !== '80') return null;
  const host = urlObj.hostname
    .toLowerCase()
    .replace(/^(?:www|mobile|m)\./, '');
  if (!X_HOSTS.has(host)) return null;

  const path = urlObj.pathname;
  const iStatus = /^\/i\/(?:web\/)?status(?:es)?\/(\d{1,25})(?:\/|$)/i.exec(path);
  if (iStatus) {
    return { username: 'i', id: iStatus[1], isArticlePath: false };
  }
  const userStatus = /^\/([A-Za-z0-9_]{1,20})\/(status|statuses|article)\/(\d{1,25})(?:\/|$)/i.exec(path);
  if (userStatus) {
    const username = userStatus[1];
    const seg = userStatus[2].toLowerCase();
    // `/i/article/<article_id>` carries an internal article ID rather than a status ID.
    if (seg === 'article' && username.toLowerCase() === 'i') return null;
    return {
      username,
      id: userStatus[3],
      isArticlePath: seg === 'article',
    };
  }
  return null;
}

function normalizeEntityMap(rawEntityMap) {
  const map = new Map();
  if (Array.isArray(rawEntityMap)) {
    for (const entry of rawEntityMap) {
      if (entry && entry.key !== undefined && entry.value) {
        map.set(String(entry.key), entry.value);
      }
    }
  } else if (rawEntityMap && typeof rawEntityMap === 'object') {
    for (const [key, value] of Object.entries(rawEntityMap)) {
      if (value && typeof value === 'object') {
        map.set(String(key), value.value || value);
      }
    }
  }
  return map;
}

function codePointToUtf16Index(text, codePointIndex) {
  let utf16 = 0;
  let cp = 0;
  for (const ch of text) {
    if (cp >= codePointIndex) break;
    utf16 += ch.length;
    cp += 1;
  }
  return utf16;
}

function adjustFacetIndicesToUtf16(text, facets) {
  if (!Array.isArray(facets) || facets.length === 0) return [];
  if (!/[\uD800-\uDBFF]/.test(text)) return facets;
  return facets.map((facet) => {
    if (!Array.isArray(facet?.indices) || facet.indices.length < 2) return facet;
    return {
      ...facet,
      indices: [
        codePointToUtf16Index(text, facet.indices[0]),
        codePointToUtf16Index(text, facet.indices[1]),
      ],
    };
  });
}

function renderSegmentedInlineHtml(text, spans) {
  if (!text) return '';
  if (!spans || spans.length === 0) {
    return escapeHtml(text).replace(/\r?\n/g, '<br>');
  }

  // Split at all span boundaries so overlapping inline ranges still emit valid nested HTML.
  const boundaries = new Set([0, text.length]);
  const validSpans = [];
  for (const span of spans) {
    const start = Math.max(0, Math.min(text.length, Math.floor(span.start)));
    const end = Math.max(0, Math.min(text.length, Math.floor(span.end)));
    if (end > start) {
      boundaries.add(start);
      boundaries.add(end);
      validSpans.push({ ...span, start, end });
    }
  }
  if (validSpans.length === 0) {
    return escapeHtml(text).replace(/\r?\n/g, '<br>');
  }

  const points = Array.from(boundaries).sort((a, b) => a - b);
  let out = '';
  for (let i = 0; i < points.length - 1; i += 1) {
    const segStart = points[i];
    const segEnd = points[i + 1];
    if (segEnd <= segStart) continue;
    const rawSlice = text.slice(segStart, segEnd);
    const active = validSpans.filter((s) => s.start <= segStart && s.end >= segEnd);
    const linkSpan = active.find((s) => s.kind === 'link');
    const styleKinds = new Set(active.filter((s) => s.kind !== 'link').map((s) => s.kind));
    let piece = escapeHtml(rawSlice).replace(/\r?\n/g, '<br>');
    if (styleKinds.has('code')) piece = `<code>${piece}</code>`;
    if (styleKinds.has('strike')) piece = `<s>${piece}</s>`;
    if (styleKinds.has('italic')) piece = `<em>${piece}</em>`;
    if (styleKinds.has('bold')) piece = `<strong>${piece}</strong>`;
    if (linkSpan?.href) piece = `<a href="${escapeHtml(linkSpan.href)}">${piece}</a>`;
    out += piece;
  }
  return out;
}

function collectDraftSpans(block, entityMap) {
  const spans = [];
  const linkedRanges = [];
  const overlapsLink = (start, end) =>
    linkedRanges.some(([ls, le]) => start < le && end > ls);

  if (Array.isArray(block.inlineStyleRanges)) {
    for (const range of block.inlineStyleRanges) {
      if (!range || typeof range.offset !== 'number' || typeof range.length !== 'number') continue;
      const style = String(range.style || '').toLowerCase();
      let kind = '';
      if (style === 'bold') kind = 'bold';
      else if (style === 'italic') kind = 'italic';
      else if (style === 'code') kind = 'code';
      else if (style === 'strikethrough') kind = 'strike';
      if (kind) {
        spans.push({ start: range.offset, end: range.offset + range.length, kind });
      }
    }
  }

  if (Array.isArray(block.entityRanges)) {
    for (const range of block.entityRanges) {
      if (!range || typeof range.offset !== 'number' || typeof range.length !== 'number') continue;
      const entity = entityMap.get(String(range.key));
      if (!entity) continue;
      const entityType = String(entity.type || '').toUpperCase();
      if (entityType === 'LINK') {
        const href = safeHttpUrl(entity.data?.url);
        if (href) {
          const start = range.offset;
          const end = range.offset + range.length;
          spans.push({ start, end, kind: 'link', href });
          linkedRanges.push([start, end]);
        }
      }
    }
  }

  if (Array.isArray(block.data?.mentions)) {
    for (const mention of block.data.mentions) {
      if (
        typeof mention?.fromIndex !== 'number' ||
        typeof mention?.toIndex !== 'number' ||
        typeof mention?.text !== 'string'
      ) continue;
      if (overlapsLink(mention.fromIndex, mention.toIndex)) continue;
      const handle = mention.text.trim().replace(/^@/, '');
      if (/^[A-Za-z0-9_]{1,20}$/.test(handle)) {
        spans.push({
          start: mention.fromIndex,
          end: mention.toIndex,
          kind: 'link',
          href: `https://x.com/${handle}`,
        });
        linkedRanges.push([mention.fromIndex, mention.toIndex]);
      }
    }
  }

  if (Array.isArray(block.data?.urls)) {
    for (const urlItem of block.data.urls) {
      if (
        typeof urlItem?.fromIndex !== 'number' ||
        typeof urlItem?.toIndex !== 'number'
      ) continue;
      if (overlapsLink(urlItem.fromIndex, urlItem.toIndex)) continue;
      const href = safeHttpUrl(urlItem.expanded_url || urlItem.url || urlItem.text);
      if (href) {
        spans.push({
          start: urlItem.fromIndex,
          end: urlItem.toIndex,
          kind: 'link',
          href,
        });
        linkedRanges.push([urlItem.fromIndex, urlItem.toIndex]);
      }
    }
  }

  return spans;
}

function renderDraftParagraphs(block, entityMap) {
  const text = String(block.text || '');
  if (!text.trim()) return [];
  const spans = collectDraftSpans(block, entityMap);
  const paragraphs = [];
  const splitter = /\r?\n[ \t]*\r?\n+/g;
  let lastIndex = 0;
  let match;
  const pushSegment = (start, end) => {
    const slice = text.slice(start, end);
    const trimmedStartOffset = slice.length - slice.trimStart().length;
    const trimmed = slice.trim();
    if (!trimmed) return;
    const adjStart = start + trimmedStartOffset;
    const adjEnd = adjStart + trimmed.length;
    const clipped = spans
      .map((s) => ({
        ...s,
        start: Math.max(adjStart, s.start) - adjStart,
        end: Math.min(adjEnd, s.end) - adjStart,
      }))
      .filter((s) => s.end > s.start);
    paragraphs.push(`<p>${renderSegmentedInlineHtml(trimmed, clipped)}</p>`);
  };
  while ((match = splitter.exec(text)) !== null) {
    pushSegment(lastIndex, match.index);
    lastIndex = match.index + match[0].length;
  }
  pushSegment(lastIndex, text.length);
  return paragraphs;
}

function renderDraftInline(block, entityMap) {
  const text = String(block.text || '');
  if (!text.trim()) return '';
  return renderSegmentedInlineHtml(text, collectDraftSpans(block, entityMap));
}

function renderAtomicBlock(block, entityMap, mediaById) {
  if (!Array.isArray(block.entityRanges) || block.entityRanges.length === 0) return '';
  const entity = entityMap.get(String(block.entityRanges[0].key));
  if (!entity) return '';
  const type = String(entity.type || '').toUpperCase();

  if (type === 'DIVIDER') {
    return '<hr>';
  }

  if (type === 'MARKDOWN') {
    const raw = String(entity.data?.markdown || '').trim();
    if (!raw) return '';
    const fence = /^```([a-zA-Z0-9_+#.-]*)\r?\n([\s\S]*?)\r?\n?```$/.exec(raw);
    if (fence) {
      const lang = fence[1];
      const code = fence[2];
      const langAttr = lang ? ` class="language-${escapeHtml(lang)}" data-lang="${escapeHtml(lang)}"` : '';
      return `<pre><code${langAttr}>${escapeHtml(code)}</code></pre>`;
    }
    return `<pre><code>${escapeHtml(raw)}</code></pre>`;
  }

  if (type === 'MEDIA') {
    const mediaItems = Array.isArray(entity.data?.mediaItems) ? entity.data.mediaItems : [];
    const caption = typeof entity.data?.caption === 'string' ? entity.data.caption.trim() : '';
    const elements = [];
    for (const item of mediaItems) {
      const media = mediaById.get(String(item?.mediaId ?? item?.media_id ?? ''));
      const info = media?.media_info;
      if (!info) continue;
      if (info.__typename === 'ApiImage' || info.original_img_url) {
        const src = safeHttpUrl(info.original_img_url);
        if (src) {
          const widthAttr = Number.isFinite(info.original_img_width) ? ` width="${Math.round(info.original_img_width)}"` : '';
          const heightAttr = Number.isFinite(info.original_img_height) ? ` height="${Math.round(info.original_img_height)}"` : '';
          elements.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(caption)}"${widthAttr}${heightAttr}>`);
        }
      } else if (info.__typename === 'ApiVideo' || info.__typename === 'ApiGif') {
        const variants = Array.isArray(info.variants)
          ? info.variants
              .filter((v) => v?.content_type === 'video/mp4' && safeHttpUrl(v.url))
              .sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0))
          : [];
        const videoSrc = variants[0] ? safeHttpUrl(variants[0].url) : '';
        const posterSrc = safeHttpUrl(info.preview_image?.original_img_url);
        if (videoSrc) {
          const posterAttr = posterSrc ? ` poster="${escapeHtml(posterSrc)}"` : '';
          elements.push(`<video src="${escapeHtml(videoSrc)}"${posterAttr} controls></video>`);
        } else if (posterSrc) {
          elements.push(`<img src="${escapeHtml(posterSrc)}" alt="${escapeHtml(caption)}">`);
        }
      }
    }
    if (elements.length === 0) {
      return caption ? `<figure><figcaption>${escapeHtml(caption)}</figcaption></figure>` : '';
    }
    if (caption) {
      return `<figure>${elements.join('\n')}<figcaption>${escapeHtml(caption)}</figcaption></figure>`;
    }
    return elements.map((el) => `<figure>${el}</figure>`).join('\n');
  }

  if (type === 'TWEET') {
    const tweetId = String(entity.data?.tweetId || '').trim();
    if (/^\d{1,25}$/.test(tweetId)) {
      const tweetUrl = `https://x.com/i/status/${tweetId}`;
      return `<blockquote><p><a href="${tweetUrl}">${tweetUrl}</a></p></blockquote>`;
    }
  }

  return '';
}

function renderTweetBodyHtml(tweet) {
  const rawText = String(tweet.raw_text?.text || tweet.text || '');
  const rawFacets = Array.isArray(tweet.raw_text?.facets)
    ? tweet.raw_text.facets.filter((f) => f && f.type !== 'media')
    : [];
  const facets = adjustFacetIndicesToUtf16(rawText, rawFacets);

  const spans = [];
  for (const facet of facets) {
    if (!Array.isArray(facet?.indices) || facet.indices.length < 2) continue;
    const [start, end] = facet.indices;
    if (facet.type === 'bold') {
      spans.push({ start, end, kind: 'bold' });
    } else if (facet.type === 'italic') {
      spans.push({ start, end, kind: 'italic' });
    } else if (facet.type === 'mention' && typeof facet.text === 'string') {
      const handle = facet.text.trim().replace(/^@/, '');
      if (/^[A-Za-z0-9_]{1,20}$/.test(handle)) {
        spans.push({ start, end, kind: 'link', href: `https://x.com/${handle}` });
      }
    } else if (facet.type === 'url') {
      const href = safeHttpUrl(facet.replacement || facet.original);
      if (href) spans.push({ start, end, kind: 'link', href });
    }
  }

  const parts = [];
  const splitter = /\r?\n[ \t]*\r?\n+/g;
  let lastIndex = 0;
  let match;
  const pushPara = (start, end) => {
    const slice = rawText.slice(start, end);
    const trimmed = slice.trim();
    if (!trimmed) return;
    const leadingWs = slice.length - slice.trimStart().length;
    const isQuote = trimmed.startsWith('>');
    const innerText = isQuote ? trimmed.slice(1).trimStart() : trimmed;
    const quoteStripLen = isQuote ? trimmed.length - innerText.length : 0;
    const adjStart = start + leadingWs + quoteStripLen;
    const adjEnd = adjStart + innerText.length;
    const clipped = spans
      .map((s) => ({
        ...s,
        start: Math.max(adjStart, s.start) - adjStart,
        end: Math.min(adjEnd, s.end) - adjStart,
      }))
      .filter((s) => s.end > s.start);
    const rendered = renderSegmentedInlineHtml(innerText, clipped);
    parts.push(isQuote ? `<blockquote><p>${rendered}</p></blockquote>` : `<p>${rendered}</p>`);
  };
  while ((match = splitter.exec(rawText)) !== null) {
    pushPara(lastIndex, match.index);
    lastIndex = match.index + match[0].length;
  }
  pushPara(lastIndex, rawText.length);

  if (Array.isArray(tweet.media?.photos)) {
    for (const photo of tweet.media.photos) {
      const src = safeHttpUrl(photo?.url);
      if (!src) continue;
      const alt = typeof photo.altText === 'string' ? photo.altText.trim() : '';
      const widthAttr = Number.isFinite(photo.width) ? ` width="${Math.round(photo.width)}"` : '';
      const heightAttr = Number.isFinite(photo.height) ? ` height="${Math.round(photo.height)}"` : '';
      parts.push(`<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${widthAttr}${heightAttr}></figure>`);
    }
  }

  if (Array.isArray(tweet.media?.videos)) {
    for (const video of tweet.media.videos) {
      const src = safeHttpUrl(video?.url);
      const poster = safeHttpUrl(video?.thumbnail_url);
      if (src) {
        const posterAttr = poster ? ` poster="${escapeHtml(poster)}"` : '';
        parts.push(`<figure><video src="${escapeHtml(src)}"${posterAttr} controls></video></figure>`);
      } else if (poster) {
        parts.push(`<figure><img src="${escapeHtml(poster)}" alt=""></figure>`);
      }
    }
  }

  if (tweet.quote && typeof tweet.quote === 'object') {
    const qAuthorName = String(tweet.quote.author?.name || '').trim();
    const qHandle = String(tweet.quote.author?.screen_name || '').trim();
    const qHeading = qAuthorName && qHandle
      ? `${qAuthorName} (@${qHandle})`
      : qHandle ? `@${qHandle}` : qAuthorName;
    const qInner = renderTweetBodyHtml({ ...tweet.quote, quote: null });
    if (qHeading || qInner) {
      parts.push(
        `<blockquote>${qHeading ? `<p><strong>${escapeHtml(qHeading)}</strong></p>` : ''}${qInner}</blockquote>`,
      );
    }
  }

  return parts.join('\n');
}

function toIsoDate(raw) {
  if (!raw) return '';
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '';
}

function wrapXHtmlDocument({
  title,
  description,
  screenName,
  displayName,
  canonicalUrl,
  publishedIso,
  coverImage,
  lang,
  bodyHtml,
}) {
  const safeHandle = String(screenName || '').trim().replace(/^@/, '');
  const safeDisplay = String(displayName || '').trim() || (safeHandle ? `@${safeHandle}` : 'X');
  const safeCanonical = safeHttpUrl(canonicalUrl) || 'https://x.com/';
  const safeCover = safeHttpUrl(coverImage);
  const safeLang = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(String(lang || '').trim())
    ? String(lang).trim()
    : 'en';

  const metaTags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:site_name" content="X (Twitter)">`,
    `<link rel="canonical" href="${escapeHtml(safeCanonical)}">`,
  ];
  if (description) {
    metaTags.push(`<meta property="og:description" content="${escapeHtml(description)}">`);
  }
  if (safeCover) {
    metaTags.push(`<meta property="og:image" content="${escapeHtml(safeCover)}">`);
  }
  if (safeHandle) {
    metaTags.push(`<meta name="twitter:creator" content="@${escapeHtml(safeHandle)}">`);
  }
  if (publishedIso) {
    metaTags.push(`<meta property="article:published_time" content="${escapeHtml(publishedIso)}">`);
  }

  const authorHeader = safeHandle
    ? `<header><a href="/${escapeHtml(safeHandle)}">${escapeHtml(safeDisplay)}</a></header>`
    : `<header><span>${escapeHtml(safeDisplay)}</span></header>`;

  return `<!doctype html>
<html lang="${escapeHtml(safeLang)}">
<head>
<meta charset="utf-8">
${metaTags.join('\n')}
</head>
<body>
<article>
${authorHeader}
<h1 class="font-article">${escapeHtml(title)}</h1>
<div class="x-article-body">
${bodyHtml}
</div>
</article>
</body>
</html>`;
}

export function renderFxTwitterDocument(payload, fallbackUrl) {
  const tweet = payload?.tweet;
  if (!tweet || typeof tweet !== 'object') return null;

  const screenName = String(tweet.author?.screen_name || '').trim();
  const displayName = String(tweet.author?.name || '').trim();
  const canonicalUrl = safeHttpUrl(tweet.url) || safeHttpUrl(fallbackUrl) || 'https://x.com/';
  const lang = tweet.lang || 'en';
  const article = tweet.article;

  if (article && Array.isArray(article.content?.blocks) && article.content.blocks.length > 0) {
    const entityMap = normalizeEntityMap(article.content.entityMap);
    const mediaById = new Map();
    if (Array.isArray(article.media_entities)) {
      for (const m of article.media_entities) {
        if (m && m.media_id !== undefined) {
          mediaById.set(String(m.media_id), m);
        }
      }
    }

    const blocks = article.content.blocks;
    const parts = [];
    for (let i = 0; i < blocks.length; ) {
      const block = blocks[i];
      if (!block || typeof block !== 'object') {
        i += 1;
        continue;
      }
      if (block.type === 'unordered-list-item' || block.type === 'ordered-list-item') {
        const listType = block.type;
        const tag = listType === 'ordered-list-item' ? 'ol' : 'ul';
        const items = [];
        while (i < blocks.length && blocks[i]?.type === listType) {
          const rendered = renderDraftInline(blocks[i], entityMap);
          if (rendered) items.push(`<li>${rendered}</li>`);
          i += 1;
        }
        if (items.length > 0) parts.push(`<${tag}>${items.join('')}</${tag}>`);
        continue;
      }
      if (block.type === 'code-block') {
        const lines = [];
        while (i < blocks.length && blocks[i]?.type === 'code-block') {
          lines.push(String(blocks[i].text || ''));
          i += 1;
        }
        parts.push(`<pre><code>${escapeHtml(lines.join('\n'))}</code></pre>`);
        continue;
      }
      switch (block.type) {
        case 'header-one':
        case 'header-two': {
          const rendered = renderDraftInline(block, entityMap);
          if (rendered) parts.push(`<h2>${rendered}</h2>`);
          break;
        }
        case 'header-three': {
          const rendered = renderDraftInline(block, entityMap);
          if (rendered) parts.push(`<h3>${rendered}</h3>`);
          break;
        }
        case 'header-four':
        case 'header-five':
        case 'header-six': {
          const rendered = renderDraftInline(block, entityMap);
          if (rendered) parts.push(`<h4>${rendered}</h4>`);
          break;
        }
        case 'blockquote': {
          const rendered = renderDraftInline(block, entityMap);
          if (rendered) parts.push(`<blockquote><p>${rendered}</p></blockquote>`);
          break;
        }
        case 'atomic': {
          const rendered = renderAtomicBlock(block, entityMap, mediaById);
          if (rendered) parts.push(rendered);
          break;
        }
        default: {
          parts.push(...renderDraftParagraphs(block, entityMap));
          break;
        }
      }
      i += 1;
    }

    const title = String(article.title || '').trim() ||
      (displayName ? `${displayName} on X` : screenName ? `@${screenName} on X` : 'X Article');
    const coverImage = safeHttpUrl(article.cover_media?.media_info?.original_img_url);
    const publishedIso = toIsoDate(article.created_at) || toIsoDate(tweet.created_at);

    return {
      finalUrl: canonicalUrl,
      html: wrapXHtmlDocument({
        title,
        description: '',
        screenName,
        displayName,
        canonicalUrl,
        publishedIso,
        coverImage,
        lang,
        bodyHtml: parts.join('\n'),
      }),
    };
  }

  const bodyHtml = renderTweetBodyHtml(tweet);
  if (!bodyHtml) return null;
  const title =
    (article?.title && String(article.title).trim()) ||
    (displayName && screenName ? `${displayName} (@${screenName}) on X` : screenName ? `@${screenName} on X` : 'Post on X');
  const coverImage =
    safeHttpUrl(article?.cover_media?.media_info?.original_img_url) ||
    safeHttpUrl(tweet.media?.photos?.[0]?.url);
  const publishedIso = toIsoDate(tweet.created_at);

  return {
    finalUrl: canonicalUrl,
    html: wrapXHtmlDocument({
      title,
      description: '',
      screenName,
      displayName,
      canonicalUrl,
      publishedIso,
      coverImage,
      lang,
      bodyHtml,
    }),
  };
}

export function renderVxTwitterDocument(payload, fallbackUrl) {
  if (!payload || typeof payload !== 'object' || (!payload.text && !payload.article)) return null;
  const screenName = String(payload.user_screen_name || '').trim();
  const displayName = String(payload.user_name || '').trim();
  const canonicalUrl = safeHttpUrl(payload.tweetURL) || safeHttpUrl(fallbackUrl) || 'https://x.com/';
  const parts = [];

  if (payload.article?.preview_text) {
    for (const para of String(payload.article.preview_text).split(/\r?\n\s*\r?\n+/)) {
      const clean = para.trim();
      if (clean) parts.push(`<p>${escapeHtml(clean).replace(/\r?\n/g, '<br>')}</p>`);
    }
  } else if (payload.text) {
    for (const para of String(payload.text).split(/\r?\n\s*\r?\n+/)) {
      const clean = para.trim();
      if (clean) parts.push(`<p>${escapeHtml(clean).replace(/\r?\n/g, '<br>')}</p>`);
    }
  }

  if (Array.isArray(payload.media_extended)) {
    for (const media of payload.media_extended) {
      const src = safeHttpUrl(media?.url);
      if (!src) continue;
      if (media.type === 'image') {
        const alt = typeof media.altText === 'string' ? media.altText : '';
        parts.push(`<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"></figure>`);
      } else if (media.type === 'video' || media.type === 'gif') {
        const poster = safeHttpUrl(media.thumbnail_url);
        const posterAttr = poster ? ` poster="${escapeHtml(poster)}"` : '';
        parts.push(`<figure><video src="${escapeHtml(src)}"${posterAttr} controls></video></figure>`);
      }
    }
  }

  if (parts.length === 0) return null;
  const title =
    (payload.article?.title && String(payload.article.title).trim()) ||
    (displayName && screenName ? `${displayName} (@${screenName}) on X` : screenName ? `@${screenName} on X` : 'Post on X');
  const coverImage =
    safeHttpUrl(payload.article?.image) ||
    safeHttpUrl(payload.mediaURLs?.[0]);
  const publishedIso = toIsoDate(payload.date);

  return {
    finalUrl: canonicalUrl,
    html: wrapXHtmlDocument({
      title,
      description: '',
      screenName,
      displayName,
      canonicalUrl,
      publishedIso,
      coverImage,
      lang: payload.lang || 'en',
      bodyHtml: parts.join('\n'),
    }),
  };
}

async function fetchXStatusViaApi(xTarget, originalUrl, signal, opts, state) {
  const apiHeaders = {
    'User-Agent': X_API_USER_AGENT,
    Accept: 'application/json',
  };

  // Primary: FxTwitter returns full X Articles (Draft.js blocks, media_entities) and full tweets.
  const fxUrl = new URL(`https://api.fxtwitter.com/${encodeURIComponent(xTarget.username)}/status/${xTarget.id}`);
  try {
    const fxRes = await fetchSingleHop(fxUrl, {
      ...opts,
      headers: apiHeaders,
      signal,
      skipProxy: state.skipProxy,
    });
    if (fxRes.fellBackToDirect) state.skipProxy = true;
    if (fxRes.status >= 200 && fxRes.status < 300) {
      const parsed = JSON.parse(fxRes.body.toString('utf8'));
      const rendered = renderFxTwitterDocument(parsed, originalUrl);
      if (rendered) {
        return {
          status: 200,
          finalUrl: rendered.finalUrl,
          contentType: 'text/html; charset=utf-8',
          charset: 'utf-8',
          body: rendered.html,
        };
      }
    } else if ((fxRes.status === 404 || fxRes.status === 401 || fxRes.status === 403) && !xTarget.isArticlePath) {
      throw new ApiError('X post not found or unavailable', fxRes.status);
    }
  } catch (err) {
    if (err instanceof ApiError || signal?.aborted) throw err;
  }

  // Fallback: VxTwitter when FxTwitter is transiently unreachable.
  const vxUrl = new URL(`https://api.vxtwitter.com/${encodeURIComponent(xTarget.username)}/status/${xTarget.id}`);
  try {
    const vxRes = await fetchSingleHop(vxUrl, {
      ...opts,
      headers: apiHeaders,
      signal,
      skipProxy: state.skipProxy,
    });
    if (vxRes.fellBackToDirect) state.skipProxy = true;
    if (vxRes.status >= 200 && vxRes.status < 300) {
      const parsed = JSON.parse(vxRes.body.toString('utf8'));
      const rendered = renderVxTwitterDocument(parsed, originalUrl);
      if (rendered) {
        return {
          status: 200,
          finalUrl: rendered.finalUrl,
          contentType: 'text/html; charset=utf-8',
          charset: 'utf-8',
          body: rendered.html,
        };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  return null;
}

async function fetchVerifiedWebPage(targetStr, signal, opts = {}) {
  let currentUrl;
  try {
    currentUrl = new URL(targetStr);
  } catch {
    throw new ApiError('Unsupported webpage URL', 400);
  }

  const state = { skipProxy: false };
  for (let hop = 0; hop <= 6; hop += 1) {
    if (
      (currentUrl.protocol !== 'https:' && currentUrl.protocol !== 'http:') ||
      currentUrl.username ||
      currentUrl.password
    ) {
      throw new ApiError('Unsupported webpage URL', 400);
    }

    const xTarget = parseXStatusUrl(currentUrl);
    if (xTarget) {
      const xFetched = await fetchXStatusViaApi(xTarget, currentUrl.toString(), signal, opts, state);
      if (xFetched) return xFetched;
    }

    const fetched = await fetchSingleHop(currentUrl, {
      ...opts,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      signal,
      skipProxy: state.skipProxy,
    });
    if (fetched.fellBackToDirect) state.skipProxy = true;

    if (fetched.status >= 300 && fetched.status < 400) {
      const location = fetched.headers.get('location');
      if (location && hop < 6) {
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          throw new ApiError('Invalid redirect URL', 502);
        }
        continue;
      }
    }

    const contentType = fetched.headers.get('content-type') || 'text/html; charset=utf-8';
    const capped = fetched.body;
    const charset = sniffCharset(contentType, capped);
    let body;
    try {
      body = new TextDecoder(charset, { fatal: false }).decode(capped);
    } catch {
      body = new TextDecoder('utf-8', { fatal: false }).decode(capped);
    }
    return {
      status: fetched.status,
      finalUrl: currentUrl.toString(),
      contentType,
      charset,
      body,
    };
  }
  throw new ApiError('Too many redirects', 502);
}

function sanitizeHeaderValue(value) {
  return String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, '').slice(0, 1024);
}

export async function serveWebPageProxy(
  req,
  res,
  parsed = new URL(req.url || '/', 'http://localhost'),
  opts = {},
) {
  const { signal, cleanup } = createRequestAbort(res, 15_000);
  try {
    const target = (parsed.searchParams.get('url') || '').trim();
    const fetched = await fetchVerifiedWebPage(target, signal, opts);
    res.statusCode = fetched.status;
    // Never return executable text/html on the app origin — prevents reflected XSS.
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Plip-Final-Url', sanitizeHeaderValue(fetched.finalUrl));
    res.setHeader('X-Plip-Content-Type', sanitizeHeaderValue(fetched.contentType.split(';')[0].trim()));
    res.setHeader('X-Plip-Charset', sanitizeHeaderValue(fetched.charset));
    res.end(fetched.body);
  } catch (err) {
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    sendJson(res, err?.statusCode || 502, {
      message: err instanceof Error ? err.message : 'Article proxy error',
    });
  } finally {
    cleanup();
  }
}

export async function webPageApi(
  req,
  res,
  notFound,
  { basePath = '', origin = '', fetchImpl, directFetchImpl, lookup, env } = {},
) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (req.method !== 'GET' || parsed.pathname !== `${basePath}/api/web-page`) {
    return notFound();
  }
  try {
    // Require custom header sent by Plip's web client so top-level browser navigations
    // or cross-site links cannot invoke this proxy endpoint.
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
  await serveWebPageProxy(req, res, parsed, {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(directFetchImpl ? { directFetchImpl } : {}),
    ...(lookup ? { lookup } : {}),
    ...(env ? { env } : {}),
  });
}
