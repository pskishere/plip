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
import { modelRelay } from './model-relay.mjs';
import { edgeTtsApi } from './edge-tts.mjs';
import { translationModelsApi } from './translation-models.mjs';
import { webPageApi } from './webpage-api.mjs';
import { pluginProxyApi } from './plugin-proxy.mjs';
import { createDeviceEventBus } from './device-events.mjs';
import {
  resolveSiteLocale, SITE_LANGUAGE_COOKIE, SITE_LOCALES, siteCopy,
} from './plip-site-i18n.mjs';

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

function landingPage(latest, hasReader, locale = 'zh-CN', origin = '') {
  const repository = 'https://github.com/pskishere/plip';
  const copy = siteCopy(locale);
  const currentLang = SITE_LOCALES.find(item => item.code === locale) ?? SITE_LOCALES[0];
  const alternateLinks = origin
    ? `${SITE_LOCALES.map(item =>
      `  <link rel="alternate" hreflang="${item.hreflang}" href="${htmlEscape(`${origin}/?lang=${item.code}`)}">`
    ).join('\n')}\n  <link rel="alternate" hreflang="x-default" href="${htmlEscape(`${origin}/`)}">`
    : '';
  const langOptions = SITE_LOCALES.map(item =>
    `<li><a href="/?lang=${item.code}" lang="${item.code}"${item.code === locale ? ' aria-current="true"' : ''}>${htmlEscape(item.label)}</a></li>`
  ).join('');
  const downloads = Object.entries(latest?.downloads ?? {}).map(([platform, href]) => {
    const pathname = new URL(href).pathname;
    const dmg = platform === 'macos' && /\.dmg$/i.test(pathname);
    const appleSilicon = dmg && /arm64|aarch64/i.test(pathname);
    const label = platformNames[platform];
    return `<li class="download-card">
      <a class="package-link" href="${htmlEscape(href)}" aria-label="${htmlEscape(copy.downloadAria(dmg ? copy.dmgTarget : label))}">
        <span class="download-icon" aria-hidden="true"></span>
        <span class="package-label">${htmlEscape(dmg ? copy.downloadDmg : copy.download)}</span>
        <span class="platform-detail">${htmlEscape(label)}${appleSilicon ? htmlEscape(copy.appleSilicon) : ''}</span>
      </a>
    </li>`;
  }).join('');
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  <meta name="description" content="${htmlEscape(copy.description)}">
  <meta name="theme-color" content="#fdfdfc">
  <title>${htmlEscape(copy.title)}</title>
${alternateLinks ? `${alternateLinks}\n` : ''}  <link rel="icon" href="/plip-logo.png">
  <link rel="stylesheet" href="/plip-site.css">
</head>
<body>
  <header>
    <div class="shell masthead">
      <a class="wordmark" href="/" aria-label="${htmlEscape(copy.homeAria)}"><img src="/plip-logo.png" width="36" height="36" alt=""></a>
      <nav aria-label="${htmlEscape(copy.navAria)}">${hasReader ? `<a class="web-reader-link" href="/app/">${htmlEscape(copy.webReader)}</a>` : ''}<a class="nav-github" href="${repository}" target="_blank" rel="noopener noreferrer"><svg class="github-icon" viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>GitHub</a><details class="lang-menu"><summary aria-label="${htmlEscape(copy.languageAria)}">${htmlEscape(currentLang.label)}<span class="lang-caret" aria-hidden="true"><svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5 6 7.5l3-3"/></svg></span></summary><ul class="lang-list">${langOptions}</ul></details></nav>
    </div>
  </header>
  <main class="shell">
    <section class="overview" aria-labelledby="overview-title">
      <div class="overview-copy">
        <h1 id="overview-title">Plip</h1>
        <p>${htmlEscape(copy.tagline)}</p>
        <div class="downloads" id="downloads" role="group" aria-label="${htmlEscape(copy.downloadsAria)}">
          <div class="download-actions">
            ${downloads ? `<ul class="download-list">${downloads}</ul>` : `<p class="download-empty"><span class="pulse-dot" aria-hidden="true"></span>${htmlEscape(copy.releaseEmpty)}</p>`}
            ${latest ? `<span class="version">${htmlEscape(latest.version)}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="showcase">
        <picture class="library">
          <source media="(max-width: 36rem)" srcset="/plip-library-mobile.webp" width="780" height="1240">
          <img src="/plip-library.webp" width="1560" height="825" fetchpriority="high" alt="${htmlEscape(copy.libraryAlt)}">
        </picture>
        <img class="mobile-preview" src="/plip-library-mobile.webp" width="780" height="1240" alt="${htmlEscape(copy.mobileAlt)}">
      </div>
    </section>
    <section class="app-previews" aria-label="${htmlEscape(copy.previewsAria)}">
      <figure>
        <figcaption>
          <h2>${htmlEscape(copy.readHeading)}</h2>
          <p>${htmlEscape(copy.readBody)}</p>
        </figcaption>
        <img src="/plip-reading.webp" width="1176" height="660" loading="lazy" decoding="async" alt="${htmlEscape(copy.readAlt)}">
      </figure>
      <figure>
        <figcaption>
          <h2>${htmlEscape(copy.notesHeading)}</h2>
          <p>${htmlEscape(copy.notesBody)}</p>
        </figcaption>
        <img src="/plip-notes.webp" width="1176" height="660" loading="lazy" decoding="async" alt="${htmlEscape(copy.notesAlt)}">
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

export function createPlipControl({
  origin, directory, adminPassword, identityKey, apple, google, dropbox, claude,
  webOrigins = [], readerDirectory, pluginsDirectory, googleAndDropboxSignInEnabled = false,
}) {
  if (new URL(origin).origin !== origin || !origin.startsWith('https://')
    || !adminPassword || adminPassword.length < 24 || !identityKey || identityKey.length < 32) {
    throw new Error('Configure the public HTTPS origin, admin password, and identity key');
  }
  const expectedAuth = hash('plip-admin:' + adminPassword);
  const releases = createReleaseStore(directory);
  const identities = accountStore(directory, identityKey);
  const claudeLinked = createClaudeLinkedBilling({ ...claude, origin, directory });
  const deviceEvents = createDeviceEventBus();
  const oauth = {
    apple: apple && createAppleSignIn({
      ...apple, callbackUrl: origin + '/api/apple/callback', onSignIn: identities.signIn,
    }),
    google: googleAndDropboxSignInEnabled && google && createGoogleSignIn({
      ...google, callbackUrl: origin + '/api/google/callback', onSignIn: identities.signIn,
    }),
    dropbox: googleAndDropboxSignInEnabled && dropbox && createDropboxSignIn({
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
    const unavailableStatus = googleAndDropboxSignInEnabled ? '待配置' : '已关闭';
    return htmlReply(res, status, 'Plip 管理后台', `<header><h1>Plip 管理后台</h1>
    <p class="quiet"><a href="/">下载页</a> · <a href="/api/releases/latest">版本 API</a></p></header>
    <div class="grid"><section><h2>账号登录</h2><dl>
    <dt>Apple</dt><dd>${oauth.apple ? '已配置' : '待配置'} · ${counts.apple ?? 0} 个账号</dd>
    <dt>Google</dt><dd>${oauth.google ? '已配置' : unavailableStatus} · ${counts.google ?? 0} 个账号</dd>
    <dt>Dropbox</dt><dd>${oauth.dropbox ? '已配置' : unavailableStatus} · ${counts.dropbox ?? 0} 个账号</dd>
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
    if (readerDirectory && route.startsWith('/app/api/tts/')) {
      return edgeTtsApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
      });
    }
    if (readerDirectory && route.startsWith('/app/api/translation-models/')) {
      return translationModelsApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
      });
    }
    if (readerDirectory && route === '/app/api/web-page') {
      return webPageApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
      });
    }
    if (readerDirectory && route.startsWith('/app/api/plugin/')) {
      return pluginProxyApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
        pluginsDir: pluginsDirectory,
      });
    }
    if (readerDirectory && read && (route === '/app' || route.startsWith('/app/'))) {
      return serveWebReader(req, res, readerDirectory, route);
    }
    if (req.method === 'GET' && route === '/healthz') return json(res, 200, { status: 'ok' });
    if (route === '/api/device-events/stream' || route === '/api/device-events/emit') {
      return deviceEvents.handle(req, res, url);
    }
    if (read && route === '/yt-embed') {
      const videoId = url.searchParams.get('v') ?? '';
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        return reply(res, 400, 'Invalid video id');
      }
      const bridgeId = (url.searchParams.get('bid') ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      const startRaw = Number(url.searchParams.get('start') ?? '0');
      const startAt = Number.isFinite(startRaw) && startRaw > 0 ? Math.min(Math.floor(startRaw), 86_400) : 0;
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<meta name="referrer" content="strict-origin-when-cross-origin">
<style>html,body,#player{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}iframe{width:100%;height:100%;border:0;display:block}</style>
</head><body><div id="player"></div><script>
(function(){
  var videoId=${JSON.stringify(videoId)};
  var bid=${JSON.stringify(bridgeId)};
  var startAt=${startAt};
  var player=null,tickTimer=0,queue=[];
  function post(payload){
    try{window.parent.postMessage(Object.assign({type:'plip-yt-evt',id:bid},payload),'*');}catch(_){}
  }
  function sendTick(){
    if(!player)return;
    try{
      post({event:'tick',state:player.getPlayerState?player.getPlayerState():-1,time:player.getCurrentTime?player.getCurrentTime():0,duration:player.getDuration?player.getDuration():0});
    }catch(_){}
  }
  window.addEventListener('message',function(e){
    var d=e&&e.data;
    if(!d||d.type!=='plip-yt-cmd'||(bid&&d.id!==bid))return;
    if(!player){queue.push(d);return;}
    try{
      if(d.cmd==='play')player.playVideo&&player.playVideo();
      else if(d.cmd==='pause')player.pauseVideo&&player.pauseVideo();
      else if(d.cmd==='seek'&&typeof d.value==='number')player.seekTo&&player.seekTo(d.value,true);
      else if(d.cmd==='rate'&&typeof d.value==='number')player.setPlaybackRate&&player.setPlaybackRate(d.value);
      else if(d.cmd==='mute')player.mute&&player.mute();
      else if(d.cmd==='unmute')player.unMute&&player.unMute();
    }catch(_){}
  });
  window.onYouTubeIframeAPIReady=function(){
    try{
      player=new YT.Player('player',{
        width:'100%',
        height:'100%',
        videoId:videoId,
        host:'https://www.youtube.com',
        playerVars:{
          controls:0,disablekb:1,fs:0,playsinline:1,iv_load_policy:3,modestbranding:1,rel:0,hl:'en',
          cc_load_policy:0,cc_lang_pref:'en',origin:window.location.origin,start:startAt
        },
        events:{
          onReady:function(){
            try{player.setOptions&&player.setOptions('captions','track',{});}catch(_){}
            var waiting=queue;queue=[];
            for(var i=0;i<waiting.length;i++){
              var cmd=waiting[i];
              try{
                if(cmd.cmd==='play')player.playVideo&&player.playVideo();
                else if(cmd.cmd==='pause')player.pauseVideo&&player.pauseVideo();
                else if(cmd.cmd==='seek'&&typeof cmd.value==='number')player.seekTo&&player.seekTo(cmd.value,true);
                else if(cmd.cmd==='rate'&&typeof cmd.value==='number')player.setPlaybackRate&&player.setPlaybackRate(cmd.value);
                else if(cmd.cmd==='mute')player.mute&&player.mute();
                else if(cmd.cmd==='unmute')player.unMute&&player.unMute();
              }catch(_){}
            }
            post({event:'ready',state:player.getPlayerState?player.getPlayerState():-1,time:player.getCurrentTime?player.getCurrentTime():0,duration:player.getDuration?player.getDuration():0});
            tickTimer=window.setInterval(sendTick,250);
          },
          onStateChange:function(ev){
            post({event:'state',state:ev&&typeof ev.data==='number'?ev.data:(player.getPlayerState?player.getPlayerState():-1),time:player.getCurrentTime?player.getCurrentTime():0,duration:player.getDuration?player.getDuration():0});
          },
          onError:function(ev){
            post({event:'error',code:ev&&typeof ev.data==='number'?ev.data:0});
          }
        }
      });
    }catch(_){post({event:'error',code:0});}
  };
  var s=document.createElement('script');
  s.src='https://www.youtube.com/iframe_api';
  s.async=true;
  s.onerror=function(){post({event:'error',code:0});};
  document.head.appendChild(s);
  window.addEventListener('beforeunload',function(){if(tickTimer)window.clearInterval(tickTimer);});
})();
</script></body></html>`;
      const body = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=300',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src https://www.youtube.com; img-src https:",
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (read && route === '/style.css') return reply(res, 200, css, 'text/css; charset=utf-8');
    if (read && route === '/plip-site.css') return reply(res, 200, siteCss, 'text/css; charset=utf-8');
    if (read && route === '/plip-library.webp') return reply(res, 200, library, 'image/webp');
    if (read && route === '/plip-library-mobile.webp') return reply(res, 200, mobileLibrary, 'image/webp');
    if (read && route === '/plip-reading.webp') return reply(res, 200, readingPreview, 'image/webp');
    if (read && route === '/plip-notes.webp') return reply(res, 200, notesPreview, 'image/webp');
    if (read && route === '/plip-logo.png') return reply(res, 200, logo, 'image/png');
    if (read && (route === '/privacy' || route === '/privacy/')) {
      return reply(
        res,
        200,
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Plip 隐私政策 / Privacy Policy</title>
<link rel="icon" href="/plip-logo.png">
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; color: #1a1a1a; background: #fff; margin: 0; padding: 40px 20px 80px; line-height: 1.75; }
  main { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 28px; margin: 0 0 8px; }
  h2 { font-size: 18px; margin: 28px 0 8px; }
  p, li { font-size: 15px; color: #333; }
  .meta { color: #777; font-size: 13px; margin-bottom: 24px; }
  a { color: #111; }
</style>
<main>
  <h1>Plip 隐私政策</h1>
  <p class="meta">更新日期：2026-12-06 · <a href="/">返回 Plip 首页</a></p>
  <p>Plip 是一款以本地优先为核心理念的电子书与文档阅读器。我们高度重视您的隐私，以下说明 Plip 如何处理数据：</p>
  <h2>1. 本地存储的数据</h2>
  <p>您导入的电子书文件、阅读进度、书签、划线笔记、阅读偏好设置以及下载的离线语音/离线翻译模型均仅保存在您的设备本地，Plip 不会主动上传或收集您的书库内容。</p>
  <h2>2. 可选的在线功能</h2>
  <ul>
    <li><strong>账号登录（如通过 Apple 登录）</strong>：仅用于识别您的账号身份以便进行您主动开启的同步或授权功能，仅保存最小必要标识信息。</li>
    <li><strong>AI 问书与翻译</strong>：仅在您主动发起提问或翻译时，将您选中的文本片段及问题发送至您自行配置或选择的模型服务提供商。</li>
    <li><strong>在线语音朗读</strong>：仅在您主动开启在线朗读时，将当前朗读句段发送至语音合成接口以生成音频，不用于任何广告或画像用途。</li>
  </ul>
  <h2>3. 第三方追踪与广告</h2>
  <p>Plip 不包含任何第三方广告 SDK，不进行跨应用追踪，也不会向任何第三方出售或共享您的个人数据。</p>
  <h2>4. 数据删除与联系我们</h2>
  <p>您可以随时在应用内删除本地书籍、笔记、缓存模型或退出账号。如对本隐私政策有任何疑问或数据删除请求，请联系：<a href="mailto:pskishere@gmail.com">pskishere@gmail.com</a>。</p>
  <hr style="border:none;border-top:1px solid #eee;margin:36px 0">
  <h1>Plip Privacy Policy</h1>
  <p>Plip is a local-first e-book and document reader. Books, reading progress, bookmarks, notes, and offline models are stored locally on your device. Optional features (Sign in with Apple, user-configured AI assistance, and online text-to-speech) only transmit the minimum data necessary when explicitly triggered by you. Plip does not include third-party advertising SDKs, does not track you across apps, and never sells your data. Contact: <a href="mailto:pskishere@gmail.com">pskishere@gmail.com</a>.</p>
</main></html>`,
        'text/html; charset=utf-8',
      );
    }
    if (read && route === '/') {
      const { locale, persistCookie } = resolveSiteLocale(req, url);
      res.setHeader('Vary', 'Accept-Language, Cookie');
      if (persistCookie) {
        const secure = origin.startsWith('https://') ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${SITE_LANGUAGE_COOKIE}=${locale}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`);
      }
      return reply(
        res,
        200,
        landingPage(releases.latest(), Boolean(readerDirectory && existsSync(join(readerDirectory, 'index.html'))), locale, origin),
        'text/html; charset=utf-8',
      );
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
    if (provider) {
      const signIn = oauth[provider];
      return signIn ? signIn(req, res) : reply(res, 503, 'Sign-in is not configured');
    }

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
    deviceEvents.close();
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
    pluginsDirectory: env.PLIP_PLUGINS_DIR || (existsSync('/var/www/plip-plugins') ? '/var/www/plip-plugins' : undefined),
  });
  const server = createServer({ requestTimeout: 300000, headersTimeout: 61000, keepAliveTimeout: 72000 }, (req, res) =>
    handler(req, res).catch(() => reply(res, 500, 'Plip is temporarily unavailable.')));
  server.on('close', handler.close);
  server.keepAliveTimeout = 72000;
  server.requestTimeout = 300000;
  server.listen(Number(env.PORT ?? 8797), '127.0.0.1');
}
