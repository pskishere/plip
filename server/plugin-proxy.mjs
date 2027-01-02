import dns from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ApiError,
  assertSameOrigin,
  createRequestAbort,
  isBlockedHost,
  readJsonBody,
  sendJson,
  verifyPublicUrl,
} from './http-guard.mjs';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
]);
const SENSITIVE_AUTH_HEADERS = new Set([
  'cookie',
  'authorization',
  'remix-userid',
  'remix-userkey',
  'x-api-key',
]);
const ALLOWED_ASSET_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_FETCH_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 6;
const DEFAULT_RATE_LIMIT_MAX = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_DOWNLOADS_PER_IP = 4;
const MAX_TRACKED_CLIENT_KEYS = 4096;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEV_PACKAGE_NAME_RE = /^[A-Za-z0-9._-]+\.plipx$/;

function getClientIpKey(req) {
  const addr = req?.socket?.remoteAddress;
  return typeof addr === 'string' && addr.trim() ? addr.trim() : 'unknown';
}

export function createPluginProxyRateLimiter({
  maxRequests = DEFAULT_RATE_LIMIT_MAX,
  windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  maxConcurrentDownloads = DEFAULT_MAX_CONCURRENT_DOWNLOADS_PER_IP,
  rateLimitMax,
  rateLimitWindowMs,
  maxConcurrentDownloadsPerIp,
  now = Date.now,
} = {}) {
  const defaultMaxRequests = rateLimitMax ?? maxRequests;
  const defaultWindowMs = rateLimitWindowMs ?? windowMs;
  const defaultMaxConcurrentDownloads = maxConcurrentDownloadsPerIp ?? maxConcurrentDownloads;

  /** @type {Map<string, number[]>} */
  const requestBuckets = new Map();
  /** @type {Map<string, number>} */
  const activeDownloads = new Map();

  function pruneBucketsIfNeeded(currentTime, winMs) {
    if (requestBuckets.size <= MAX_TRACKED_CLIENT_KEYS) return;
    const cutoff = currentTime - winMs;
    for (const [key, timestamps] of requestBuckets) {
      let i = 0;
      while (i < timestamps.length && timestamps[i] <= cutoff) i += 1;
      if (i >= timestamps.length) {
        requestBuckets.delete(key);
      } else if (i > 0) {
        timestamps.splice(0, i);
      }
    }
    while (requestBuckets.size > MAX_TRACKED_CLIENT_KEYS) {
      const oldestKey = requestBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      requestBuckets.delete(oldestKey);
    }
  }

  function checkRateLimit(clientKey, overrides = {}) {
    const limit = overrides.maxRequests ?? defaultMaxRequests;
    const winMs = overrides.windowMs ?? defaultWindowMs;
    const getNow = overrides.now ?? now;
    if (!(limit > 0) || !(winMs > 0)) {
      return { allowed: true, retryAfterSec: 0 };
    }
    const current = getNow();
    const cutoff = current - winMs;
    let timestamps = requestBuckets.get(clientKey);
    if (timestamps) {
      let pruneIdx = 0;
      while (pruneIdx < timestamps.length && timestamps[pruneIdx] <= cutoff) {
        pruneIdx += 1;
      }
      if (pruneIdx > 0) timestamps.splice(0, pruneIdx);
      if (timestamps.length === 0) {
        requestBuckets.delete(clientKey);
        timestamps = undefined;
      }
    }
    if (timestamps && timestamps.length >= limit) {
      const oldest = timestamps[0];
      const waitMs = Math.max(1_000, oldest + winMs - current);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(waitMs / 1_000)),
      };
    }
    if (!timestamps) {
      pruneBucketsIfNeeded(current, winMs);
      timestamps = [];
      requestBuckets.set(clientKey, timestamps);
    }
    timestamps.push(current);
    return { allowed: true, retryAfterSec: 0 };
  }

  function acquireDownloadSlot(clientKey, overrides = {}) {
    const cap = overrides.maxConcurrentDownloads ?? defaultMaxConcurrentDownloads;
    if (!(cap > 0)) {
      return { allowed: true, retryAfterSec: 0, release: () => {} };
    }
    const current = activeDownloads.get(clientKey) ?? 0;
    if (current >= cap) {
      return { allowed: false, retryAfterSec: 5, release: () => {} };
    }
    activeDownloads.set(clientKey, current + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const latest = activeDownloads.get(clientKey) ?? 0;
      if (latest <= 1) {
        activeDownloads.delete(clientKey);
      } else {
        activeDownloads.set(clientKey, latest - 1);
      }
    };
    return { allowed: true, retryAfterSec: 0, release };
  }

  function getActiveDownloads(clientKey) {
    return activeDownloads.get(clientKey) ?? 0;
  }

  return {
    checkRateLimit,
    acquireDownloadSlot,
    getActiveDownloads,
  };
}

