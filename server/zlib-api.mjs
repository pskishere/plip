import { forgetSession, readSession, rememberSession, sessionSeconds } from './zlib-sessions.mjs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { existsSync, readFileSync } from 'node:fs';

const packagedSites = new URL('./zlib-sites.json', import.meta.url);
const sites = JSON.parse(readFileSync(existsSync(packagedSites) ? packagedSites : new URL('../shared/zlib-sites.json', import.meta.url), 'utf8'));
const maxBytes = 256 * 1024 * 1024;
const jsonHeaders = { source: 'android', accept: 'application/json' };

class ApiError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new ApiError('invalid_request', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function eapi(mirror, path, options, login = false) {
  const response = await fetch(mirror + path, {
    ...options, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(25000),
  });
  if (response.status === 429) throw new ApiError('rate_limited', 429);
  if (response.status >= 500) throw new ApiError('unavailable');
  const body = await response.json();
  if (response.ok && body.success === 1) return body;
  const message = String(body.error ?? '');
  if (login) throw new ApiError('login_rejected', 401);
  if (/limit|quota/i.test(message)) throw new ApiError('quota', 403);
  if (response.status === 401 || /login|credentials|authorized/i.test(message)) throw new ApiError('login_required', 401);
  throw new ApiError('file_unavailable', 404);
}

async function sendFile(res, ref, session, mirror, hosted) {
  const cookies = `remix_userid=${session.id}; remix_userkey=${session.key}`;
  const data = await eapi(mirror, `/eapi/book/${ref.id}/${ref.hash}/file`, { headers: {
    ...jsonHeaders, 'remix-userid': session.id, 'remix-userkey': session.key, cookie: cookies,
  } });
  const link = data.file?.downloadLink || data.downloadLink || data.url || data.link;
  if (typeof link !== 'string' || !link) throw new ApiError('file_unavailable');
  let url = new URL(link, mirror);
  const signal = AbortSignal.timeout(240000);
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw new ApiError('file_unavailable');
    if (hosted && (url.port || !(sites.includes(url.hostname) ||
        ['cdn-zlib.sk', 'zlibcdn.com'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))))) {
      throw new ApiError('file_unavailable');
    }
    const headers = { referer: mirror + '/' };
    if (url.origin === mirror) headers.cookie = cookies;
    const file = await fetch(url, { headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(file.status)) {
      await file.body?.cancel();
      const location = file.headers.get('location');
      if (!location) throw new ApiError('file_unavailable');
      url = new URL(location, url);
      continue;
    }
    if (!file.ok || !file.body || /text\/html|application\/json/i.test(file.headers.get('content-type') || '')) {
      await file.body?.cancel();
      throw new ApiError('file_unavailable');
    }
    if (Number(file.headers.get('content-length')) > maxBytes) {
      await file.body.cancel();
      throw new ApiError('too_large', 413);
    }
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('x-content-type-options', 'nosniff');
    let size = 0;
    await pipeline(Readable.fromWeb(file.body), new Transform({
      transform(chunk, encoding, done) {
        size += chunk.length;
        if (size > maxBytes) return done(new ApiError('too_large', 413));
        done(null, chunk);
      },
    }), res);
    return;
  }
  throw new ApiError('file_unavailable');
}

async function sendCover(req, res) {
  const url = URL.parse(await readBody(req));
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.endsWith('.cdn-zlib.sk')) throw new ApiError('invalid_cover', 400);
  const file = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const type = file.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const limit = 2 * 1024 * 1024;
  if (!file.ok || !file.body || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type) ||
      Number(file.headers.get('content-length')) > limit) {
    await file.body?.cancel();
    throw new ApiError('cover_unavailable', 404);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of file.body) {
    size += chunk.byteLength;
    if (size > limit) throw new ApiError('cover_unavailable', 413);
    chunks.push(chunk);
  }
  if (!size) throw new ApiError('cover_unavailable', 404);
  res.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff' });
  res.end(Buffer.concat(chunks));
}

