import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, createBrotliCompress, createGzip, gzip } from 'node:zlib';
import { reply } from './plip-oauth.mjs';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'], ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'], ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'],
  ['.wasm', 'application/wasm'], ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'], ['.pfb', 'application/octet-stream'], ['.icc', 'application/octet-stream'],
  ['.bcmap', 'application/octet-stream'],
  ['.txt', 'text/plain; charset=utf-8'],
]);
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html', '.js', '.mjs', '.css', '.webmanifest', '.json', '.svg', '.wasm', '.txt', '.bcmap',
]);
const MIN_COMPRESS_BYTES = 1024;
const BROTLI_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };
const GZIP_OPTIONS = { level: 6 };

function pickEncoding(req, ext, size) {
  if (size < MIN_COMPRESS_BYTES || !COMPRESSIBLE_EXTENSIONS.has(ext)) return null;
  const accept = req.headers['accept-encoding'];
  if (typeof accept !== 'string') return null;
  if (/\bbr\b/i.test(accept)) return 'br';
  if (/\bgzip\b/i.test(accept)) return 'gzip';
  return null;
}

const policy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com https://www.youtube.com https://s.ytimg.com",
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  "img-src 'self' blob: data: https:",
  "font-src 'self' blob: data:",
  "connect-src 'self' https: http://127.0.0.1:* http://localhost:*",
  "frame-src 'self' blob: https://accounts.google.com https://www.youtube.com https://www.youtube-nocookie.com",
  "media-src 'self' blob: data: https:",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

const STREAM_THRESHOLD_BYTES = 256 * 1024;

export async function serveWebReader(req, res, root, route) {
  if (route === '/app') {
    res.writeHead(308, { Location: '/app/', 'Cache-Control': 'no-store' });
    return res.end();
  }
  const asset = route.slice('/app/'.length) || 'index.html';
  if (!asset.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
    return reply(res, 404, 'Not found');
  }
  const ext = extname(asset);
  const type = mime.get(ext);
  if (!type) return reply(res, 404, 'Not found');
  let file;
  let handedToStream = false;
  try {
    file = await open(join(root, asset), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile()) return reply(res, 404, 'Not found');
    const isImmutable = asset.startsWith('assets/');
    const encoding = pickEncoding(req, ext, info.size);
    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}${encoding ? `-${encoding}` : ''}"`;
    const headers = {
      'Content-Type': type,
      'Cache-Control': isImmutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
      Vary: 'Accept-Encoding',
      'Content-Security-Policy': policy,
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Content-Type-Options': 'nosniff',
    };
    if (asset === 'sw.js') {
      headers['Service-Worker-Allowed'] = '/app/';
    }
    if (encoding) {
      headers['Content-Encoding'] = encoding;
    }
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some(tag => tag.trim() === etag || tag.trim() === '*')) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, encoding ? headers : { ...headers, 'Content-Length': info.size });
      return res.end();
    }
    if (info.size >= STREAM_THRESHOLD_BYTES) {
      res.writeHead(200, encoding ? headers : { ...headers, 'Content-Length': info.size });
      handedToStream = true;
      const stream = file.createReadStream({ autoClose: true });
      const encoder = encoding === 'br'
        ? createBrotliCompress(BROTLI_OPTIONS)
        : encoding === 'gzip'
          ? createGzip(GZIP_OPTIONS)
          : null;
      await new Promise((resolve, reject) => {
        stream.on('error', reject);
        encoder?.on('error', reject);
        res.on('close', resolve);
        res.on('finish', resolve);
        if (encoder) {
          stream.pipe(encoder).pipe(res);
        } else {
          stream.pipe(res);
        }
      });
      return;
    }
    const rawBody = await file.readFile();
    const body = encoding === 'br'
      ? await brotliAsync(rawBody, BROTLI_OPTIONS)
      : encoding === 'gzip'
        ? await gzipAsync(rawBody, GZIP_OPTIONS)
        : rawBody;
    res.writeHead(200, { ...headers, 'Content-Length': body.length });
    return res.end(body);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return reply(res, 404, 'Not found');
    throw error;
  } finally {
    if (!handedToStream) await file?.close();
  }
}
