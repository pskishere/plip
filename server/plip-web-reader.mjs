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
  try {
    file = await open(join(root, asset), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile()) return reply(res, 404, 'Not found');
    const body = req.method === 'HEAD' ? undefined : await file.readFile();
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': info.size,
      'Cache-Control': asset.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Content-Security-Policy': policy,
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(body);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return reply(res, 404, 'Not found');
    throw error;
  } finally {
    await file?.close();
  }
}
