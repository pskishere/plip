// Web-standard API proxies for Cloudflare Workers:
// - /app/api/translation-models/*  (Bergamot offline translation mirror proxy)
// - /app/api/web-search            (reuses server/web-search-api.mjs runWebSearch)
// - /app/api/web-page              (reuses server/webpage-api.mjs X/Twitter parsers)
// - /app/api/plugin/*              (registry/package/fetch/asset/download proxy)
// - /app/api/webdav                (Web Reader CORS fallback proxy, <= 100 MB on CF Free)
// - /app/api/tts/*                 (Edge Neural TTS over outbound WebSocket)

import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeBaseUrl, normalizeMirrorUrl } from '../../server/model-mirrors.mjs';
import { runWebSearch } from '../../server/web-search-api.mjs';
import {
  parseXStatusUrl,
  renderFxTwitterDocument,
  renderVxTwitterDocument,
} from '../../server/webpage-api.mjs';
import {
  DEFAULT_VOICE,
  EDGE_HOST,
  EDGE_WS_PATH,
  escapeSsmlText,
  formatRatePercent,
  generateSecMsGec,
  jsTimestamp,
  MAX_AUDIO_BYTES,
  MAX_CHUNK_BYTES,
  MAX_TEXT_CHARS,
  normalizeVoice,
  OUTPUT_FORMAT,
  SEC_MS_GEC_VERSION,
  splitChunks,
  TRUSTED_CLIENT_TOKEN,
  USER_AGENT as EDGE_USER_AGENT,
} from '../../server/edge-tts.mjs';
import {
  assertSameOriginWeb,
  isBlockedHost,
  readJsonBodyWeb,
  readResponseCappedBytes,
  sendApiJson,
  verifyPublicUrlWeb,
  WorkerApiError,
  workerPublicLookup,
} from './http.mjs';

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_API_UA = 'Plip/1.0 (+https://plip.ycheung.cn)';

/* ==================== 1. Translation Models Proxy ==================== */

const MOZ_MODEL_HOST =
  'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const TRANSLATION_ASSET_RE =
  /^(?:db\/models\.json|models\/[a-z]{2,3}(?:_[a-z]+)?-[a-z]{2,3}(?:_[a-z]+)?\/[a-zA-Z0-9_./-]+\.gz)$/;
const TAURI_WEBVIEW_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);

function isValidTranslationAsset(assetPath) {
  if (!TRANSLATION_ASSET_RE.test(assetPath) || assetPath.includes('//')) return false;
  return !assetPath.split('/').some((part) => !part || part === '.' || part === '..');
}

async function fetchMirrorFollowingRedirects(fetchImpl, startUrl, method, signal) {
  let current = startUrl;
  for (let hop = 0; hop <= 3; hop += 1) {
    const response = await fetchImpl(current, { method, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === 3) return response;
      let nextUrl;
      try {
        nextUrl = new URL(location, current).href;
      } catch {
        return response;
      }
      const safe = normalizeMirrorUrl(nextUrl);
      if (!safe) return response;
      current = safe;
      continue;
    }
    return response;
  }
  return null;
}

