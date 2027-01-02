// Cloudflare Workers entry point for Plip Control + Web Reader + Plugins.
// Runs 100% on Cloudflare Free Tier (Workers + Static Assets + D1 + SQLite Durable Objects).

import { createHash, timingSafeEqual } from 'node:crypto';
import { buildModelMirrorsManifest } from '../../server/model-mirrors.mjs';
import { updateFor } from '../../server/plip-releases.mjs';
import {
  buildLlmsFullTxt,
  buildLlmsTxt,
  buildRobotsTxt,
  buildSitemapXml,
} from '../../server/plip-seo.mjs';
import { HAS_WEB_READER } from './asset-manifest.generated.mjs';
import {
  createD1AccountStore,
  createD1AppleSignIn,
  createD1ModelStore,
  createD1ReleaseStore,
} from './d1-stores.mjs';
import {
  deviceCorsHeaders,
  isValidChannel,
} from './device-hub-core.mjs';
import {
  jsonResponse,
  readFormWeb,
  reply,
  withNoIndex,
} from './http.mjs';
import { handleModelRelay } from './model-relay-worker.mjs';
import {
  handleEdgeTts,
  handlePluginProxy,
  handleTranslationModels,
  handleWebDavProxy,
  handleWebPage,
  handleWebSearch,
  probeEdgeTts,
} from './proxies.mjs';
import {
  PLATFORM_NAMES,
  renderAdminResponse,
  renderLandingPage,
  renderPrivacyResponse,
  renderYtEmbedResponse,
  resolveRequestLocale,
  SITE_LANGUAGE_COOKIE,
} from './site-pages.mjs';

const sha256Buf = (value) => createHash('sha256').update(value).digest();

