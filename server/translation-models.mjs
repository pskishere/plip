import { Readable } from 'node:stream';

const MODEL_HOST = 'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const ASSET_PATTERN = /^(?:db\/models\.json|models\/[a-z]{2,3}(?:_[a-z]+)?-[a-z]{2,3}(?:_[a-z]+)?\/[a-zA-Z0-9_.-]+\.gz)$/;

function isValidAssetPath(assetPath) {
  if (!ASSET_PATTERN.test(assetPath)) return false;
  return !assetPath.split('/').some(part => part === '.' || part === '..');
}

function sendError(res, status, message) {
  const body = JSON.stringify({ error: message });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function translationModelsApi(req, res, next, options = {}) {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const prefix = `${basePath}/api/translation-models/`;
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith(prefix)) return next();

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 405, 'Method not allowed');
  }

  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return sendError(res, 403, 'Cross-origin request denied');
  }
  const requestOrigin = req.headers.origin;
  const expectedOrigin = options.origin || (req.headers.host ? `http://${req.headers.host}` : '');
  if (requestOrigin && expectedOrigin && requestOrigin !== expectedOrigin) {
    return sendError(res, 403, 'Cross-origin request denied');
  }

  const assetPath = url.pathname.slice(prefix.length);
  if (!isValidAssetPath(assetPath)) {
    return sendError(res, 404, 'Not found');
  }

  const fetchImpl = options.fetch ?? fetch;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);

  try {
    const upstreamUrl = new URL(assetPath, MODEL_HOST).href;
    const upstream = await fetchImpl(upstreamUrl, {
      method: req.method,
      redirect: 'error',
      signal: controller.signal,
    });
    if (!upstream.ok) {
      return sendError(res, upstream.status === 404 ? 404 : 502, `Upstream HTTP ${upstream.status}`);
    }

    const isRegistry = assetPath === 'db/models.json';
    const headers = {
      'Content-Type': isRegistry ? 'application/json; charset=utf-8' : 'application/octet-stream',
      'Cache-Control': isRegistry ? 'public, max-age=3600' : 'public, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
    };
    const contentLength = upstream.headers.get('content-length');
    if (contentLength && /^\d+$/.test(contentLength)) {
      headers['Content-Length'] = contentLength;
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD' || !upstream.body) {
      return res.end();
    }

    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    await new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      stream.pipe(res);
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return;
    console.error('[translation-models] proxy failed:', assetPath, error?.message ?? error);
    if (!res.headersSent) {
      sendError(res, 502, 'Upstream unavailable');
    } else {
      res.destroy();
    }
  } finally {
    res.off('close', onClose);
  }
}
