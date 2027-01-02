import { X509Certificate } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import {
  assertSameOrigin,
  isBlockedHost,
  isPrivateIp,
  sendJson,
} from './http-guard.mjs';

const ALLOWED_WEBDAV_METHODS = new Set([
  'PROPFIND',
  'MKCOL',
  'GET',
  'HEAD',
  'PUT',
  'DELETE',
  'MOVE',
]);
const METHODS_WITH_BODY = new Set(['PROPFIND', 'PUT']);
const ALLOWED_DEPTH_VALUES = new Set(['0', '1', 'infinity']);
const ALLOWED_OVERWRITE_VALUES = new Set(['T', 'F']);
const ALLOWED_CONTENT_ENCODINGS = new Set(['gzip', 'deflate', 'br']);

// Fetch standard blocked non-HTTP ports (allows custom WebDAV ports like 5005, 5006, 5244, 8080, 8443).
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

const MAX_WEBDAV_BODY_BYTES = 132 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 60_000;
const AIA_FETCH_TIMEOUT_MS = 5_000;
const AIA_MAX_CERT_BYTES = 32 * 1024;
const AIA_MAX_HOPS = 3;
const AIA_CACHE_MAX = 64;
const AIA_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const USER_AGENT = 'Plip-WebDAV/1.0';
const AIA_RETRY_TLS_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
]);

let cachedTrustedRoots = null;
const aiaOriginCache = new Map();
const aiaCertCache = new Map();

function getTrustedRoots() {
  if (!cachedTrustedRoots) {
    cachedTrustedRoots = tls.rootCertificates.map((pem) => new X509Certificate(pem));
  }
  return cachedTrustedRoots;
}

function cacheGet(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(map, key, value, ttlMs = AIA_CACHE_TTL_MS) {
  if (map.size >= AIA_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function singleHeader(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') return raw[0];
  return '';
}

function sanitizeHeaderValue(raw, maxLen = 1024) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

function sendProxyError(res, status, code) {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  sendJson(res, status, { code }, { 'X-Plip-Webdav-Error': code });
}

export function parseWebDavTargetUrl(rawUrl, { allowPrivateHosts = false } = {}) {
  if (typeof rawUrl !== 'string') return { error: 'invalid_url' };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    return { error: 'invalid_url' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'invalid_url' };
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return { error: 'invalid_url' };
  }
  const portNum = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || BLOCKED_PORTS.has(portNum)) {
    return { error: 'invalid_url' };
  }
  if (!allowPrivateHosts && isBlockedHost(parsed.hostname)) {
    return { error: 'webdav_private_host' };
  }
  return { url: parsed, port: portNum };
}

function createSafeLookup(lookupFn, allowPrivateHosts) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : options;
    const cb = typeof options === 'function' ? options : callback;
    const wantAll = Boolean(opts?.all);
    const bare = String(hostname || '').replace(/^\[|\]$/g, '');
    if (net.isIP(bare)) {
      if (!allowPrivateHosts && isPrivateIp(bare)) {
        cb(Object.assign(new Error('webdav_private_host'), { code: 'WEBDAV_PRIVATE_HOST' }));
        return;
      }
      const family = net.isIPv6(bare) ? 6 : 4;
      if (wantAll) cb(null, [{ address: bare, family }]);
      else cb(null, bare, family);
      return;
    }
    void lookupFn(bare, { all: true }).then(
      (records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(Object.assign(new Error('dns_not_found'), { code: 'ENOTFOUND' }));
          return;
        }
        if (!allowPrivateHosts && records.some((r) => isPrivateIp(r.address))) {
          cb(Object.assign(new Error('webdav_private_host'), { code: 'WEBDAV_PRIVATE_HOST' }));
          return;
        }
        const familyFilter = opts?.family === 4 || opts?.family === 6 ? opts.family : 0;
        const filtered = familyFilter ? records.filter((r) => r.family === familyFilter) : records;
        const chosen = filtered.length ? filtered : records;
        if (wantAll) {
          cb(null, chosen);
        } else {
          cb(null, chosen[0].address, chosen[0].family);
        }
      },
      (err) => cb(err),
    );
  };
}