function parseCsv(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveOrigin(env, requestUrl) {
  const configured = String(env.PLIP_ORIGIN ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return requestUrl.origin;
}

function checkAdminAuth(request, adminPassword) {
  if (!adminPassword || adminPassword.length < 24) return false;
  const auth = request.headers.get('authorization') ?? '';
  const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(auth)?.[1];
  if (!encoded) return false;
  const expected = sha256Buf(`plip-admin:${adminPassword}`);
  const actual = sha256Buf(Buffer.from(encoded, 'base64'));
  return timingSafeEqual(expected, actual);
}

function textStatic(body, contentType, cacheControl = 'public, max-age=3600', isHead = false) {
  return new Response(isHead ? null : body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function createWorkerHandler({ fetchImpl = fetch } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const route = url.pathname;
      const read = request.method === 'GET' || request.method === 'HEAD';
      const isHead = request.method === 'HEAD';
      const origin = resolveOrigin(env, url);
      const allowedHosts = parseCsv(env.PLIP_ALLOWED_HOSTS);

      const response = await (async () => {
        if (request.method === 'GET' && route === '/healthz') {
          return jsonResponse(200, { status: 'ok', runtime: 'cloudflare-workers' });
        }

        if (read && route === '/app') {
          return new Response(null, {
            status: 308,
            headers: { Location: '/app/', 'Cache-Control': 'no-store' },
          });
        }

        if (read && route === '/plugins') {
          return new Response(null, {
            status: 308,
            headers: { Location: '/plugins/', 'Cache-Control': 'no-store' },
          });
        }

        // Legacy /downloads/:filename compatibility without VPS disk:
        // redirect cleanly to configured mirror (China visitors when available) or GitHub Releases.
        const downloadMatch = read ? /^\/downloads\/([A-Za-z0-9][A-Za-z0-9._-]*\.(?:dmg|exe|apk|tar\.gz|AppImage|deb|rpm|zip))$/.exec(route) : null;
        if (downloadMatch) {
          const filename = downloadMatch[1];
          const releaseStoreForDl = createD1ReleaseStore(env.DB, {
            extraDownloadHosts: env.PLIP_DOWNLOAD_HOSTS || undefined,
          });
          const latest = await releaseStoreForDl.latest();
          const isChina = (request.cf?.country || '').toUpperCase() === 'CN';
          const matchesName = (href) => {
            try {
              const parsed = new URL(href);
              return parsed.origin !== origin && parsed.pathname.endsWith(`/${filename}`);
            } catch {
              return false;
            }
          };
          const cnPool = [
            ...Object.values(latest?.downloads_cn ?? {}),
            ...(latest?.android?.mirrors ?? []),
            ...(latest?.android_eink?.mirrors ?? []),
            ...Object.values(latest?.platforms ?? {}).flatMap((p) => p?.mirrors ?? []),
          ];
          const globalPool = [
            ...Object.values(latest?.downloads ?? {}),
            ...(latest?.android?.url ? [latest.android.url] : []),
            ...(latest?.android_eink?.url ? [latest.android_eink.url] : []),
            ...Object.values(latest?.platforms ?? {}).map((p) => p?.url).filter(Boolean),
          ];
          const preferred = isChina
            ? cnPool.find(matchesName) ?? globalPool.find(matchesName)
            : globalPool.find(matchesName) ?? cnPool.find(matchesName);
          const version = latest?.version || '1.0.2';
          const fallbackGithub = `https://github.com/pskishere/plip/releases/download/v${version}/${encodeURIComponent(filename)}`;
          return new Response(null, {
            status: 302,
            headers: {
              Location: preferred || fallbackGithub,
              'Cache-Control': 'public, max-age=300',
              'Referrer-Policy': 'no-referrer',
            },
          });
        }

        const modelMirrors = buildModelMirrorsManifest({
          modelscopeRepo: env.PLIP_MODELSCOPE_MIRROR_REPO || undefined,
          modelscopeRevision: env.PLIP_MODELSCOPE_MIRROR_REVISION || 'master',
          translationMirrorBases: parseCsv(env.PLIP_TRANSLATION_MODELS_MIRRORS),
        });

        // Web Reader API proxies (/app/api/*)
        if (route.startsWith('/app/api/')) {
          if (route.startsWith('/app/api/model/')) {
            const store = createD1ModelStore(env.DB);
            const res = await handleModelRelay(request, url, {
              basePath: '/app',
              origin,
              allowedHosts,
              redirectUri: `${origin}/app/auth/callback`,
              store,
              fetchImpl,
            });
            if (res) return res;
          }
          if (route.startsWith('/app/api/tts/')) {
            const res = await handleEdgeTts(request, url, { basePath: '/app', origin, allowedHosts, fetchImpl });
            if (res) return res;
          }
          if (route.startsWith('/app/api/translation-models/')) {
            const res = await handleTranslationModels(request, url, {
              basePath: '/app',
              origin,
              mirrorBases: modelMirrors.bergamotBases,
              fetchImpl,
            });
            if (res) return res;
          }
          if (route === '/app/api/web-page') {
            const res = await handleWebPage(request, url, { basePath: '/app', origin, allowedHosts, fetchImpl });
            if (res) return res;
          }
          if (route === '/app/api/web-search') {
            const res = await handleWebSearch(request, url, { basePath: '/app', origin, allowedHosts, fetchImpl });
            if (res) return res;
          }
          if (route === '/app/api/webdav') {
            const res = await handleWebDavProxy(request, url, { basePath: '/app', origin, allowedHosts, fetchImpl });
            if (res) return res;
          }
          if (route.startsWith('/app/api/plugin/')) {
            const res = await handlePluginProxy(request, url, {
              basePath: '/app',
              origin,
              assetsBinding: env.ASSETS ?? null,
              fetchImpl,
            });
            if (res) return res;
          }
          return reply(404, 'Not found');
        }

        // Device Events Signaling Hub (/api/device-events/*)
        if (
          route === '/api/device-events/ws' ||
          route === '/api/device-events/stream' ||
          route === '/api/device-events/emit'
        ) {
          const cors = deviceCorsHeaders(request, origin);
          if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: cors });
          }
          // Zero-DO-cost fast path: new clients append `accept=ws` on initial EventSource probe
          // so Cloudflare Worker immediately tells them to switch to WebSocket Hibernation
          // without waking or billing any Durable Object for SSE.
          if (
            route === '/api/device-events/stream' &&
            request.method === 'GET' &&
            url.searchParams.get('accept') === 'ws'
          ) {
            return new Response(
              'event: plip-upgrade\ndata: {"transport":"ws","path":"/api/device-events/ws"}\n\n',
              {
                status: 200,
                headers: {
                  ...cors,
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-cache, no-transform',
                },
              },
            );
          }

          if (!env.DEVICE_HUB) {
            return jsonResponse(503, { error: 'device_hub_unavailable' }, cors);
          }

          let channel = url.searchParams.get('channel') ?? '';
          let forwardRequest = request;
          if (route === '/api/device-events/emit' && request.method === 'POST') {
            const rawText = await request.text();
            let parsed;
            try {
              parsed = JSON.parse(rawText);
            } catch {
              return jsonResponse(400, { error: 'invalid_json' }, cors);
            }
            channel = typeof parsed?.channel === 'string' ? parsed.channel : '';
            forwardRequest = new Request(request.url, {
              method: 'POST',
              headers: request.headers,
              body: rawText,
            });
          }

          if (!isValidChannel(channel)) {
            return jsonResponse(400, { error: 'invalid_channel' }, cors);
          }
          const stub = env.DEVICE_HUB.get(env.DEVICE_HUB.idFromName(channel));
          return stub.fetch(forwardRequest);
        }

        // Public pages & SEO
        if (read && route === '/yt-embed') {
          return renderYtEmbedResponse(url, isHead);
        }

        const releaseStore = createD1ReleaseStore(env.DB, {
          extraDownloadHosts: env.PLIP_DOWNLOAD_HOSTS || undefined,
        });

        if (read && route === '/robots.txt') {
          return textStatic(buildRobotsTxt(origin), 'text/plain; charset=utf-8', 'public, max-age=3600', isHead);
        }
        if (read && route === '/sitemap.xml') {
          const latest = await releaseStore.latest();
          return textStatic(buildSitemapXml(origin, latest), 'application/xml; charset=utf-8', 'public, max-age=300', isHead);
        }
        if (read && route === '/llms.txt') {
          const latest = await releaseStore.latest();
          return textStatic(buildLlmsTxt(origin, latest), 'text/plain; charset=utf-8', 'public, max-age=300', isHead);
        }
        if (read && route === '/llms-full.txt') {
          const latest = await releaseStore.latest();
          return textStatic(buildLlmsFullTxt(origin, latest), 'text/plain; charset=utf-8', 'public, max-age=300', isHead);
        }
        if (read && (route === '/privacy' || route === '/privacy/')) {
          return renderPrivacyResponse(origin);
        }
        if (read && route === '/') {
          const latest = await releaseStore.latest();
          const { locale, persistCookie } = resolveRequestLocale(request, url);
          const html = renderLandingPage(latest, {
            hasReader: HAS_WEB_READER,
            locale,
            origin,
            explicitLocale: persistCookie,
          });
          const headers = { Vary: 'Accept-Language, Cookie' };
          if (persistCookie) {
            const secure = origin.startsWith('https://') ? '; Secure' : '';
            headers['Set-Cookie'] = `${SITE_LANGUAGE_COOKIE}=${locale}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
          }
          return reply(200, isHead ? '' : html, 'text/html; charset=utf-8', headers);
        }

        // Release & mirror APIs
        if (request.method === 'GET' && route === '/api/releases/latest') {
          const latest = await releaseStore.latest();
          return latest
            ? jsonResponse(200, latest, { 'Access-Control-Allow-Origin': '*' })
            : reply(404, 'No release published', 'text/plain; charset=utf-8', { 'Access-Control-Allow-Origin': '*' });
        }
        if (read && route === '/api/model-mirrors.json') {
          const body = `${JSON.stringify(modelMirrors, null, 2)}\n`;
          return new Response(isHead ? null : body, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=300, must-revalidate',
              'Access-Control-Allow-Origin': '*',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
        const updateMatch = /^\/api\/updates\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(route);
        if (request.method === 'GET' && updateMatch) {
          const latest = await releaseStore.latest();
          const routeHeader =
            request.headers.get('x-plip-download-route') ??
            url.searchParams.get('route') ??
            'auto';
          const update = updateFor(
            latest,
            `${updateMatch[1]}-${updateMatch[2]}`,
            updateMatch[3],
            request.headers.get('x-plip-update-build') ?? undefined,
            routeHeader,
          );
          return update ? jsonResponse(200, update) : new Response(null, { status: 204 });
        }

        // OAuth (Apple only)
        const appleConfigured = Boolean(
          env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY,
        );
        if (request.method === 'GET' && route === '/api/auth/providers') {
          return jsonResponse(200, { apple: appleConfigured });
        }
        if (route.startsWith('/api/claude-linked/')) {
          return jsonResponse(503, { error: 'claude_linked_unavailable' });
        }
        if (/^\/api\/apple\/(start|status|callback)$/.test(route)) {
          const webOrigins = parseCsv(env.PLIP_WEB_ORIGINS);
          const reqOrigin = request.headers.get('origin');
          const corsExtra = {};
          if (!route.endsWith('/callback') && reqOrigin && webOrigins.includes(reqOrigin)) {
            corsExtra['Access-Control-Allow-Origin'] = reqOrigin;
            corsExtra.Vary = 'Origin';
            if (request.method === 'OPTIONS') {
              return new Response(null, {
                status: 204,
                headers: {
                  ...corsExtra,
                  'Access-Control-Allow-Methods': 'POST',
                  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
                },
              });
            }
          }
          if (!appleConfigured || !env.PLIP_IDENTITY_KEY || env.PLIP_IDENTITY_KEY.length < 32) {
            return reply(503, 'Sign-in is not configured', 'text/plain; charset=utf-8', corsExtra);
          }
          const accounts = createD1AccountStore(env.DB, env.PLIP_IDENTITY_KEY);
          const appleHandler = createD1AppleSignIn({
            db: env.DB,
            clientId: env.APPLE_CLIENT_ID,
            teamId: env.APPLE_TEAM_ID,
            keyId: env.APPLE_KEY_ID,
            privateKey: env.APPLE_PRIVATE_KEY,
            callbackUrl: `${origin}/api/apple/callback`,
            onSignIn: accounts.signIn,
            fetchImpl,
          });
          const oauthRes = await appleHandler(request, url);
          if (Object.keys(corsExtra).length > 0) {
            const headers = new Headers(oauthRes.headers);
            for (const [k, v] of Object.entries(corsExtra)) headers.set(k, v);
            return new Response(oauthRes.body, { status: oauthRes.status, headers });
          }
          return oauthRes;
        }

        // Admin UI & diagnostic endpoints
        if (route === '/admin' || route === '/admin/release' || route === '/admin/healthz/edge-tts') {
          if (!checkAdminAuth(request, env.PLIP_ADMIN_PASSWORD)) {
            return reply(401, 'Sign in to manage Plip.', 'text/plain; charset=utf-8', {
              'WWW-Authenticate': 'Basic realm="Plip administration", charset="UTF-8"',
            });
          }
          if (request.method === 'GET' && route === '/admin/healthz/edge-tts') {
            const result = await probeEdgeTts(fetchImpl);
            return jsonResponse(result.ok ? 200 : 502, result);
          }
          const accounts = createD1AccountStore(env.DB, env.PLIP_IDENTITY_KEY || '0'.repeat(32));
          if (request.method === 'GET' && route === '/admin') {
            const [latest, counts] = await Promise.all([releaseStore.latest(), accounts.counts()]);
            return renderAdminResponse({ latest, counts, appleConfigured });
          }
          if (request.method === 'POST' && route === '/admin/release') {
            if (request.headers.get('origin') !== origin) {
              return reply(403, 'Origin not allowed');
            }
            const body = await readFormWeb(request, 96 * 1024);
            const [latest, counts] = await Promise.all([releaseStore.latest(), accounts.counts()]);
            if (!body) {
              return renderAdminResponse({
                latest,
                counts,
                appleConfigured,
                status: 400,
                error: '请填写发布清单。',
              });
            }
            const manifest = body.get('manifest');
            const values = {
              version: body.get('version'),
              notes: body.get('notes') ?? '',
              downloads: Object.fromEntries(
                Object.keys(PLATFORM_NAMES)
                  .map((key) => [key, body.get(key)?.trim()])
                  .filter(([, value]) => value),
              ),
              platforms: body.get('platforms')?.trim() || '{}',
            };
            try {
              await releaseStore.publish(
                manifest
                  ? JSON.parse(manifest)
                  : { ...values, platforms: JSON.parse(values.platforms) },
              );
            } catch (error) {
              return renderAdminResponse({
                latest,
                counts,
                appleConfigured,
                status: 400,
                error: error instanceof SyntaxError ? '桌面更新包必须使用有效的 JSON。' : error.message,
                values: manifest ? undefined : values,
              });
            }
            return new Response(null, {
              status: 303,
              headers: { Location: '/admin', 'Cache-Control': 'no-store' },
            });
          }
        }

        // Static assets fallback
        if (env.ASSETS && read) {
          return env.ASSETS.fetch(request);
        }

        return reply(404, 'Not found');
      })();

      return withNoIndex(response, route);
    },
  };
}
