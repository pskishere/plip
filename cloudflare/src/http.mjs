// Web-standard HTTP utilities & security guards for Cloudflare Workers.
// Mirrors server/http-guard.mjs and server/plip-oauth.mjs without Node HTTP/DNS coupling.

import { isBlockedHost, isPrivateIp } from '../../server/http-guard.mjs';

export { isBlockedHost, isPrivateIp };

export class WorkerApiError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.code = code;
    this.status = status;
    this.statusCode = status;
  }
}

export function reply(status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function jsonResponse(status, value, extraHeaders = {}) {
  return reply(status, JSON.stringify(value), 'application/json; charset=utf-8', extraHeaders);
}

export function sendApiJson(status, value, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function withNoIndex(response, route) {
  if (response.status === 101 || response.webSocket) {
    return response;
  }
  if (
    route === '/admin' ||
    route.startsWith('/admin/') ||
    route.startsWith('/api/') ||
    route.startsWith('/app/api/')
  ) {
    const headers = new Headers(response.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}

export function assertSameOriginWeb(
  request,
  {
    origin = '',
    allowedHosts = [],
    allowMissingOrigin = false,
    checkHost = Boolean(origin),
    requireHeader = null,
    errorCode = 'forbidden_origin',
  } = {},
) {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new WorkerApiError(errorCode, 403);
  }
  if (requireHeader) {
    const [headerName, expectedValue] = requireHeader;
    if (request.headers.get(headerName) !== expectedValue) {
      throw new WorkerApiError(errorCode, 403);
    }
  }
  const reqOrigin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  const reqHost = request.headers.get('host');
  if (origin) {
    const originUrl = new URL(origin);
    const permittedHosts = new Set([originUrl.host, ...allowedHosts.filter(Boolean)]);
    if (checkHost && reqHost && !permittedHosts.has(reqHost)) {
      throw new WorkerApiError(errorCode, 403);
    }
    if (reqOrigin) {
      if (reqOrigin !== originUrl.origin) {
        throw new WorkerApiError(errorCode, 403);
      }
    } else if (!allowMissingOrigin) {
      if (referer) {
        let refUrl;
        try {
          refUrl = new URL(referer);
        } catch {
          throw new WorkerApiError(errorCode, 403);
        }
        if (refUrl.origin !== originUrl.origin) {
          throw new WorkerApiError(errorCode, 403);
        }
      } else {
        throw new WorkerApiError(errorCode, 403);
      }
    }
  } else if (reqOrigin) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(reqOrigin);
    } catch {
      throw new WorkerApiError(errorCode, 403);
    }
    if (reqHost && parsedOrigin.host !== reqHost) {
      throw new WorkerApiError(errorCode, 403);
    }
  } else if (!allowMissingOrigin && referer) {
    let parsedRef;
    try {
      parsedRef = new URL(referer);
    } catch {
      throw new WorkerApiError(errorCode, 403);
    }
    if (reqHost && parsedRef.host !== reqHost) {
      throw new WorkerApiError(errorCode, 403);
    }
  }
}

export async function readLimitedBytesWeb(request, maxBytes, tooLargeCode = 'payload_too_large') {
  const declared = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WorkerApiError(tooLargeCode, 413);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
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
        throw new WorkerApiError(tooLargeCode, 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readLimitedTextWeb(request, maxBytes, tooLargeCode = 'payload_too_large') {
  const bytes = await readLimitedBytesWeb(request, maxBytes, tooLargeCode);
  return new TextDecoder('utf-8').decode(bytes);
}

export async function readJsonBodyWeb(
  request,
  maxBytes,
  {
    allowEmpty = false,
    tooLargeCode = 'payload_too_large',
    invalidJsonCode = 'invalid_json',
  } = {},
) {
  const raw = await readLimitedTextWeb(request, maxBytes, tooLargeCode);
  if (!raw.trim()) {
    if (allowEmpty) return {};
    throw new WorkerApiError(invalidJsonCode, 400);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkerApiError(invalidJsonCode, 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkerApiError(invalidJsonCode, 400);
  }
  return parsed;
}

export async function readFormWeb(request, maxBytes) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(contentType)) return null;
  try {
    const text = await readLimitedTextWeb(request, maxBytes, 'payload_too_large');
    return new URLSearchParams(text);
  } catch {
    return null;
  }
}

export function verifyPublicUrlWeb(
  targetUrl,
  { allowedProtocols = ['https:', 'http:'], allowedPorts = null } = {},
) {
  if (!targetUrl || !allowedProtocols.includes(targetUrl.protocol)) return false;
  if (targetUrl.username || targetUrl.password) return false;
  if (allowedPorts && targetUrl.port && !allowedPorts.includes(targetUrl.port)) return false;
  if (isBlockedHost(targetUrl.hostname)) return false;
  return true;
}

export async function readResponseCappedBytes(response, maxBytes, tooLargeCode = 'too_large') {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new WorkerApiError(tooLargeCode, 413);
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
        throw new WorkerApiError(tooLargeCode, 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Sentinel public IP lookup passed into shared server/ modules (`runWebSearch`).
 * `isBlockedHost` / `isPrivateIp` still block localhost, `.local`, `.internal`,
 * and literal private IPs before `lookup` runs, while Cloudflare Workers' egress
 * layer enforces private/loopback/metadata IP blocking at the network boundary.
 */
export async function workerPublicLookup() {
  return [{ address: '93.184.216.34', family: 4 }];
}