function isCertValidNow(cert, now = Date.now()) {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  return Number.isFinite(from) && Number.isFinite(to) && now >= from && now <= to;
}

function safeVerifyCert(child, issuer) {
  try {
    return child.checkIssued(issuer) && child.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

function extractCaIssuerUrls(cert) {
  const info = cert?.infoAccess;
  if (typeof info !== 'string' || !info) return [];
  const urls = [];
  for (const line of info.split(/\r?\n/)) {
    const match = /^\s*CA Issuers - URI:(https?:\/\/\S+)\s*$/i.exec(line);
    if (match?.[1]) urls.push(match[1]);
  }
  return urls;
}

async function fetchAiaCertBuffer(rawUrl, { lookup, allowPrivateHosts, maxRedirects = 2 }) {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = parseWebDavTargetUrl(current, { allowPrivateHosts });
    if (validated.error) return null;
    const target = validated.url;
    const transport = target.protocol === 'https:' ? https : http;
    const result = await new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: validated.port,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity' },
          lookup: createSafeLookup(lookup, allowPrivateHosts),
          timeout: AIA_FETCH_TIMEOUT_MS,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            finish({ redirect: res.headers.location, base: target });
            return;
          }
          if (status !== 200) {
            res.resume();
            finish(null);
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.byteLength;
            if (total > AIA_MAX_CERT_BYTES) {
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => finish({ buffer: Buffer.concat(chunks, total) }));
          res.on('error', () => finish(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish(null);
      });
      req.on('error', () => finish(null));
      req.end();
    });

    if (!result) return null;
    if (result.redirect) {
      try {
        current = new URL(result.redirect, result.base).toString();
      } catch {
        return null;
      }
      continue;
    }
    return result.buffer;
  }
  return null;
}

async function probePeerCertificate(targetUrl, port, { lookup, allowPrivateHosts }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (cert) => {
      if (!settled) {
        settled = true;
        resolve(cert);
      }
    };
    const safeLookup = createSafeLookup(lookup, allowPrivateHosts);
    safeLookup(targetUrl.hostname, {}, (err, address) => {
      if (err || !address) {
        finish(null);
        return;
      }
      const socket = tls.connect(
        {
          host: address,
          port,
          servername: net.isIP(targetUrl.hostname.replace(/^\[|\]$/g, '')) ? undefined : targetUrl.hostname,
          // Probe only extracts the public peer certificate for AIA chasing; no HTTP
          // data or credentials are transmitted on this socket.
          rejectUnauthorized: false,
          timeout: AIA_FETCH_TIMEOUT_MS,
        },
        () => {
          let peer = null;
          try {
            peer = socket.getPeerX509Certificate();
          } catch {
            peer = null;
          }
          socket.destroy();
          finish(peer);
        },
      );
      socket.on('timeout', () => {
        socket.destroy();
        finish(null);
      });
      socket.on('error', () => {
        socket.destroy();
        finish(null);
      });
    });
  });
}