export async function handleTranslationModels(
  request,
  url,
  { basePath = '/app', origin = '', mirrorBases = [], fetchImpl = fetch } = {},
) {
  const prefix = `${basePath}/api/translation-models/`;
  if (!url.pathname.startsWith(prefix)) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return sendApiJson(405, { error: 'Method not allowed' });
  }
  const reqOrigin = (request.headers.get('origin') ?? '').trim();
  const isTauriOrigin = TAURI_WEBVIEW_ORIGINS.has(reqOrigin);
  if (!isTauriOrigin) {
    try {
      assertSameOriginWeb(request, {
        origin,
        allowMissingOrigin: true,
        checkHost: false,
        errorCode: 'Cross-origin request denied',
      });
    } catch (err) {
      return sendApiJson(err?.status || 403, { error: err?.message || 'Cross-origin request denied' });
    }
  }
  const assetPath = url.pathname.slice(prefix.length);
  if (!isValidTranslationAsset(assetPath)) {
    return sendApiJson(404, { error: 'Not found' });
  }
  const uniqueBases = [
    ...new Set([...mirrorBases.map(normalizeBaseUrl).filter(Boolean), MOZ_MODEL_HOST]),
  ];

  let upstream = null;
  let lastStatus = 502;
  let lastError = null;
  for (const base of uniqueBases) {
    const upstreamUrl = new URL(assetPath, base).href;
    const signal = AbortSignal.timeout(base === MOZ_MODEL_HOST ? 25_000 : 45_000);
    try {
      const response =
        base === MOZ_MODEL_HOST
          ? await fetchImpl(upstreamUrl, { method: request.method, redirect: 'error', signal })
          : await fetchMirrorFollowingRedirects(fetchImpl, upstreamUrl, request.method, signal);
      if (response && response.ok) {
        upstream = response;
        break;
      }
      if (response) {
        lastStatus = response.status;
        await response.body?.cancel().catch(() => {});
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (!upstream) {
    return sendApiJson(lastStatus === 404 ? 404 : 502, {
      error: lastError ? 'Upstream unavailable' : `Upstream HTTP ${lastStatus}`,
    });
  }

  const isRegistry = assetPath === 'db/models.json';
  const headers = {
    'Content-Type': isRegistry ? 'application/json; charset=utf-8' : 'application/octet-stream',
    'Cache-Control': isRegistry ? 'public, max-age=3600' : 'public, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
    ...(isTauriOrigin ? { 'Access-Control-Allow-Origin': reqOrigin, Vary: 'Origin' } : {}),
  };
  const contentLength = upstream.headers.get('content-length');
  if (!upstream.headers.get('content-encoding') && contentLength && /^\d+$/.test(contentLength)) {
    headers['Content-Length'] = contentLength;
  }
  return new Response(request.method === 'HEAD' ? null : upstream.body, { status: 200, headers });
}

/* ==================== 2. AI Web Search Proxy ==================== */

export async function handleWebSearch(
  request,
  url,
  { basePath = '/app', origin = '', allowedHosts = [], fetchImpl = fetch } = {},
) {
  if (url.pathname !== `${basePath}/api/web-search`) return null;
  if (request.method !== 'POST') {
    return sendApiJson(405, { message: 'Method not allowed' });
  }
  try {
    assertSameOriginWeb(request, {
      origin,
      allowedHosts,
      allowMissingOrigin: true,
      checkHost: Boolean(origin),
      requireHeader: ['x-plip-fetch', '1'],
      errorCode: 'Forbidden request',
    });
  } catch (err) {
    return sendApiJson(err?.status || 403, { message: err?.message || 'Forbidden' });
  }
  try {
    const payload = await readJsonBodyWeb(request, 16 * 1024);
    const result = await runWebSearch(payload, {
      fetchImpl,
      lookup: workerPublicLookup,
      allowPrivateHosts: false,
      signal: AbortSignal.timeout(15_000),
    });
    return sendApiJson(200, result);
  } catch (err) {
    return sendApiJson(err?.statusCode || err?.status || 502, {
      message: err instanceof Error ? err.message : 'Web search proxy error',
    });
  }
}

/* ==================== 3. Web Page Extraction Proxy ==================== */

const MAX_WEB_PAGE_BYTES = 2 * 1024 * 1024;

function sniffCharset(contentType, bytes) {
  const headerMatch = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType || '');
  if (headerMatch?.[1]) return headerMatch[1].trim();
  const sample = Buffer.from(bytes.subarray(0, Math.min(4096, bytes.length))).toString('latin1');
  const metaMatch =
    /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(sample) ||
    /<meta[^>]+http-equiv=["']?content-type["']?[^>]+charset\s*=\s*([a-z0-9._-]+)/i.exec(sample);
  return metaMatch?.[1]?.trim() || 'utf-8';
}

function sanitizeHeaderVal(value) {
  return String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, '').slice(0, 1024);
}

async function fetchXStatusViaWorker(xTarget, originalUrl, signal, fetchImpl) {
  const apiHeaders = { 'User-Agent': X_API_UA, Accept: 'application/json' };
  const fxUrl = `https://api.fxtwitter.com/${xTarget.user}/status/${xTarget.id}`;
  try {
    const fxRes = await fetchImpl(fxUrl, { headers: apiHeaders, redirect: 'error', signal });
    if (fxRes.ok) {
      const parsed = JSON.parse(new TextDecoder().decode(await readResponseCappedBytes(fxRes, MAX_WEB_PAGE_BYTES)));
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
    } else if (fxRes.status === 404 || fxRes.status === 401 || fxRes.status === 403) {
      throw new WorkerApiError('Tweet not found or unavailable', fxRes.status === 404 ? 404 : 403);
    }
  } catch (err) {
    if (err instanceof WorkerApiError && (err.status === 404 || err.status === 403)) throw err;
  }

  const vxUrl = `https://api.vxtwitter.com/${xTarget.user}/status/${xTarget.id}`;
  try {
    const vxRes = await fetchImpl(vxUrl, { headers: apiHeaders, redirect: 'error', signal });
    if (vxRes.ok) {
      const parsed = JSON.parse(new TextDecoder().decode(await readResponseCappedBytes(vxRes, MAX_WEB_PAGE_BYTES)));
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
  } catch {
    // Fall through to standard page fetch.
  }
  return null;
}

export async function handleWebPage(
  request,
  url,
  { basePath = '/app', origin = '', allowedHosts = [], fetchImpl = fetch } = {},
) {
  if (request.method !== 'GET' || url.pathname !== `${basePath}/api/web-page`) return null;
  try {
    assertSameOriginWeb(request, {
      origin,
      allowedHosts,
      allowMissingOrigin: true,
      checkHost: Boolean(origin),
      requireHeader: ['x-plip-fetch', '1'],
      errorCode: 'Forbidden request',
    });
  } catch (err) {
    return sendApiJson(err?.status || 403, { message: err?.message || 'Forbidden' });
  }

  const targetStr = (url.searchParams.get('url') || '').trim();
  const signal = AbortSignal.timeout(15_000);
  try {
    let currentUrl;
    try {
      currentUrl = new URL(targetStr);
    } catch {
      throw new WorkerApiError('Unsupported webpage URL', 400);
    }

    for (let hop = 0; hop <= 6; hop += 1) {
      if (!verifyPublicUrlWeb(currentUrl, { allowedProtocols: ['https:', 'http:'] })) {
        throw new WorkerApiError('Unsupported webpage URL', 400);
      }
      const xTarget = parseXStatusUrl(currentUrl);
      if (xTarget) {
        const xFetched = await fetchXStatusViaWorker(xTarget, currentUrl.toString(), signal, fetchImpl);
        if (xFetched) {
          return new Response(xFetched.body, {
            status: xFetched.status,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Security-Policy': "default-src 'none'; sandbox",
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-store',
              'X-Plip-Final-Url': sanitizeHeaderVal(xFetched.finalUrl),
              'X-Plip-Content-Type': 'text/html',
              'X-Plip-Charset': 'utf-8',
            },
          });
        }
      }

      const upstream = await fetchImpl(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      });

      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get('location');
        await upstream.body?.cancel().catch(() => {});
        if (location && hop < 6) {
          try {
            currentUrl = new URL(location, currentUrl);
          } catch {
            throw new WorkerApiError('Invalid redirect URL', 502);
          }
          continue;
        }
      }

      const contentType = upstream.headers.get('content-type') || 'text/html; charset=utf-8';
      const bytes = await readResponseCappedBytes(upstream, MAX_WEB_PAGE_BYTES, 'too_large');
      const charset = sniffCharset(contentType, bytes);
      let body;
      try {
        body = new TextDecoder(charset, { fatal: false }).decode(bytes);
      } catch {
        body = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      }
      return new Response(body, {
        status: upstream.status,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'X-Plip-Final-Url': sanitizeHeaderVal(currentUrl.toString()),
          'X-Plip-Content-Type': sanitizeHeaderVal(contentType.split(';')[0].trim()),
          'X-Plip-Charset': sanitizeHeaderVal(charset),
        },
      });
    }
    throw new WorkerApiError('Too many redirects', 502);
  } catch (err) {
    return sendApiJson(err?.statusCode || err?.status || 502, {
      message: err instanceof Error ? err.message : 'Article proxy error',
    });
  }
}

