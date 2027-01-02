import dns from 'node:dns/promises';
import net from 'node:net';

export class ApiError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.code = code;
    this.status = status;
    this.statusCode = status;
  }
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(ip) {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  let working = clean;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1, ::127.0.0.1, 64:ff9b::127.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4 = working.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const [a, b, c, d] = v4.split('.').map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => Number.parseInt(g, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isPrivateIp(ip) {
  const normalized = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(normalized)) return isPrivateIpv4(normalized);
  if (net.isIPv6(normalized)) {
    const s = expandIpv6(normalized);
    if (!s) return true;
    const allZero = s.every((n) => n === 0);
    if (allZero) return true; // ::
    if (s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0 && s[4] === 0 && s[5] === 0 && s[6] === 0 && s[7] === 1) {
      return true; // ::1
    }
    if ((s[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((s[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((s[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((s[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (s[0] === 0x0100 && s[1] === 0 && s[2] === 0 && s[3] === 0) return true; // 100::/64 discard
    if (s[0] === 0x2001 && s[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (s[0] === 0x0064 && s[1] === 0xff9b && ((s[2] === 0 && s[3] === 0 && s[4] === 0 && s[5] === 0) || s[2] === 0x0001)) {
      return true;
    }
    const embeddedV4 = `${s[6] >> 8}.${s[6] & 0xff}.${s[7] >> 8}.${s[7] & 0xff}`;
    // IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96, IPv4-compatible ::/96
    const isMapped = s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0 && s[4] === 0 && s[5] === 0xffff;
    const isTranslated = s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0 && s[4] === 0xffff && s[5] === 0;
    const isCompat = s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0 && s[4] === 0 && s[5] === 0;
    if ((isMapped || isTranslated || isCompat) && isPrivateIpv4(embeddedV4)) return true;
    return false;
  }
  return true;
}

export function isBlockedHost(hostname) {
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

export async function verifyPublicUrl(
  targetUrl,
  { allowedProtocols = ['https:', 'http:'], allowedPorts = null, lookup = dns.lookup } = {},
) {
  if (!targetUrl || !allowedProtocols.includes(targetUrl.protocol)) return false;
  if (targetUrl.username || targetUrl.password) return false;
  if (allowedPorts && targetUrl.port && !allowedPorts.includes(targetUrl.port)) return false;
  if (isBlockedHost(targetUrl.hostname)) return false;
  const rawHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(rawHost)) return !isPrivateIp(rawHost);
  try {
    const records = await lookup(rawHost, { all: true });
    if (!Array.isArray(records) || records.length === 0) return false;
    return !records.some((record) => isPrivateIp(record.address));
  } catch {
    return false;
  }
}

export function assertSameOrigin(
  req,
  {
    origin = '',
    allowMissingOrigin = false,
    checkHost = Boolean(origin),
    requireHeader = null,
    errorCode = 'forbidden_origin',
  } = {},
) {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new ApiError(errorCode, 403);
  }
  if (requireHeader) {
    const [headerName, expectedValue] = requireHeader;
    if (req.headers[headerName] !== expectedValue) {
      throw new ApiError(errorCode, 403);
    }
  }
  const reqOrigin = req.headers.origin;
  const referer = req.headers.referer;
  if (origin) {
    const originUrl = new URL(origin);
    if (checkHost && req.headers.host && originUrl.host !== req.headers.host) {
      throw new ApiError(errorCode, 403);
    }
    if (reqOrigin) {
      if (reqOrigin !== originUrl.origin) {
        throw new ApiError(errorCode, 403);
      }
    } else if (!allowMissingOrigin) {
      throw new ApiError(errorCode, 403);
    } else if (referer && referer !== originUrl.origin && !referer.startsWith(`${originUrl.origin}/`)) {
      throw new ApiError(errorCode, 403);
    }
    return;
  }
  if (reqOrigin && req.headers.host) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(reqOrigin);
    } catch {
      throw new ApiError(errorCode, 403);
    }
    if (parsedOrigin.host !== req.headers.host) {
      throw new ApiError(errorCode, 403);
    }
  }
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export async function readLimitedBody(req, maxBytes, { tooLargeCode = 'payload_too_large' } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ApiError(tooLargeCode, 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function readJsonBody(
  req,
  maxBytes,
  {
    allowEmpty = false,
    requireObject = true,
    tooLargeCode = 'payload_too_large',
    invalidJsonCode = 'invalid_json',
  } = {},
) {
  const text = await readLimitedBody(req, maxBytes, { tooLargeCode });
  if (allowEmpty && !text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(invalidJsonCode, 400);
  }
  if (requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new ApiError(invalidJsonCode, 400);
  }
  return parsed;
}

export function createRequestAbort(res, timeoutMs = 0) {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      res.off('close', onClose);
    },
  };
}
