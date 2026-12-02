import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAppleSignIn } from './apple-sign-in.mjs';
import { createDropboxSignIn } from './dropbox-sign-in.mjs';
import { createGoogleSignIn } from './google-sign-in.mjs';
import { createClaudeLinkedBilling } from './plip-claude-linked-billing.mjs';
import { form, json, reply } from './plip-oauth.mjs';
import { createReleaseStore, updateFor } from './plip-releases.mjs';
import { serveWebReader } from './plip-web-reader.mjs';
import { zlibApi } from './zlib-api.mjs';
import { modelRelay } from './model-relay.mjs';

const css = readFileSync(new URL('./plip-admin.css', import.meta.url), 'utf8');
const siteCss = readFileSync(new URL('./plip-site.css', import.meta.url), 'utf8');
const library = readFileSync(new URL('./plip-library.webp', import.meta.url));
const mobileLibrary = readFileSync(new URL('./plip-library-mobile.webp', import.meta.url));
const readingPreview = readFileSync(new URL('./plip-reading.webp', import.meta.url));
const notesPreview = readFileSync(new URL('./plip-notes.webp', import.meta.url));
const installedLogo = new URL('./plip-logo.png', import.meta.url);
const logo = readFileSync(existsSync(installedLogo) ? installedLogo : new URL('../public/plip-logo-192.png', import.meta.url));
const hash = value => createHash('sha256').update(value).digest();
const htmlEscape = value => String(value).replace(/[&<>"']/g, character => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
));
const platformNames = { macos: 'macOS', windows: 'Windows', linux: 'Linux', android: 'Android', ios: 'iOS', web: 'Web' };
const html = (title, body) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="icon" href="/plip-logo.png"><link rel="stylesheet" href="/style.css"><main>${body}</main></html>`;
const htmlReply = (res, status, title, body) => reply(res, status, html(title, body), 'text/html; charset=utf-8');

function landingPage(latest, hasReader) {
  const repository = 'https://github.com/pskishere/plip';
  const downloads = Object.entries(latest?.downloads ?? {}).map(([platform, href], index) => {
    const pathname = new URL(href).pathname;
    const dmg = platform === 'macos' && /\.dmg$/i.test(pathname);
    const appleSilicon = dmg && /arm64|aarch64/i.test(pathname);
    const label = platformNames[platform];
    const detail = dmg ? `DMG${appleSilicon ? ' · Apple 芯片' : ''}` : '';
    return `<li>
      <a class="action ${index === 0 ? 'action-primary' : 'action-secondary'}" href="${htmlEscape(href)}">
        <svg class="action-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg>
        下载 ${label} 版${detail ? ` <small class="package-detail">${detail}</small>` : ''}
      </a>
    </li>`;
  }).join('');
  const readerAction = hasReader ? `<a class="action ${downloads ? 'action-secondary' : 'action-primary'}" href="/app/">打开网页版 <span aria-hidden="true">→</span></a>` : '';
  const releaseDetails = [latest && `版本 ${htmlEscape(latest.version)}`, !downloads && '安装包即将发布'].filter(Boolean).join(' · ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="Plip 电子书、PDF 和漫画阅读器。">
  <meta name="theme-color" content="#fdfdfc">
  <title>Plip · 阅读器</title>
  <link rel="icon" href="/plip-logo.png">
  <link rel="stylesheet" href="/plip-site.css">
</head>
<body>
  <header>
    <div class="shell masthead">
      <a class="wordmark" href="/" aria-label="Plip 首页"><img src="/plip-logo.png" width="36" height="36" alt="">Plip</a>
      <nav aria-label="主导航">${hasReader ? '<a class="web-reader-link" href="/app/">网页版</a>' : ''}<a href="${repository}">GitHub <span aria-hidden="true">↗</span></a></nav>
    </div>
  </header>
  <main class="shell">
    <section class="overview" aria-labelledby="overview-title">
      <div class="overview-copy">
        <h1 id="overview-title">Plip</h1>
        <p>电子书、PDF 和漫画阅读器</p>
        <div class="downloads" id="downloads" role="group" aria-label="获取 Plip">
          ${downloads || readerAction ? `<div class="actions">
            ${downloads ? `<ul class="download-list" role="list" aria-label="安装包">${downloads}</ul>` : ''}
            ${readerAction}
          </div>` : ''}
          ${releaseDetails ? `<p class="release-meta">${releaseDetails}</p>` : ''}
        </div>
      </div>
      <div class="showcase">
        <picture class="library">
          <source media="(max-width: 38rem)" srcset="/plip-library-mobile.webp" width="780" height="1240">
          <img src="/plip-library.webp" width="1560" height="825" fetchpriority="high" alt="Plip 书架界面">
        </picture>
        <img class="mobile-preview" src="/plip-library-mobile.webp" width="780" height="1240" alt="Plip 手机书架界面">
      </div>
    </section>
    <section class="app-previews" aria-label="阅读与笔记界面">
      <figure>
        <figcaption>
          <h2>阅读</h2>
          <p>按章节翻阅，调整字号和阅读主题。</p>
        </figcaption>
        <img src="/plip-reading.webp" width="1176" height="660" loading="lazy" decoding="async" alt="Plip 正在阅读《傲慢与偏见》第一章">
      </figure>
      <figure>
        <figcaption>
          <h2>笔记</h2>
          <p>保存划线和想法，随时回到原文。</p>
        </figcaption>
        <img src="/plip-notes.webp" width="1176" height="660" loading="lazy" decoding="async" alt="Plip 笔记中保存的《傲慢与偏见》摘录与想法">
      </figure>
    </section>
  </main>
</body>
</html>`;
}