async function resolveVerifiedAiaIntermediates(targetUrl, port, { lookup, allowPrivateHosts }) {
  const cached = cacheGet(aiaOriginCache, targetUrl.origin);
  if (cached) return cached;

  const peerLeaf = await probePeerCertificate(targetUrl, port, { lookup, allowPrivateHosts });
  if (!peerLeaf) return null;

  // Walk to the highest certificate already supplied by the server.
  let current = peerLeaf;
  const seenFingerprints = new Set([current.fingerprint256]);
  while (current.issuerCertificate && !seenFingerprints.has(current.issuerCertificate.fingerprint256)) {
    current = current.issuerCertificate;
    seenFingerprints.add(current.fingerprint256);
  }

  const roots = getTrustedRoots();
  const intermediates = [];

  for (let hop = 0; hop < AIA_MAX_HOPS; hop += 1) {
    const matchedRoot = roots.find((root) => isCertValidNow(root) && safeVerifyCert(current, root));
    if (matchedRoot) {
      if (intermediates.length === 0) return null;
      cacheSet(aiaOriginCache, targetUrl.origin, intermediates);
      return intermediates;
    }

    const issuerUrls = extractCaIssuerUrls(current);
    let nextIssuer = null;
    for (const issuerUrl of issuerUrls) {
      let cert = cacheGet(aiaCertCache, issuerUrl);
      if (!cert) {
        const buf = await fetchAiaCertBuffer(issuerUrl, { lookup, allowPrivateHosts });
        if (!buf) continue;
        try {
          cert = new X509Certificate(buf);
        } catch {
          continue;
        }
        cacheSet(aiaCertCache, issuerUrl, cert);
      }
      if (
        cert.ca
        && isCertValidNow(cert)
        && !seenFingerprints.has(cert.fingerprint256)
        && safeVerifyCert(current, cert)
      ) {
        nextIssuer = cert;
        break;
      }
    }
    if (!nextIssuer) return null;
    seenFingerprints.add(nextIssuer.fingerprint256);
    intermediates.push(nextIssuer.toString());
    current = nextIssuer;
  }

  // Final check after the last hop.
  const matchedRoot = roots.find((root) => isCertValidNow(root) && safeVerifyCert(current, root));
  if (!matchedRoot || intermediates.length === 0) return null;
  cacheSet(aiaOriginCache, targetUrl.origin, intermediates);
  return intermediates;
}

function sanitizeResponseContentType(raw) {
  const safe = sanitizeHeaderValue(raw, 256);
  if (!safe) return 'application/octet-stream';
  const mime = safe.split(';')[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml' || mime === 'image/svg+xml') {
    return 'application/octet-stream';
  }
  return safe;
}

function buildOutgoingHeaders(req, method, targetUrl, maxBodyBytes = MAX_WEBDAV_BODY_BYTES) {
  const headers = {
    'User-Agent': USER_AGENT,
    'Accept-Encoding': 'identity',
  };

  const authRaw = singleHeader(req.headers['x-plip-webdav-authorization']);
  if (authRaw) {
    const safeAuth = sanitizeHeaderValue(authRaw, 8192);
    if (!safeAuth) return { error: 'invalid_header' };
    headers.Authorization = safeAuth;
  }

  if (method === 'PROPFIND') {
    const depthRaw = singleHeader(req.headers.depth);
    if (depthRaw) {
      const depth = depthRaw.trim().toLowerCase();
      if (!ALLOWED_DEPTH_VALUES.has(depth)) return { error: 'invalid_header' };
      headers.Depth = depth;
    }
  }

  if (method === 'MOVE') {
    const destRaw = singleHeader(req.headers.destination);
    if (!destRaw) return { error: 'invalid_header' };
    const safeDest = sanitizeHeaderValue(destRaw, 4096);
    if (!safeDest) return { error: 'invalid_header' };
    let destUrl;
    try {
      destUrl = new URL(safeDest);
    } catch {
      return { error: 'invalid_header' };
    }
    if (destUrl.origin !== targetUrl.origin || destUrl.username || destUrl.password) {
      return { error: 'invalid_header' };
    }
    headers.Destination = destUrl.toString();

    const overwriteRaw = singleHeader(req.headers.overwrite);
    if (overwriteRaw) {
      const overwrite = overwriteRaw.trim().toUpperCase();
      if (!ALLOWED_OVERWRITE_VALUES.has(overwrite)) return { error: 'invalid_header' };
      headers.Overwrite = overwrite;
    }
  }

  if (method === 'PUT' || method === 'DELETE' || method === 'MOVE') {
    const ifMatchRaw = singleHeader(req.headers['if-match']);
    if (ifMatchRaw) {
      const safe = sanitizeHeaderValue(ifMatchRaw, 1024);
      if (!safe) return { error: 'invalid_header' };
      headers['If-Match'] = safe;
    }
  }

  if (method === 'PUT') {
    const ifNoneMatchRaw = singleHeader(req.headers['if-none-match']);
    if (ifNoneMatchRaw) {
      const safe = sanitizeHeaderValue(ifNoneMatchRaw, 1024);
      if (!safe) return { error: 'invalid_header' };
      headers['If-None-Match'] = safe;
    }
  }

  if (METHODS_WITH_BODY.has(method)) {
    const ctRaw = singleHeader(req.headers['content-type']);
    if (ctRaw) {
      const safeCt = sanitizeHeaderValue(ctRaw, 256);
      if (!safeCt) return { error: 'invalid_header' };
      headers['Content-Type'] = safeCt;
    }
    const clRaw = singleHeader(req.headers['content-length']);
    if (clRaw) {
      if (!/^\d+$/.test(clRaw.trim())) return { error: 'invalid_header' };
      const declared = Number(clRaw.trim());
      if (!Number.isSafeInteger(declared) || declared > maxBodyBytes) {
        return { error: 'payload_too_large', status: 413 };
      }
      headers['Content-Length'] = String(declared);
    }
  }

  return { headers };
}

