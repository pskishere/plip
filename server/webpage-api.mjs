import dns from 'node:dns/promises';
import net from 'node:net';

function isPrivateIp(ip) {
  const normalized = String(ip || '').toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(normalized)) return true;
    return false;
  }
  return true;
}

export function isBlockedWebPageHost(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  if (net.isIP(host)) return isPrivateIp(host);
  return false;
}

async function verifyPublicUrl(targetUrl) {
  if (!targetUrl || (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:')) {
    return false;
  }
  if (targetUrl.username || targetUrl.password) return false;
  if (isBlockedWebPageHost(targetUrl.hostname)) return false;
  if (!net.isIP(targetUrl.hostname.replace(/^\[|\]$/g, ''))) {
    try {
      const records = await dns.lookup(targetUrl.hostname, { all: true });
      if (!records.length || records.some((r) => isPrivateIp(r.address))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sniffCharset(contentType, bytes) {
  const headerMatch = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType || '');
  if (headerMatch?.[1]) return headerMatch[1].trim();
  const sample = Buffer.from(bytes.subarray(0, Math.min(4096, bytes.length))).toString('latin1');
  const metaMatch =
    /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(sample) ||
    /<meta[^>]+http-equiv=["']?content-type["']?[^>]+charset\s*=\s*([a-z0-9._-]+)/i.exec(sample);
  return metaMatch?.[1]?.trim() || 'utf-8';
}

const MAX_WEB_PAGE_BYTES = 2 * 1024 * 1024;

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

export async function fetchVerifiedWebPage(targetStr, signal) {
  let currentUrl;
  try {
    currentUrl = new URL(targetStr);
  } catch {
    throw Object.assign(new Error('Unsupported webpage URL'), { statusCode: 400 });
  }

  for (let hop = 0; hop <= 6; hop += 1) {
    if (!(await verifyPublicUrl(currentUrl))) {
      throw Object.assign(new Error('Unsupported webpage URL'), { statusCode: 400 });
    }
    const upstream = await fetch(currentUrl.toString(), {
      signal,
      redirect: 'manual',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      if (location && hop < 6) {
        currentUrl = new URL(location, currentUrl);
        continue;
      }
    }

    const contentType = upstream.headers.get('content-type') || 'text/html; charset=utf-8';
    const capped = await readCappedBuffer(upstream, MAX_WEB_PAGE_BYTES);
    const charset = sniffCharset(contentType, capped);
    let body;
    try {
      body = new TextDecoder(charset, { fatal: false }).decode(capped);
    } catch {
      body = new TextDecoder('utf-8', { fatal: false }).decode(capped);
    }
    return {
      status: upstream.status,
      finalUrl: currentUrl.toString(),
      contentType,
      charset,
      body,
    };
  }
  throw Object.assign(new Error('Too many redirects'), { statusCode: 502 });
}

export async function serveWebPageProxy(req, res, parsed = new URL(req.url || '/', 'http://localhost')) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const target = (parsed.searchParams.get('url') || '').trim();
    const fetched = await fetchVerifiedWebPage(target, controller.signal);
    res.statusCode = fetched.status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Plip-Final-Url', fetched.finalUrl);
    res.setHeader('X-Plip-Content-Type', fetched.contentType.split(';')[0].trim());
    res.setHeader('X-Plip-Charset', fetched.charset);
    res.end(fetched.body);
  } catch (err) {
    res.statusCode = err?.statusCode || 502;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ message: err instanceof Error ? err.message : 'Article proxy error' }));
  } finally {
    clearTimeout(timer);
  }
}

export async function webPageApi(req, res, notFound, { basePath = '', origin = '' } = {}) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (req.method !== 'GET' || parsed.pathname !== `${basePath}/api/web-page`) {
    return notFound();
  }
  const reqOrigin = req.headers.origin;
  const referer = req.headers.referer;
  if (origin) {
    if (reqOrigin && reqOrigin !== origin) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'Forbidden origin' }));
      return;
    }
    if (!reqOrigin && referer && !referer.startsWith(origin + '/')) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'Forbidden referer' }));
      return;
    }
  }
  await serveWebPageProxy(req, res, parsed);
}