/* ==================== 4. Plugin Proxy ==================== */

const PLUGIN_ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const PLUGIN_FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer',
]);
const PLUGIN_SENSITIVE_HEADERS = new Set(['cookie', 'authorization', 'remix-userid', 'remix-userkey', 'x-api-key']);
const PLUGIN_ASSET_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const PLUGIN_FILE_RE = /^[A-Za-z0-9._-]+\.plipx$/;

function parsePublicHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!verifyPublicUrlWeb(parsed, { allowedProtocols: ['https:'], allowedPorts: ['443'] })) return null;
  return parsed;
}

function sanitizePluginHeaders(rawHeaders, stripSensitive = false) {
  const out = new Headers();
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof key !== 'string' || typeof value !== 'string') continue;
      const lower = key.trim().toLowerCase();
      if (!lower || PLUGIN_FORBIDDEN_HEADERS.has(lower)) continue;
      if (stripSensitive && PLUGIN_SENSITIVE_HEADERS.has(lower)) continue;
      if (/[\r\n\0]/.test(value) || value.length > 4096) continue;
      out.set(lower, value);
    }
  }
  if (!out.has('user-agent')) out.set('user-agent', DEFAULT_UA);
  return out;
}

async function fetchPluginRedirects(
  startUrl,
  {
    method = 'GET',
    headers = {},
    body,
    allowRedirects = true,
    maxRedirects = 6,
    signal,
    fetchImpl = fetch,
    keepHeadersOnlyOnInitialOrigin = false,
    addInitialOriginReferer = false,
  } = {},
) {
  const initialOrigin = startUrl.origin;
  let current = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!verifyPublicUrlWeb(current, { allowedProtocols: ['https:'], allowedPorts: ['443'] })) {
      throw new WorkerApiError('invalid_url', 400);
    }
    const crossOrigin = current.origin !== initialOrigin;
    const reqHeaders = sanitizePluginHeaders(headers, keepHeadersOnlyOnInitialOrigin && crossOrigin);
    if (addInitialOriginReferer && !crossOrigin && !reqHeaders.has('referer')) {
      reqHeaders.set('referer', `${initialOrigin}/`);
    }
    const response = await fetchImpl(current.toString(), {
      method: hop === 0 ? method : 'GET',
      headers: reqHeaders,
      body: hop === 0 && method !== 'GET' && method !== 'HEAD' ? body : undefined,
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!allowRedirects || !location || hop === maxRedirects) return response;
      await response.body?.cancel().catch(() => {});
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new WorkerApiError('invalid_url', 400);
      }
      current = next;
      continue;
    }
    return response;
  }
  throw new WorkerApiError('too_many_redirects', 502);
}