function createByteLimiter(maxBytes) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        callback(Object.assign(new Error('payload_too_large'), { code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      callback(null, chunk);
    },
  });
}

function executeUpstreamRequest({
  req,
  res,
  targetUrl,
  port,
  method,
  headers,
  lookup,
  allowPrivateHosts,
  extraCaPems,
  maxBodyBytes,
  timeoutMs,
  socketTimeoutMs,
  canRetryTlsAia,
}) {
  return new Promise((resolve) => {
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const hasBody = METHODS_WITH_BODY.has(method);

    let settled = false;
    let upstreamResponded = false;
    let bodyPipingStarted = false;
    let timedOut = false;
    let activeUpstreamRes = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      res.off('close', onClientClose);
      resolve(outcome);
    };

    const requestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers,
      lookup: createSafeLookup(lookup, allowPrivateHosts),
      timeout: socketTimeoutMs,
      agent: false,
      ...(isHttps && extraCaPems?.length ? { ca: [...tls.rootCertificates, ...extraCaPems] } : {}),
    };

    const upstreamReq = transport.request(requestOptions);

    const onClientClose = () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        activeUpstreamRes?.destroy();
        finish({ done: true });
      }
    };
    res.once('close', onClientClose);

    const totalTimer = setTimeout(() => {
      timedOut = true;
      upstreamReq.destroy();
      activeUpstreamRes?.destroy();
      if (!res.headersSent) sendProxyError(res, 504, 'upstream_timeout');
      finish({ done: true });
    }, timeoutMs);

    upstreamReq.on('timeout', () => {
      timedOut = true;
      upstreamReq.destroy();
    });

    const startBodyPipe = () => {
      if (bodyPipingStarted || settled) return;
      bodyPipingStarted = true;
      if (!hasBody) {
        req.resume();
        if (!upstreamReq.writableEnded && !upstreamReq.destroyed) {
          upstreamReq.end();
        }
        return;
      }

      let sentBytes = 0;
      const onData = (chunk) => {
        sentBytes += chunk.byteLength;
        if (sentBytes > maxBodyBytes) {
          cleanupReqListeners();
          req.resume();
          upstreamReq.destroy();
          if (!res.headersSent) sendProxyError(res, 413, 'payload_too_large');
          finish({ done: true });
          return;
        }
        if (upstreamReq.writableEnded || upstreamReq.destroyed) return;
        const ok = upstreamReq.write(chunk);
        if (!ok) {
          req.pause();
          upstreamReq.once('drain', () => {
            if (!settled) req.resume();
          });
        }
      };
      const onEnd = () => {
        cleanupReqListeners();
        if (!upstreamReq.writableEnded && !upstreamReq.destroyed) {
          upstreamReq.end();
        }
      };
      const onReqAbort = () => {
        cleanupReqListeners();
        if (!upstreamResponded) {
          upstreamReq.destroy();
          finish({ done: true });
        }
      };
      const cleanupReqListeners = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onReqAbort);
        req.off('error', onReqAbort);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('aborted', onReqAbort);
      req.on('error', onReqAbort);
      if (req.readableEnded) {
        onEnd();
      } else {
        req.resume();
      }
    };

    if (isHttps && hasBody) {
      // Wait for TLS verification to succeed before consuming `req` bytes so an
      // incomplete-chain AIA retry can replay the full body without buffering it.
      upstreamReq.once('socket', (socket) => {
        if (socket.authorized) {
          startBodyPipe();
        } else {
          socket.once('secureConnect', startBodyPipe);
        }
      });
    } else {
      startBodyPipe();
    }

    upstreamReq.on('error', (err) => {
      if (upstreamResponded || settled) return;
      if (
        isHttps
        && canRetryTlsAia
        && (!hasBody || !bodyPipingStarted)
        && err
        && typeof err.code === 'string'
        && AIA_RETRY_TLS_CODES.has(err.code)
      ) {
        finish({ retryAia: true });
        return;
      }
      if (err?.code === 'WEBDAV_PRIVATE_HOST') {
        sendProxyError(res, 400, 'webdav_private_host');
      } else if (timedOut || err?.code === 'ETIMEDOUT') {
        sendProxyError(res, 504, 'upstream_timeout');
      } else {
        sendProxyError(res, 502, 'upstream_unreachable');
      }
      finish({ done: true });
    });

    upstreamReq.on('response', async (upstreamRes) => {
      upstreamResponded = true;
      activeUpstreamRes = upstreamRes;
      const status = upstreamRes.statusCode ?? 502;

      if (status >= 300 && status < 400 && status !== 304) {
        upstreamRes.destroy();
        sendProxyError(res, 502, 'upstream_redirect');
        finish({ done: true });
        return;
      }

      const declaredLength = singleHeader(upstreamRes.headers['content-length']);
      if (declaredLength && /^\d+$/.test(declaredLength.trim())) {
        const len = Number(declaredLength.trim());
        if (len > maxBodyBytes) {
          upstreamRes.destroy();
          sendProxyError(res, 413, 'payload_too_large');
          finish({ done: true });
          return;
        }
      }

      const outHeaders = {
        'X-Plip-Webdav-Proxy': '1',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      };

      const etag = sanitizeHeaderValue(singleHeader(upstreamRes.headers.etag), 1024);
      if (etag) outHeaders.ETag = etag;
      const lastModified = sanitizeHeaderValue(singleHeader(upstreamRes.headers['last-modified']), 256);
      if (lastModified) outHeaders['Last-Modified'] = lastModified;
      const dav = sanitizeHeaderValue(singleHeader(upstreamRes.headers.dav), 256);
      if (dav) outHeaders.DAV = dav;

      const bodyless = method === 'HEAD' || status === 204 || status === 304;
      if (!bodyless) {
        outHeaders['Content-Type'] = sanitizeResponseContentType(singleHeader(upstreamRes.headers['content-type']));
        const encoding = sanitizeHeaderValue(singleHeader(upstreamRes.headers['content-encoding']), 64)?.toLowerCase();
        if (encoding && ALLOWED_CONTENT_ENCODINGS.has(encoding)) {
          outHeaders['Content-Encoding'] = encoding;
        }
        if (declaredLength && /^\d+$/.test(declaredLength.trim())) {
          outHeaders['Content-Length'] = declaredLength.trim();
        }
      }

      if (res.destroyed || res.writableEnded) {
        upstreamRes.destroy();
        finish({ done: true });
        return;
      }

      res.writeHead(status, outHeaders);
      if (bodyless) {
        upstreamRes.resume();
        res.end();
        finish({ done: true });
        return;
      }

      try {
        await pipeline(upstreamRes, createByteLimiter(maxBodyBytes), res);
      } catch {
        if (!res.destroyed) res.destroy();
      } finally {
        finish({ done: true });
      }
    });
  });
}