function accountStore(directory, secret) {
  const db = new DatabaseSync(join(directory, 'accounts.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
  )`);
  const upsert = db.prepare(`INSERT INTO identities VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`);
  const counts = db.prepare('SELECT provider, COUNT(*) AS total FROM identities GROUP BY provider');
  return {
    signIn: (provider, subject) => {
      const id = createHmac('sha256', secret).update(provider + '\0' + subject).digest('base64url');
      const now = new Date().toISOString();
      upsert.run(id, provider, now, now);
      return id;
    },
    counts: () => Object.fromEntries(counts.all().map(({ provider, total }) => [provider, total])),
    close: () => db.close(),
  };
}

export function createPlipControl({ origin, directory, adminPassword, identityKey, apple, google, dropbox, claude, webOrigins = [], readerDirectory }) {
  if (new URL(origin).origin !== origin || !origin.startsWith('https://')
    || !adminPassword || adminPassword.length < 24 || !identityKey || identityKey.length < 32) {
    throw new Error('Configure the public HTTPS origin, admin password, and identity key');
  }
  const expectedAuth = hash('plip-admin:' + adminPassword);
  const releases = createReleaseStore(directory);
  const identities = accountStore(directory, identityKey);
  const claudeLinked = createClaudeLinkedBilling({ ...claude, origin, directory });
  const oauth = {
    apple: apple && createAppleSignIn({
      ...apple, callbackUrl: origin + '/api/apple/callback', onSignIn: identities.signIn,
    }),
    google: google && createGoogleSignIn({
      ...google, callbackUrl: origin + '/api/google/callback', onSignIn: identities.signIn,
    }),
    dropbox: dropbox && createDropboxSignIn({
      ...dropbox, callbackUrl: origin + '/api/dropbox/callback', onSignIn: identities.signIn,
    }),
  };

  function admin(res, status = 200, error = '', values) {
    const latest = releases.latest();
    const counts = identities.counts();
    const current = values ?? latest ?? { version: '1.0.2', notes: '', downloads: {}, platforms: {} };
    const downloadFields = Object.entries(platformNames).map(([key, label]) =>
      `<div class="field"><label for="${key}">${label}</label>
      <input id="${key}" name="${key}" type="url" value="${htmlEscape(current.downloads?.[key] ?? '')}"></div>`).join('');
    const desktop = typeof current.platforms === 'string' ? current.platforms
      : JSON.stringify(current.platforms ?? {}, null, 2);
    return htmlReply(res, status, 'Plip 管理后台', `<header><h1>Plip 管理后台</h1>
    <p class="quiet"><a href="/">下载页</a> · <a href="/api/releases/latest">版本 API</a></p></header>
    <div class="grid"><section><h2>账号登录</h2><dl>
    <dt>Apple</dt><dd>${oauth.apple ? '已配置' : '待配置'} · ${counts.apple ?? 0} 个账号</dd>
    <dt>Google</dt><dd>${oauth.google ? '已配置' : '待配置'} · ${counts.google ?? 0} 个账号</dd>
    <dt>Dropbox</dt><dd>${oauth.dropbox ? '已配置' : '待配置'} · ${counts.dropbox ?? 0} 个账号</dd>
    </dl></section><section><h2>当前发布</h2><dl>
    <dt>版本</dt><dd>${htmlEscape(latest?.version ?? '尚未发布')}</dd>
    <dt>桌面更新包</dt><dd>${Object.keys(latest?.platforms ?? {}).length} 个</dd>
    </dl></section></div>
    <section><h2 id="publish">编辑发布</h2>
    ${error ? `<p class="error" role="alert">${htmlEscape(error)}</p>` : ''}
    <form action="/admin/release" method="post" aria-labelledby="publish">
      <div class="field version"><label for="version">版本号</label>
      <input id="version" name="version" required pattern="[0-9]+[.][0-9]+[.][0-9]+" value="${htmlEscape(current.version ?? '')}"></div>
      <div class="field"><label for="notes">更新说明</label><textarea id="notes" name="notes" rows="3" maxlength="4000">${htmlEscape(current.notes ?? '')}</textarea></div>
      <fieldset><legend>各平台的 HTTPS 下载地址</legend><div class="grid">${downloadFields}</div></fieldset>
      <details${desktop !== '{}' || error ? ' open' : ''}><summary>桌面自动更新包</summary>
        <div class="field"><label for="platforms">已签名包（JSON）</label>
        <p class="quiet" id="platforms-help">填写目标平台、包的 HTTPS 地址、.sig 文件内容和构建号（build）。</p>
        <textarea id="platforms" name="platforms" rows="5" spellcheck="false" aria-describedby="platforms-help">${htmlEscape(desktop)}</textarea></div>
      </details>
      <button type="submit">发布当前版本</button>
    </form></section>`);
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (readerDirectory && route.startsWith('/app/api/model/')) {
      return modelRelay(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
        redirectUri: `${origin}/app/auth/callback`,
      });
    }
    if (readerDirectory && route.startsWith('/app/api/zlib/')) {
      return zlibApi(req, res, () => reply(res, 404, 'Not found'), { basePath: '/app' });
    }
    if (readerDirectory && read && (route === '/app' || route.startsWith('/app/'))) {
      return serveWebReader(req, res, readerDirectory, route);
    }
    if (req.method === 'GET' && route === '/healthz') return json(res, 200, { status: 'ok' });
    if (read && route === '/style.css') return reply(res, 200, css, 'text/css; charset=utf-8');
    if (read && route === '/plip-site.css') return reply(res, 200, siteCss, 'text/css; charset=utf-8');
    if (read && route === '/plip-library.webp') return reply(res, 200, library, 'image/webp');
    if (read && route === '/plip-library-mobile.webp') return reply(res, 200, mobileLibrary, 'image/webp');
    if (read && route === '/plip-reading.webp') return reply(res, 200, readingPreview, 'image/webp');
    if (read && route === '/plip-notes.webp') return reply(res, 200, notesPreview, 'image/webp');
    if (read && route === '/plip-logo.png') return reply(res, 200, logo, 'image/png');
    if (read && route === '/') {
      return reply(res, 200, landingPage(releases.latest(), Boolean(readerDirectory && existsSync(join(readerDirectory, 'index.html')))), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && route === '/api/releases/latest') {
      const latest = releases.latest();
      return latest ? json(res, 200, latest) : reply(res, 404, 'No release published');
    }
    const match = /^\/api\/updates\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(route);
    if (req.method === 'GET' && match) {
      const update = updateFor(releases.latest(), match[1] + '-' + match[2], match[3], req.headers['x-plip-update-build']);
      return update ? json(res, 200, update) : reply(res, 204, '');
    }
    if (req.method === 'GET' && route === '/api/auth/providers') {
      return json(res, 200, { apple: Boolean(oauth.apple), google: Boolean(oauth.google), dropbox: Boolean(oauth.dropbox) });
    }
    if (route.startsWith('/api/claude-linked/')) return claudeLinked.handle(req, res);
    const provider = /^\/api\/(apple|google|dropbox)\/(start|status|callback)$/.exec(route)?.[1];
    if (provider && !route.endsWith('/callback') && req.headers.origin && webOrigins.includes(req.headers.origin)) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        return reply(res, 204, '');
      }
    }
    if (provider) return oauth[provider]?.(req, res) ?? reply(res, 503, 'Sign-in is not configured');

    if (route === '/admin' || route === '/admin/release') {
      const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!encoded || !timingSafeEqual(expectedAuth, hash(Buffer.from(encoded, 'base64')))) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Plip administration", charset="UTF-8"');
        return reply(res, 401, 'Sign in to manage Plip.');
      }
      if (req.method === 'GET' && route === '/admin') return admin(res);
      if (req.method === 'POST' && route === '/admin/release') {
        if (req.headers.origin !== origin) return reply(res, 403, 'Origin not allowed');
        const body = await form(req, 96 * 1024);
        const manifest = body?.get('manifest');
        if (!body) return admin(res, 400, '请填写发布清单。');
        const values = {
          version: body.get('version'), notes: body.get('notes') ?? '',
          downloads: Object.fromEntries(Object.keys(platformNames)
            .map(key => [key, body.get(key)?.trim()]).filter(([, value]) => value)),
          platforms: body.get('platforms')?.trim() || '{}',
        };
        try {
          releases.publish(manifest ? JSON.parse(manifest) : { ...values, platforms: JSON.parse(values.platforms) });
        } catch (error) {
          return admin(res, 400, error instanceof SyntaxError ? '桌面更新包必须使用有效的 JSON。' : error.message, manifest ? undefined : values);
        }
        res.writeHead(303, { Location: '/admin', 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    return reply(res, 404, 'Not found');
  };
  handler.close = () => {
    claudeLinked.close();
    identities.close();
  };
  return handler;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const apple = env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY_FILE
    ? { clientId: env.APPLE_CLIENT_ID, teamId: env.APPLE_TEAM_ID, keyId: env.APPLE_KEY_ID,
      privateKey: readFileSync(env.APPLE_PRIVATE_KEY_FILE) } : undefined;
  const google = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
    ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } : undefined;
  const dropbox = env.DROPBOX_CLIENT_ID
    ? { clientId: env.DROPBOX_CLIENT_ID, clientSecret: env.DROPBOX_CLIENT_SECRET || undefined } : undefined;
  const claudeProfiles = env.PLIP_CLAUDE_PROFILES_FILE;
  const claude = claudeProfiles && isAbsolute(claudeProfiles) ? {
    storageKey: env.PLIP_CLAUDE_STORAGE_KEY,
    clientId: env.PLIP_CLAUDE_CLIENT_ID,
    clientAssertionFile: env.PLIP_CLAUDE_ASSERTION_FILE,
    clientAudience: env.PLIP_CLAUDE_ASSERTION_AUDIENCE,
    resolveProfile: id => {
      const profiles = JSON.parse(readFileSync(claudeProfiles, 'utf8'));
      return profiles && Object.hasOwn(profiles, id) ? profiles[id] : undefined;
    },
  } : undefined;
  const handler = createPlipControl({
    origin: env.PLIP_ORIGIN, directory: env.STATE_DIRECTORY, adminPassword: env.PLIP_ADMIN_PASSWORD,
    identityKey: env.PLIP_IDENTITY_KEY, apple, google, dropbox, claude,
    webOrigins: (env.PLIP_WEB_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
    readerDirectory: env.PLIP_READER_DIR || '/var/www/plip-reader/current',
  });
  const server = createServer({ requestTimeout: 300000, headersTimeout: 61000, keepAliveTimeout: 72000 }, (req, res) =>
    handler(req, res).catch(() => reply(res, 500, 'Plip is temporarily unavailable.')));
  server.on('close', handler.close);
  server.keepAliveTimeout = 72000;
  server.requestTimeout = 300000;
  server.listen(Number(env.PORT ?? 8797), '127.0.0.1');
}