export async function handlePluginProxy(
  request,
  url,
  { basePath = '/app', origin = '', assetsBinding = null, fetchImpl = fetch } = {},
) {
  const prefix = `${basePath}/api/plugin/`;
  if (!url.pathname.startsWith(prefix)) return null;

  try {
    assertSameOriginWeb(request, {
      origin,
      allowMissingOrigin: request.method === 'GET',
      checkHost: false,
      errorCode: 'forbidden_origin',
    });
  } catch (err) {
    return sendApiJson(err instanceof WorkerApiError ? err.status : 403, { code: 'forbidden_origin' });
  }

  const subroute = url.pathname.slice(prefix.length);

  if (request.method === 'GET' && (subroute === 'registry' || subroute === 'package')) {
    const targetUrl = parsePublicHttpsUrl(url.searchParams.get('url') || '');
    if (!targetUrl) return sendApiJson(400, { code: 'invalid_url' });
    const isRegistry = subroute === 'registry';

    // Serve same-origin /plugins/* directly from CF Static Assets binding (zero network hairpin).
    if (assetsBinding && origin && targetUrl.origin === origin) {
      if (isRegistry && targetUrl.pathname === '/plugins/registry.json') {
        const assetRes = await assetsBinding.fetch(new Request(targetUrl.href));
        if (assetRes.ok) {
          return new Response(assetRes.body, {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          });
        }
      } else if (!isRegistry && targetUrl.pathname.startsWith('/plugins/')) {
        let fileName = '';
        try {
          fileName = decodeURIComponent(targetUrl.pathname.slice('/plugins/'.length));
        } catch {
          return sendApiJson(400, { code: 'invalid_url' });
        }
        if (PLUGIN_FILE_RE.test(fileName)) {
          const assetRes = await assetsBinding.fetch(new Request(targetUrl.href));
          if (assetRes.ok) {
            return new Response(assetRes.body, {
              status: 200,
              headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
            });
          }
        }
      }
    }

    try {
      const response = await fetchPluginRedirects(targetUrl, {
        method: 'GET',
        headers: { accept: isRegistry ? 'application/json, */*;q=0.1' : 'application/octet-stream, */*;q=0.1' },
        signal: AbortSignal.timeout(isRegistry ? 20_000 : 30_000),
        fetchImpl,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const code = response.status === 404 ? 'not_found' : response.status === 429 ? 'rate_limited' : 'download_failed';
        return sendApiJson(response.status === 429 ? 429 : 502, { code, status: response.status });
      }
      const bytes = await readResponseCappedBytes(
        response,
        isRegistry ? 2 * 1024 * 1024 : 8 * 1024 * 1024,
        isRegistry ? 'invalid_registry_json' : 'plugin_archive_too_large',
      );
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': isRegistry ? 'application/json; charset=utf-8' : 'application/octet-stream',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      return sendApiJson(err?.status || 502, { code: err?.code || 'network' });
    }
  }

  if (request.method === 'POST' && subroute === 'fetch') {
    try {
      const payload = await readJsonBodyWeb(request, 1024 * 1024, { allowEmpty: true });
      const targetUrl = parsePublicHttpsUrl(payload.url);
      if (!targetUrl) return sendApiJson(400, { code: 'invalid_url' });
      const method = typeof payload.method === 'string' ? payload.method.trim().toUpperCase() : 'GET';
      if (!PLUGIN_ALLOWED_METHODS.has(method)) return sendApiJson(400, { code: 'invalid_method' });
      const timeoutMs =
        typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
          ? Math.max(1_000, Math.min(30_000, Math.floor(payload.timeoutMs)))
          : 20_000;
      const response = await fetchPluginRedirects(targetUrl, {
        method,
        headers: payload.headers,
        body: typeof payload.body === 'string' ? payload.body : undefined,
        allowRedirects: payload.redirect !== 'deny',
        signal: AbortSignal.timeout(timeoutMs),
        fetchImpl,
      });
      const bytes = await readResponseCappedBytes(response, 4 * 1024 * 1024, 'unavailable');
      const headers = {};
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower !== 'set-cookie') headers[lower] = value;
      });
      return sendApiJson(200, {
        status: response.status,
        headers,
        bodyText: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
      });
    } catch (err) {
      return sendApiJson(err?.status || 502, { code: err?.code || 'network' });
    }
  }

  if (request.method === 'POST' && subroute === 'asset') {
    try {
      const payload = await readJsonBodyWeb(request, 16 * 1024, { allowEmpty: true });
      const targetUrl = parsePublicHttpsUrl(payload.url);
      if (!targetUrl) return sendApiJson(400, { code: 'invalid_url' });
      const response = await fetchPluginRedirects(targetUrl, {
        method: 'GET',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5' },
        maxRedirects: 4,
        signal: AbortSignal.timeout(15_000),
        fetchImpl,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return sendApiJson(502, { code: 'unavailable' });
      }
      const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!PLUGIN_ASSET_MIMES.has(rawMime)) {
        await response.body?.cancel().catch(() => {});
        return sendApiJson(415, { code: 'invalid_response' });
      }
      const bytes = await readResponseCappedBytes(response, 2 * 1024 * 1024, 'too_large');
      const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      return sendApiJson(200, { dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` });
    } catch (err) {
      return sendApiJson(err?.status || 502, { code: err?.code || 'network' });
    }
  }

  if (request.method === 'POST' && subroute === 'download') {
    try {
      const payload = await readJsonBodyWeb(request, 32 * 1024, { allowEmpty: true });
      const targetUrl = parsePublicHttpsUrl(payload.url);
      if (!targetUrl) return sendApiJson(400, { code: 'invalid_url' });
      const response = await fetchPluginRedirects(targetUrl, {
        method: 'GET',
        headers: payload.headers,
        maxRedirects: 6,
        signal: AbortSignal.timeout(120_000),
        fetchImpl,
        keepHeadersOnlyOnInitialOrigin: true,
        addInitialOriginReferer: true,
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        return sendApiJson(401, { code: 'auth_required' });
      }
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        return sendApiJson(429, { code: 'rate_limited' });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return sendApiJson(502, { code: 'unavailable' });
      }
      const outHeaders = {
        'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      const declared = Number(response.headers.get('content-length') || '0');
      if (!response.headers.get('content-encoding') && Number.isFinite(declared) && declared > 0) {
        outHeaders['Content-Length'] = String(declared);
      }
      return new Response(response.body, { status: 200, headers: outHeaders });
    } catch (err) {
      return sendApiJson(err?.status || 502, { code: err?.code || 'network' });
    }
  }

  return null;
}

/* ==================== 5. WebDAV CORS Fallback Proxy (Web Reader only) ==================== */

const WEBDAV_METHODS = new Set(['PROPFIND', 'MKCOL', 'GET', 'HEAD', 'PUT', 'DELETE', 'MOVE']);
const WEBDAV_BODY_METHODS = new Set(['PROPFIND', 'PUT']);
const WEBDAV_DEPTHS = new Set(['0', '1', 'infinity']);
const WEBDAV_OVERWRITES = new Set(['T', 'F']);
const WEBDAV_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);
// Cloudflare Workers Free plan hard ceiling is 100 MB per incoming request body.
const MAX_CF_WEBDAV_BODY_BYTES = 100 * 1024 * 1024;

function parseWebDavTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return { error: 'invalid_url' };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) return { error: 'invalid_url' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'invalid_url' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
    return { error: 'invalid_url' };
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || WEBDAV_BLOCKED_PORTS.has(portNum)) {
      return { error: 'invalid_url' };
    }
  }
  if (isBlockedHost(parsed.hostname)) return { error: 'webdav_private_host' };
  return { url: parsed };
}

function webDavErr(status, code) {
  return sendApiJson(status, { code }, { 'X-Plip-Webdav-Error': code });
}

export async function handleWebDavProxy(
  request,
  url,
  { basePath = '/app', origin = '', allowedHosts = [], fetchImpl = fetch } = {},
) {
  if (url.pathname !== `${basePath}/api/webdav`) return null;
  if (request.method !== 'POST') return webDavErr(405, 'invalid_method');
  try {
    assertSameOriginWeb(request, {
      origin,
      allowedHosts,
      allowMissingOrigin: false,
      checkHost: Boolean(origin),
      requireHeader: ['x-plip-webdav', '1'],
      errorCode: 'forbidden_origin',
    });
  } catch {
    return webDavErr(403, 'forbidden_origin');
  }

  const target = parseWebDavTarget(request.headers.get('x-plip-webdav-url') ?? '');
  if (target.error) return webDavErr(400, target.error);

  const method = (request.headers.get('x-plip-webdav-method') ?? '').trim().toUpperCase();
  if (!WEBDAV_METHODS.has(method)) return webDavErr(400, 'invalid_method');

  const declaredLen = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_CF_WEBDAV_BODY_BYTES) {
    return webDavErr(413, 'payload_too_large');
  }

  const upstreamHeaders = new Headers({ 'User-Agent': 'Plip-WebDAV/1.0' });
  const auth = request.headers.get('x-plip-webdav-authorization');
  if (auth) {
    if (/[\r\n\0]/.test(auth) || auth.length > 4096) return webDavErr(400, 'invalid_header');
    upstreamHeaders.set('Authorization', auth.trim());
  }
  const depth = request.headers.get('depth');
  if (depth) {
    if (!WEBDAV_DEPTHS.has(depth.trim().toLowerCase())) return webDavErr(400, 'invalid_header');
    upstreamHeaders.set('Depth', depth.trim().toLowerCase());
  }
  const overwrite = request.headers.get('overwrite');
  if (overwrite) {
    if (!WEBDAV_OVERWRITES.has(overwrite.trim().toUpperCase())) return webDavErr(400, 'invalid_header');
    upstreamHeaders.set('Overwrite', overwrite.trim().toUpperCase());
  }
  const destination = request.headers.get('destination');
  if (destination) {
    const destCheck = parseWebDavTarget(destination);
    if (destCheck.error || destCheck.url.origin !== target.url.origin) {
      return webDavErr(400, 'invalid_header');
    }
    upstreamHeaders.set('Destination', destCheck.url.href);
  }
  for (const name of ['content-type', 'if-match', 'if-none-match']) {
    const val = request.headers.get(name);
    if (val && !/[\r\n\0]/.test(val) && val.length <= 1024) {
      upstreamHeaders.set(name, val.trim());
    }
  }

  try {
    const upstream = await fetchImpl(target.url.href, {
      method,
      headers: upstreamHeaders,
      body: WEBDAV_BODY_METHODS.has(method) ? request.body : undefined,
      redirect: 'manual',
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => {});
      return webDavErr(502, 'upstream_redirect');
    }

    const outHeaders = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Plip-Webdav-Proxy': '1',
    });
    for (const copyName of ['content-type', 'etag', 'last-modified', 'dav']) {
      const val = upstream.headers.get(copyName);
      if (val) outHeaders.set(copyName, val);
    }
    const respLen = upstream.headers.get('content-length');
    if (!upstream.headers.get('content-encoding') && respLen && /^\d+$/.test(respLen)) {
      outHeaders.set('content-length', respLen);
    }
    return new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    const msg = String(err?.message ?? '');
    if (/cert|tls|ssl/i.test(msg)) return webDavErr(502, 'upstream_tls_error');
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return webDavErr(504, 'upstream_timeout');
    return webDavErr(502, 'upstream_unreachable');
  }
}

/* ==================== 6. Edge Neural TTS (Outbound WebSocket) ==================== */

async function synthesizeEdgeChunkViaWorker(text, normalizedVoice, rateStr, fetchImpl = fetch) {
  const connectionId = randomUUID().replaceAll('-', '');
  const muid = randomBytes(16).toString('hex').toUpperCase();
  const secMsGec = generateSecMsGec();
  const wsUrl = `https://${EDGE_HOST}${EDGE_WS_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${connectionId}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;

  const response = await fetchImpl(wsUrl, {
    headers: {
      Upgrade: 'websocket',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'User-Agent': EDGE_USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      Cookie: `muid=${muid};`,
    },
  });

  const ws = response.webSocket;
  if (response.status !== 101 || !ws) {
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    const err = new WorkerApiError('unavailable', 502);
    err.upstreamStatus = status;
    throw err;
  }

  ws.accept();
  try {
    ws.binaryType = 'arraybuffer';
  } catch {
    // Some runtimes still deliver Blob frames even when binaryType is set.
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const audioChunks = [];
    let audioBytes = 0;
    // Serialize message handling so async Blob.arrayBuffer() reads never race ahead of turn.end.
    let queue = Promise.resolve();

    const timer = setTimeout(() => {
      fail(new WorkerApiError('timeout', 504));
    }, 20_000);

    function finish(buf) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, 'done');
      } catch {
        // ignore
      }
      resolve(buf);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1011, 'error');
      } catch {
        // ignore
      }
      reject(err);
    }

    async function handleFrame(data) {
      if (settled) return;
      if (typeof data === 'string') {
        const sep = data.indexOf('\r\n\r\n');
        const headerStr = sep >= 0 ? data.slice(0, sep) : data;
        if (/^Path:\s*turn\.end\s*$/im.test(headerStr)) {
          if (audioBytes === 0) fail(new WorkerApiError('unavailable', 502));
          else finish(Buffer.concat(audioChunks, audioBytes));
        }
        return;
      }
      let payload = null;
      if (data instanceof ArrayBuffer) {
        payload = Buffer.from(data);
      } else if (Buffer.isBuffer(data)) {
        payload = data;
      } else if (ArrayBuffer.isView(data)) {
        payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      } else if (data && typeof data.arrayBuffer === 'function') {
        payload = Buffer.from(await data.arrayBuffer());
      }
      if (!payload || payload.length < 2 || settled) return;
      const headerLen = payload.readUInt16BE(0);
      const headerEnd = 2 + headerLen;
      if (headerEnd > payload.length) return;
      const headerStr = payload.subarray(2, headerEnd).toString('utf8');
      if (!/^Path:\s*audio\s*$/im.test(headerStr)) return;
      let bodyStart = headerEnd;
      if (payload[bodyStart] === 0x0d && payload[bodyStart + 1] === 0x0a) bodyStart += 2;
      const audio = payload.subarray(bodyStart);
      if (audio.length === 0) return;
      audioBytes += audio.length;
      if (audioBytes > MAX_AUDIO_BYTES) {
        fail(new WorkerApiError('unavailable', 502));
        return;
      }
      audioChunks.push(Buffer.from(audio));
    }

    ws.addEventListener('message', (event) => {
      if (settled) return;
      queue = queue.then(() => handleFrame(event.data)).catch(() => {
        fail(new WorkerApiError('unavailable', 502));
      });
    });

    ws.addEventListener('close', () => {
      queue = queue.then(() => {
        if (!settled) {
          if (audioBytes > 0) finish(Buffer.concat(audioChunks, audioBytes));
          else fail(new WorkerApiError('unavailable', 502));
        }
      });
    });

    ws.addEventListener('error', () => {
      fail(new WorkerApiError('unavailable', 502));
    });

    const configPayload = JSON.stringify({
      context: {
        synthesis: {
          audio: {
            metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
            outputFormat: OUTPUT_FORMAT,
          },
        },
      },
    });
    const configMsg = `X-Timestamp:${jsTimestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${configPayload}\r\n`;
    const requestId = randomUUID().replaceAll('-', '');
    const localeMatch = /\(([a-z]{2,3}-[A-Z]{2}(?:-[A-Za-z]+)?),\s/.exec(normalizedVoice);
    const voiceLocale = localeMatch?.[1] || 'en-US';
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${voiceLocale}'><voice name='${normalizedVoice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>${escapeSsmlText(text)}</prosody></voice></speak>`;
    const ssmlMsg = `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${jsTimestamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`;

    ws.send(configMsg);
    ws.send(ssmlMsg);
  });
}

export async function probeEdgeTts(fetchImpl = fetch) {
  const started = Date.now();
  try {
    const audio = await synthesizeEdgeChunkViaWorker(
      'Hello.',
      normalizeVoice(DEFAULT_VOICE),
      '+0%',
      fetchImpl,
    );
    return { ok: true, bytes: audio.byteLength, elapsedMs: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'unavailable',
      upstreamStatus: err?.upstreamStatus ?? null,
      elapsedMs: Date.now() - started,
    };
  }
}

export async function handleEdgeTts(
  request,
  url,
  { basePath = '/app', origin = '', allowedHosts = [], fetchImpl = fetch } = {},
) {
  const relative = basePath && url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
  const route = relative.match(/^\/api\/tts\/(status|synthesize)$/);
  if (!route) return null;
  const action = route[1];

  try {
    const read = action === 'status';
    if (request.method !== (read ? 'GET' : 'POST')) throw new WorkerApiError('invalid_request', 405);
    assertSameOriginWeb(request, {
      origin,
      allowedHosts,
      allowMissingOrigin: read,
      checkHost: Boolean(origin),
      errorCode: 'invalid_request',
    });

    if (action === 'status') {
      return sendApiJson(200, { ready: true, message: '微软在线语音' });
    }

    const body = await readJsonBodyWeb(request, 32 * 1024, {
      tooLargeCode: 'invalid_request',
      invalidJsonCode: 'invalid_request',
    });
    const clean = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!clean || clean.length > MAX_TEXT_CHARS) throw new WorkerApiError('invalid_request', 400);
    const normalizedVoice = normalizeVoice(body?.voice);
    const rateStr = formatRatePercent(body?.rate);
    const chunks = splitChunks(clean, MAX_CHUNK_BYTES);
    const buffers = [];
    for (const chunk of chunks) {
      buffers.push(await synthesizeEdgeChunkViaWorker(chunk, normalizedVoice, rateStr, fetchImpl));
    }
    const combined = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    if (!combined.length) throw new WorkerApiError('unavailable', 502);
    return new Response(combined, {
      status: 200,
      headers: {
        'content-type': 'audio/mpeg',
        'content-length': String(combined.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (err) {
    return sendApiJson(err?.status ?? 502, { error: err?.code ?? 'unavailable' });
  }
}