export function clearWebDavProxyCaches() {
  aiaOriginCache.clear();
  aiaCertCache.clear();
}

export async function webdavProxyApi(
  req,
  res,
  notFound,
  {
    basePath = '',
    origin = '',
    allowPrivateHosts = false,
    lookup = dns.lookup,
    maxBodyBytes = MAX_WEBDAV_BODY_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    socketTimeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
    resolveAia = resolveVerifiedAiaIntermediates,
  } = {},
) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (parsed.pathname !== `${basePath}/api/webdav`) {
    return notFound();
  }
  if (req.method !== 'POST') {
    return sendProxyError(res, 405, 'method_not_allowed');
  }

  try {
    assertSameOrigin(req, {
      origin,
      allowMissingOrigin: false,
      checkHost: false,
      requireHeader: ['x-plip-webdav', '1'],
      errorCode: 'forbidden_origin',
    });
  } catch (err) {
    return sendProxyError(res, err?.status || 403, err?.code || 'forbidden_origin');
  }

  const method = singleHeader(req.headers['x-plip-webdav-method']).trim().toUpperCase();
  if (!ALLOWED_WEBDAV_METHODS.has(method)) {
    return sendProxyError(res, 400, 'invalid_method');
  }

  const targetResult = parseWebDavTargetUrl(singleHeader(req.headers['x-plip-webdav-url']), {
    allowPrivateHosts,
  });
  if (targetResult.error) {
    return sendProxyError(res, 400, targetResult.error);
  }

  const outgoing = buildOutgoingHeaders(req, method, targetResult.url, maxBodyBytes);
  if (outgoing.error) {
    return sendProxyError(res, outgoing.status || 400, outgoing.error);
  }

  // Pause incoming request stream until TLS handshake succeeds (for HTTPS body methods)
  // so an AIA intermediate retry can stream the full request body cleanly.
  if (targetResult.url.protocol === 'https:' && METHODS_WITH_BODY.has(method)) {
    req.pause();
  }

  const cachedCaPems = targetResult.url.protocol === 'https:'
    ? cacheGet(aiaOriginCache, targetResult.url.origin)
    : null;

  const firstAttempt = await executeUpstreamRequest({
    req,
    res,
    targetUrl: targetResult.url,
    port: targetResult.port,
    method,
    headers: outgoing.headers,
    lookup,
    allowPrivateHosts,
    extraCaPems: cachedCaPems,
    maxBodyBytes,
    timeoutMs,
    socketTimeoutMs,
    canRetryTlsAia: !cachedCaPems && typeof resolveAia === 'function',
  });

  if (firstAttempt?.retryAia) {
    const aiaPems = await resolveAia(targetResult.url, targetResult.port, {
      lookup,
      allowPrivateHosts,
    }).catch(() => null);
    if (res.destroyed || res.writableEnded) return;
    if (!aiaPems?.length) {
      return sendProxyError(res, 502, 'upstream_tls_error');
    }
    await executeUpstreamRequest({
      req,
      res,
      targetUrl: targetResult.url,
      port: targetResult.port,
      method,
      headers: outgoing.headers,
      lookup,
      allowPrivateHosts,
      extraCaPems: aiaPems,
      maxBodyBytes,
      timeoutMs,
      socketTimeoutMs,
      canRetryTlsAia: false,
    });
  }
}
