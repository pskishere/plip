import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { reply } from './plip-oauth.mjs';

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'], ['.png', 'image/png'], ['.wasm', 'application/wasm'],
  ['.ttf', 'font/ttf'], ['.pfb', 'application/octet-stream'], ['.icc', 'application/octet-stream'],
  ['.bcmap', 'application/octet-stream'],
  ['.txt', 'text/plain; charset=utf-8'],
]);
const policy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com",
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  "img-src 'self' blob: data: https:",
  "font-src 'self' blob: data:",
  "connect-src 'self' https: http://127.0.0.1:* http://localhost:*",
  "frame-src 'self' blob: https://accounts.google.com",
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
  const type = mime.get(extname(asset));
  if (!type) return reply(res, 404, 'Not found');
  let file;
  let handedToStream = false;
  try {
    file = await open(join(root, asset), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile()) return reply(res, 404, 'Not found');
    const isImmutable = asset.startsWith('assets/');
    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': type,
      'Cache-Control': isImmutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
      'Content-Security-Policy': policy,
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Content-Type-Options': 'nosniff',
    };
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some(tag => tag.trim() === etag || tag.trim() === '*')) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'Content-Length': info.size });
      return res.end();
    }
    if (info.size >= STREAM_THRESHOLD_BYTES) {
      res.writeHead(200, { ...headers, 'Content-Length': info.size });
      handedToStream = true;
      const stream = file.createReadStream({ autoClose: true });
      await new Promise((resolve, reject) => {
        stream.on('error', reject);
        res.on('close', resolve);
        res.on('finish', resolve);
        stream.pipe(res);
      });
      return;
    }
    const body = await file.readFile();
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
    return res.end(body);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return reply(res, 404, 'Not found');
    throw error;
  } finally {
    if (!handedToStream) await file?.close();
  }
}
