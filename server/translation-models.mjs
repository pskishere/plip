import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertSameOrigin, createRequestAbort, sendJson } from './http-guard.mjs';
import { normalizeBaseUrl, normalizeMirrorUrl } from './model-mirrors.mjs';

const MODEL_HOST = 'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const ASSET_PATTERN = /^(?:db\/models\.json|models\/[a-z]{2,3}(?:_[a-z]+)?-[a-z]{2,3}(?:_[a-z]+)?\/[a-zA-Z0-9_./-]+\.gz)$/;
const MAX_REDIRECTS = 3;
const TAURI_WEBVIEW_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);

function isValidAssetPath(assetPath) {
  if (!ASSET_PATTERN.test(assetPath) || assetPath.includes('//')) return false;
  return !assetPath.split('/').some(part => !part || part === '.' || part === '..');
}

async function fetchFollowingSafeRedirects(fetchImpl, startUrl, method, signal) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, {
      method,
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        return response;
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, current).href;
      } catch {
        return response;
      }
      const safe = normalizeMirrorUrl(nextUrl);
      if (!safe) {
        return response;
      }
      current = safe;
      continue;
    }
    return response;
  }
  return null;
}

export async function translationModelsApi(req, res, next, options = {}) {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const prefix = `${basePath}/api/translation-models/`;
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith(prefix)) return next();

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const isTauriOrigin = TAURI_WEBVIEW_ORIGINS.has(reqOrigin);
  if (!isTauriOrigin) {
    try {
      assertSameOrigin(req, {
        origin: options.origin || '',
        allowMissingOrigin: true,
        checkHost: false,
        errorCode: 'Cross-origin request denied',
      });
    } catch (err) {
      return sendJson(res, err?.status || 403, { error: err?.message || 'Cross-origin request denied' });
    }
  }

  const assetPath = url.pathname.slice(prefix.length);
  if (!isValidAssetPath(assetPath)) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const fetchImpl = options.fetch ?? fetch;
  const { signal: clientSignal, cleanup } = createRequestAbort(res);

  const mirrorBasesRaw = typeof options.getMirrorBases === 'function'
    ? options.getMirrorBases()
    : (options.mirrorBases ?? []);
  const candidateBases = [
    ...(Array.isArray(mirrorBasesRaw) ? mirrorBasesRaw.map(normalizeBaseUrl).filter(Boolean) : []),
    MODEL_HOST,
  ];
  const uniqueBases = [...new Set(candidateBases)];

  try {
    let upstream = null;
    let lastStatus = 502;
    let lastError = null;
    for (const base of uniqueBases) {
      if (clientSignal.aborted) return;
      const upstreamUrl = new URL(assetPath, base).href;
      const timeoutMs = base === MODEL_HOST ? 25_000 : 45_000;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([clientSignal, timeoutSignal])
        : clientSignal;
      try {
        const response = base === MODEL_HOST
          ? await fetchImpl(upstreamUrl, { method: req.method, redirect: 'error', signal })
          : await fetchFollowingSafeRedirects(fetchImpl, upstreamUrl, req.method, signal);
        if (response && response.ok) {
          upstream = response;
          break;
        }
        if (response) {
          lastStatus = response.status;
          await response.body?.cancel().catch(() => {});
        }
      } catch (err) {
        if (clientSignal.aborted) return;
        lastError = err;
      }
    }
    if (!upstream) {
      if (lastError) {
        console.error('[translation-models] proxy failed:', assetPath, lastError?.message ?? lastError);
      }
      return sendJson(res, lastStatus === 404 ? 404 : 502, {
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
    const hasContentEncoding = Boolean(upstream.headers.get('content-encoding'));
    const contentLength = upstream.headers.get('content-length');
    if (!hasContentEncoding && contentLength && /^\d+$/.test(contentLength)) {
      headers['Content-Length'] = contentLength;
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD' || !upstream.body) {
      return res.end();
    }

    const stream = Readable.fromWeb(upstream.body);
    try {
      await pipeline(stream, res);
    } catch (pipeErr) {
      if (pipeErr?.code !== 'ERR_STREAM_PREMATURE_CLOSE' && !res.destroyed) {
        res.destroy();
      }
    }
  } catch (error) {
    if (clientSignal.aborted || res.writableEnded) return;
    console.error('[translation-models] proxy failed:', assetPath, error?.message ?? error);
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'Upstream unavailable' });
    } else {
      res.destroy();
    }
  } finally {
    cleanup();
  }
}