export async function zlibApi(req, res, next, { basePath = '' } = {}) {
  const action = req.url?.slice(basePath.length).match(/^\/api\/zlib\/(search|cover|account|login|logout|download)$/)?.[1];
  if (!action) return next();
  res.setHeader('cache-control', 'no-store');
  try {
    if (req.method !== 'POST') throw new ApiError('invalid_request', 405);
    if (action === 'cover') return await sendCover(req, res);
    const host = req.headers['x-zlib-site'] ?? sites[0];
    if (!sites.includes(host)) throw new ApiError('invalid_site', 400);
    const mirror = 'https://' + host;
    if (action === 'search') {
      const form = new URLSearchParams(await readBody(req));
      const query = (form.get('message') || '').trim();
      const page = Number(form.get('page'));
      if (!query || [...query].length > 200 || !Number.isSafeInteger(page) || page < 1) throw new ApiError('invalid_query', 400);
      return json(res, await eapi(mirror, '/eapi/book/search', { method: 'POST', headers: jsonHeaders, signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({message: query, page: String(page), limit: '10'}) }));
    }
    const origin = new URL(req.headers.origin || 'about:blank');
    if (origin.host !== req.headers.host || !req.headers['content-type']?.startsWith('application/json'))
      throw new ApiError('invalid_request', 403);
    if (origin.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(origin.hostname))
      throw new ApiError('https_required', 403);
    const body = JSON.parse(await readBody(req));
    const suffix = host === sites[0] ? '' : '_' + host.replaceAll('.', '_');
    const cookieName = 'plip_zlib_session' + suffix;
    const cookies = (req.headers.cookie || '').split(';').map(part => part.trim());
    const candidate = cookies.find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const token = /^[a-f0-9]{64}$/.test(candidate ?? '') ? candidate : undefined;
    const saved = await readSession(token);
    const session = saved && (saved.host ?? sites[0]) === host ? saved : null;
    const flags = `; Path=${basePath}/; HttpOnly; SameSite=Strict` + (origin.protocol === 'https:' ? '; Secure' : '');
    if (action === 'account') return json(res, session?.email ?? null);
    if (action === 'logout') {
      if (session) await forgetSession(token);
      res.setHeader('set-cookie', cookieName + '=; Max-Age=0' + flags);
      return json(res, null);
    }
    if (action === 'login') {
      if (typeof body.email !== 'string' || !body.email.trim() || typeof body.password !== 'string' || !body.password)
        throw new ApiError('login_rejected', 400);
      const email = body.email.trim();
      const data = await eapi(mirror, '/eapi/user/login', { method: 'POST', headers: jsonHeaders,
        body: new URLSearchParams({email, password: body.password}) }, true);
      const id = String(data.user?.id ?? '');
      const key = data.user?.remix_userkey || data.user?.remix_user_key;
      if (!/^\d+$/.test(id) || typeof key !== 'string' || !/^[\x21-\x7e]+$/.test(key) || /[;,\\"]/.test(key))
        throw new ApiError('invalid_response');
      const newToken = await rememberSession({ email, id, key, host });
      if (session) await forgetSession(token);
      res.setHeader('set-cookie', `${cookieName}=${newToken}; Max-Age=${sessionSeconds}` + flags);
      return json(res, email);
    }
    if (!session) throw new ApiError('login_required', 401);
    if (!/^\d{1,32}$/.test(body.id) || !/^[a-zA-Z0-9]{1,128}$/.test(body.hash) ||
        typeof body.id !== 'string' || typeof body.hash !== 'string') throw new ApiError('invalid_request', 400);
    try {
      await sendFile(res, body, session, mirror, Boolean(basePath));
    } catch (error) {
      if (error.message === 'login_required') await forgetSession(token);
      throw error;
    }
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    const code = error instanceof ApiError ? error.message : error.name === 'TimeoutError' ? 'timeout' : 'network';
    json(res, { error: code }, error.status ?? 502);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createServer((req, res) => zlibApi(req, res, () => { res.writeHead(404); res.end(); }))
    .listen(Number(process.env.PORT || 8787), '127.0.0.1');
}