const defaultPluginProxyRateLimiter = createPluginProxyRateLimiter();

function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function waitForDrainOrAbort(res, signal) {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded || signal.aborted) {
      resolve(false);
      return;
    }
    const done = (ok) => {
      res.off('drain', onDrain);
      res.off('close', onAbort);
      res.off('error', onAbort);
      signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onAbort = () => done(false);
    res.once('drain', onDrain);
    res.once('close', onAbort);
    res.once('error', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function parsePublicPluginHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (isBlockedHost(parsed.hostname)) return null;
  return parsed;
}

async function verifyPublicPluginHttpsUrl(parsedUrl, { lookup = dns.lookup } = {}) {
  return verifyPublicUrl(parsedUrl, {
    allowedProtocols: ['https:'],
    allowedPorts: ['443'],
    lookup,
  });
}

function sanitizeOutgoingHeaders(rawHeaders, { stripAuth = false } = {}) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.trim().toLowerCase();
    if (!key || !/^[a-z0-9-]+$/.test(key)) continue;
    if (FORBIDDEN_REQUEST_HEADERS.has(key)) continue;
    if (key.startsWith('proxy-') || key.startsWith('x-forwarded-')) continue;
    if (stripAuth && SENSITIVE_AUTH_HEADERS.has(key)) continue;
    if (/[\r\n\0]/.test(rawVal)) continue;
    out[key] = rawVal;
  }
  return out;
}

async function readCappedBytes(response, maxBytes, overflowCode = 'too_large') {
  const declared = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (response.body?.cancel) await response.body.cancel().catch(() => {});
    throw Object.assign(new Error(overflowCode), { statusCode: 413, code: overflowCode });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw Object.assign(new Error(overflowCode), { statusCode: 413, code: overflowCode });
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error(overflowCode), { statusCode: 413, code: overflowCode });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchWithVerifiedRedirects(
  initialUrl,
  {
    method = 'GET',
    headers = {},
    body,
    allowRedirects = true,
    maxRedirects = MAX_REDIRECT_HOPS,
    signal,
    fetchImpl = fetch,
    lookup = dns.lookup,
    keepHeadersOnlyOnInitialOrigin = false,
    addInitialOriginReferer = false,
  },
) {
  let current = initialUrl;
  const initialOrigin = initialUrl.origin;
  let currentMethod = method;
  let currentBody = body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!(await verifyPublicPluginHttpsUrl(current, { lookup }))) {
      throw Object.assign(new Error('invalid_url'), { statusCode: 400, code: 'invalid_url' });
    }
    const sameOrigin = current.origin === initialOrigin;
    const reqHeaders = keepHeadersOnlyOnInitialOrigin && !sameOrigin
      ? { 'user-agent': DEFAULT_USER_AGENT }
      : {
          'user-agent': DEFAULT_USER_AGENT,
          ...sanitizeOutgoingHeaders(headers, { stripAuth: !sameOrigin }),
          ...(addInitialOriginReferer && sameOrigin ? { referer: `${initialOrigin}/` } : {}),
        };
    const upstream = await fetchImpl(current.toString(), {
      method: currentMethod,
      headers: reqHeaders,
      body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
      redirect: 'manual',
      signal,
    });
    if (allowRedirects && upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      if (location) {
        if (upstream.body?.cancel) await upstream.body.cancel().catch(() => {});
        let nextUrl;
        try {
          nextUrl = new URL(location, current);
        } catch {
          throw Object.assign(new Error('invalid_url'), { statusCode: 400, code: 'invalid_url' });
        }
        if (nextUrl.protocol !== 'https:' || nextUrl.username || nextUrl.password || (nextUrl.port && nextUrl.port !== '443')) {
          throw Object.assign(new Error('invalid_url'), { statusCode: 400, code: 'invalid_url' });
        }
        if (upstream.status === 301 || upstream.status === 302 || upstream.status === 303) {
          if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
            currentMethod = 'GET';
            currentBody = undefined;
          }
        }
        current = nextUrl;
        continue;
      }
    }
    return { response: upstream, finalUrl: current };
  }

  throw Object.assign(new Error('unavailable'), { statusCode: 502, code: 'unavailable' });
}

function mapAbortOrNetworkError(err) {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return { status: typeof err.statusCode === 'number' ? err.statusCode : 400, code: err.code };
  }
  if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return { status: 504, code: 'timeout' };
  }
  return { status: 502, code: 'network' };
}

export async function pluginProxyApi(
  req,
  res,
  notFound,
  {
    basePath = '',
    origin = '',
    devPackagesDir = '',
    pluginsDir = '',
    fetchImpl = fetch,
    lookup = dns.lookup,
    rateLimitMax,
    rateLimitWindowMs,
    maxConcurrentDownloadsPerIp,
    now,
    rateLimiter,
  } = {},
) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  const prefix = `${basePath}/api/plugin/`;
  if (!parsed.pathname.startsWith(prefix)) {
    return notFound();
  }

  try {
    assertSameOrigin(req, {
      origin,
      allowMissingOrigin: req.method === 'GET',
      checkHost: false,
      errorCode: 'forbidden_origin',
    });
  } catch (err) {
    return sendJson(res, err instanceof ApiError ? err.status : 403, { code: 'forbidden_origin' });
  }

  const limiter = rateLimiter ?? defaultPluginProxyRateLimiter;
  const clientKey = getClientIpKey(req);
  const rateCheck = limiter.checkRateLimit(clientKey, {
    ...(rateLimitMax !== undefined ? { maxRequests: rateLimitMax } : {}),
    ...(rateLimitWindowMs !== undefined ? { windowMs: rateLimitWindowMs } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  if (!rateCheck.allowed) {
    return sendJson(
      res,
      429,
      { code: 'rate_limited' },
      { 'Retry-After': String(rateCheck.retryAfterSec) },
    );
  }

  const subroute = parsed.pathname.slice(prefix.length);

  if (devPackagesDir && req.method === 'GET' && subroute === 'dev/registry') {
    try {
      const content = await readFile(join(devPackagesDir, 'registry.json'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(content),
      });
      res.end(content);
      return;
    } catch {
      return sendJson(res, 404, { code: 'not_found' });
    }
  }

  if (devPackagesDir && req.method === 'GET' && subroute.startsWith('dev/package/')) {
    const fileName = safeDecodeURIComponent(subroute.slice('dev/package/'.length));
    if (!fileName || !DEV_PACKAGE_NAME_RE.test(fileName)) {
      return sendJson(res, 400, { code: 'invalid_plugin_path' });
    }
    try {
      const bytes = await readFile(join(devPackagesDir, fileName));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': bytes.byteLength,
      });
      res.end(bytes);
      return;
    } catch {
      return sendJson(res, 404, { code: 'download_failed' });
    }
  }

  if (req.method === 'GET' && (subroute === 'registry' || subroute === 'package')) {
    const rawTarget = parsed.searchParams.get('url') || '';
    const targetUrl = parsePublicPluginHttpsUrl(rawTarget);
    if (!targetUrl) {
      return sendJson(res, 400, { code: 'invalid_url' });
    }
    const isRegistry = subroute === 'registry';

    // Serve same-origin official plugin files directly from disk when available
    // to avoid cloud VPC NAT hairpinning timeouts/refusals.
    if (pluginsDir && origin && targetUrl.origin === origin) {
      if (isRegistry && targetUrl.pathname === '/plugins/registry.json') {
        try {
          const content = await readFile(join(pluginsDir, 'registry.json'));
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': content.byteLength,
          });
          res.end(content);
          return;
        } catch {
          // Fall through to HTTP fetch if file is not present locally.
        }
      } else if (!isRegistry && targetUrl.pathname.startsWith('/plugins/')) {
        const fileName = safeDecodeURIComponent(targetUrl.pathname.slice('/plugins/'.length));
        if (fileName && DEV_PACKAGE_NAME_RE.test(fileName)) {
          try {
            const bytes = await readFile(join(pluginsDir, fileName));
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Cache-Control': 'no-store',
              'Content-Length': bytes.byteLength,
            });
            res.end(bytes);
            return;
          } catch {
            // Fall through to HTTP fetch if file is not present locally.
          }
        }
      }
    }

    const timeoutMs = isRegistry ? 20_000 : 30_000;
    let lastMapped = null;
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const { response } = await fetchWithVerifiedRedirects(targetUrl, {
          method: 'GET',
          headers: { accept: isRegistry ? 'application/json, */*;q=0.1' : 'application/octet-stream, */*;q=0.1' },
          allowRedirects: true,
          signal: controller.signal,
          fetchImpl,
          lookup,
        });
        if (!response.ok) {
          if (response.body?.cancel) await response.body.cancel().catch(() => {});
          const retryable = response.status >= 500 || response.status === 408;
          const code = response.status === 404
            ? 'not_found'
            : response.status === 429
              ? 'rate_limited'
              : 'download_failed';
          lastMapped = { status: response.status === 429 ? 429 : 502, code, upstreamStatus: response.status };
          if (retryable && attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            continue;
          }
          return sendJson(res, lastMapped.status, { code: lastMapped.code, status: lastMapped.upstreamStatus });
        }
        const bytes = await readCappedBytes(
          response,
          isRegistry ? MAX_REGISTRY_BYTES : MAX_PACKAGE_BYTES,
          isRegistry ? 'invalid_registry_json' : 'plugin_archive_too_large',
        );
        res.writeHead(200, {
          'Content-Type': isRegistry ? 'application/json; charset=utf-8' : 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Length': bytes.byteLength,
        });
        res.end(bytes);
        return;
      } catch (err) {
        const mapped = mapAbortOrNetworkError(err);
        lastMapped = mapped;
        const retryable = mapped.code === 'network' || mapped.code === 'timeout';
        if (retryable && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        if (mapped.code === 'network') {
          const detail = err?.cause?.code || err?.code || err?.message || 'unknown';
          console.warn(`[plugin-proxy] ${subroute} fetch failed for ${targetUrl.host}: ${detail}`);
        }
        return sendJson(res, mapped.status, { code: mapped.code });
      } finally {
        clearTimeout(timer);
      }
    }
    return sendJson(res, lastMapped?.status ?? 502, { code: lastMapped?.code ?? 'network' });
  }

  if (req.method === 'POST' && subroute === 'fetch') {
    let payload;
    try {
      payload = await readJsonBody(req, MAX_JSON_BODY_BYTES, { allowEmpty: true });
    } catch (err) {
      const mapped = mapAbortOrNetworkError(err);
      return sendJson(res, mapped.status, { code: mapped.code });
    }
    const targetUrl = parsePublicPluginHttpsUrl(payload.url);
    if (!targetUrl) {
      return sendJson(res, 400, { code: 'invalid_url' });
    }
    const method = typeof payload.method === 'string' ? payload.method.trim().toUpperCase() : 'GET';
    if (!ALLOWED_METHODS.has(method)) {
      return sendJson(res, 400, { code: 'invalid_method' });
    }
    const timeoutMs = typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
      ? Math.max(1_000, Math.min(30_000, Math.floor(payload.timeoutMs)))
      : 20_000;
    const allowRedirects = payload.redirect !== 'deny';
    const body = typeof payload.body === 'string' ? payload.body : undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { response } = await fetchWithVerifiedRedirects(targetUrl, {
        method,
        headers: payload.headers,
        body,
        allowRedirects,
        signal: controller.signal,
        fetchImpl,
        lookup,
      });
      const bytes = await readCappedBytes(response, MAX_FETCH_RESPONSE_BYTES, 'unavailable');
      const headers = {};
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === 'set-cookie') return;
        headers[lower] = value;
      });
      return sendJson(res, 200, {
        status: response.status,
        headers,
        bodyText: bytes.toString('utf8'),
      });
    } catch (err) {
      const mapped = mapAbortOrNetworkError(err);
      return sendJson(res, mapped.status, { code: mapped.code });
    } finally {
      clearTimeout(timer);
    }
  }

  if (req.method === 'POST' && subroute === 'asset') {
    let payload;
    try {
      payload = await readJsonBody(req, 16 * 1024, { allowEmpty: true });
    } catch (err) {
      const mapped = mapAbortOrNetworkError(err);
      return sendJson(res, mapped.status, { code: mapped.code });
    }
    const targetUrl = parsePublicPluginHttpsUrl(payload.url);
    if (!targetUrl) {
      return sendJson(res, 400, { code: 'invalid_url' });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const { response } = await fetchWithVerifiedRedirects(targetUrl, {
        method: 'GET',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5' },
        allowRedirects: true,
        maxRedirects: 4,
        signal: controller.signal,
        fetchImpl,
        lookup,
      });
      if (!response.ok) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 502, { code: 'unavailable' });
      }
      const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_ASSET_MIMES.has(rawMime)) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 415, { code: 'invalid_response' });
      }
      const bytes = await readCappedBytes(response, MAX_ASSET_BYTES, 'too_large');
      const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      return sendJson(res, 200, {
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      });
    } catch (err) {
      const mapped = mapAbortOrNetworkError(err);
      return sendJson(res, mapped.status, { code: mapped.code });
    } finally {
      clearTimeout(timer);
    }
  }

  if (req.method === 'POST' && subroute === 'download') {
    const slot = limiter.acquireDownloadSlot(clientKey, {
      ...(maxConcurrentDownloadsPerIp !== undefined
        ? { maxConcurrentDownloads: maxConcurrentDownloadsPerIp }
        : {}),
    });
    if (!slot.allowed) {
      return sendJson(
        res,
        429,
        { code: 'rate_limited' },
        { 'Retry-After': String(slot.retryAfterSec) },
      );
    }
    const onResClose = () => slot.release();
    res.once('close', onResClose);
    let cleanup = () => {};
    try {
      let payload;
      try {
        payload = await readJsonBody(req, 32 * 1024, { allowEmpty: true });
      } catch (err) {
        const mapped = mapAbortOrNetworkError(err);
        return sendJson(res, mapped.status, { code: mapped.code });
      }
      const targetUrl = parsePublicPluginHttpsUrl(payload.url);
      if (!targetUrl) {
        return sendJson(res, 400, { code: 'invalid_url' });
      }
      const abortState = createRequestAbort(res, 120_000);
      const { signal } = abortState;
      cleanup = abortState.cleanup;
      const { response } = await fetchWithVerifiedRedirects(targetUrl, {
        method: 'GET',
        headers: payload.headers,
        allowRedirects: true,
        maxRedirects: MAX_REDIRECT_HOPS,
        signal,
        fetchImpl,
        lookup,
        keepHeadersOnlyOnInitialOrigin: true,
        addInitialOriginReferer: true,
      });
      if (response.status === 401 || response.status === 403) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 401, { code: 'auth_required' });
      }
      if (response.status === 429) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 429, { code: 'rate_limited' });
      }
      if (!response.ok) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 502, { code: 'unavailable' });
      }
      const declared = Number(response.headers.get('content-length') || '0');
      const hasContentEncoding = Boolean(response.headers.get('content-encoding'));
      if (!hasContentEncoding && Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        if (response.body?.cancel) await response.body.cancel().catch(() => {});
        return sendJson(res, 413, { code: 'too_large' });
      }
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const outHeaders = {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      // Node fetch transparently decompresses Content-Encoding, so forwarding the
      // compressed upstream Content-Length would truncate/mismatch the response.
      if (!hasContentEncoding && Number.isFinite(declared) && declared > 0) {
        outHeaders['Content-Length'] = String(declared);
      }
      res.writeHead(200, outHeaders);
      if (!response.body || typeof response.body.getReader !== 'function') {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
          res.destroy();
          return;
        }
        res.end(buf);
        return;
      }
      const reader = response.body.getReader();
      let streamed = 0;
      try {
        while (!signal.aborted && !res.destroyed) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          streamed += value.byteLength;
          if (streamed > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            res.destroy();
            return;
          }
          if (!res.write(Buffer.from(value))) {
            const ok = await waitForDrainOrAbort(res, signal);
            if (!ok) {
              await reader.cancel().catch(() => {});
              return;
            }
          }
        }
        if (signal.aborted || res.destroyed) {
          await reader.cancel().catch(() => {});
          return;
        }
        res.end();
      } finally {
        reader.releaseLock();
      }
      return;
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const mapped = mapAbortOrNetworkError(err);
      return sendJson(res, mapped.status, { code: mapped.code });
    } finally {
      res.off('close', onResClose);
      slot.release();
      cleanup();
    }
  }

  return notFound();
}
