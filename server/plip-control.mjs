import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAppleSignIn } from './apple-sign-in.mjs';
import { createClaudeLinkedBilling } from './plip-claude-linked-billing.mjs';
import { form, json, reply } from './plip-oauth.mjs';
import { createReleaseStore, updateFor } from './plip-releases.mjs';
import { serveWebReader } from './plip-web-reader.mjs';
import { modelRelay } from './model-relay.mjs';
import { edgeTtsApi } from './edge-tts.mjs';
import { translationModelsApi } from './translation-models.mjs';
import { createModelMirrorsStore } from './model-mirrors.mjs';
import { webPageApi } from './webpage-api.mjs';
import { webSearchApi } from './web-search-api.mjs';
import { pluginProxyApi } from './plugin-proxy.mjs';
import { webdavProxyApi } from './webdav-proxy.mjs';
import { createDeviceEventBus } from './device-events.mjs';
import {
  resolveSiteLocale, SITE_LANGUAGE_COOKIE, SITE_LOCALES, siteCopy,
} from './plip-site-i18n.mjs';
import {
  buildLandingJsonLd, buildLlmsFullTxt, buildLlmsTxt, buildPrivacyJsonLd,
  buildRobotsTxt, buildSitemapXml, OFFICIAL_X_HANDLE, REPOSITORY_URL, serializeJsonLd, TESTFLIGHT_URL,
} from './plip-seo.mjs';

const css = readFileSync(new URL('./plip-admin.css', import.meta.url), 'utf8');
const siteCss = readFileSync(new URL('./plip-site.css', import.meta.url), 'utf8');
const library = readFileSync(new URL('./plip-library.webp', import.meta.url));
const mobileLibrary = readFileSync(new URL('./plip-library-mobile.webp', import.meta.url));
const readingPreview = readFileSync(new URL('./plip-reading.webp', import.meta.url));
const translationPreview = readFileSync(new URL('./plip-translation.webp', import.meta.url));
const notesPreview = readFileSync(new URL('./plip-notes.webp', import.meta.url));
const aiPreview = readFileSync(new URL('./plip-ai.webp', import.meta.url));
const pluginsPreview = readFileSync(new URL('./plip-plugins.webp', import.meta.url));
const syncPreview = readFileSync(new URL('./plip-sync.webp', import.meta.url));
const libraryEn = readFileSync(new URL('./plip-library-en.webp', import.meta.url));
const mobileLibraryEn = readFileSync(new URL('./plip-library-mobile-en.webp', import.meta.url));
const readingPreviewEn = readFileSync(new URL('./plip-reading-en.webp', import.meta.url));
const translationPreviewEn = readFileSync(new URL('./plip-translation-en.webp', import.meta.url));
const notesPreviewEn = readFileSync(new URL('./plip-notes-en.webp', import.meta.url));
const aiPreviewEn = readFileSync(new URL('./plip-ai-en.webp', import.meta.url));
const pluginsPreviewEn = readFileSync(new URL('./plip-plugins-en.webp', import.meta.url));
const syncPreviewEn = readFileSync(new URL('./plip-sync-en.webp', import.meta.url));
const installedLogo = new URL('./plip-logo.png', import.meta.url);
const logo = readFileSync(existsSync(installedLogo) ? installedLogo : new URL('../public/plip-logo-192.png', import.meta.url));
const hash = value => createHash('sha256').update(value).digest();
const assetVersion = value => createHash('sha256').update(value).digest('hex').slice(0, 8);
const staticWebpAssets = {
  '/plip-library.webp': library,
  '/plip-library-mobile.webp': mobileLibrary,
  '/plip-reading.webp': readingPreview,
  '/plip-translation.webp': translationPreview,
  '/plip-notes.webp': notesPreview,
  '/plip-ai.webp': aiPreview,
  '/plip-plugins.webp': pluginsPreview,
  '/plip-sync.webp': syncPreview,
  '/plip-library-en.webp': libraryEn,
  '/plip-library-mobile-en.webp': mobileLibraryEn,
  '/plip-reading-en.webp': readingPreviewEn,
  '/plip-translation-en.webp': translationPreviewEn,
  '/plip-notes-en.webp': notesPreviewEn,
  '/plip-ai-en.webp': aiPreviewEn,
  '/plip-plugins-en.webp': pluginsPreviewEn,
  '/plip-sync-en.webp': syncPreviewEn,
};
const siteAssetUrls = {
  css: `/plip-site.css?v=${assetVersion(siteCss)}`,
  ...Object.fromEntries(
    Object.entries(staticWebpAssets).map(([path, buf]) => [path, `${path}?v=${assetVersion(buf)}`]),
  ),
};
const htmlEscape = value => String(value).replace(/[&<>"']/g, character => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
));
const platformNames = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  android: 'Android',
  android_eink: 'Android 墨水屏',
  ios: 'iOS',
  web: 'Web',
};
const html = (title, body) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="icon" href="/plip-logo.png"><link rel="stylesheet" href="/style.css"><main>${body}</main></html>`;
const htmlReply = (res, status, title, body) => reply(res, status, html(title, body), 'text/html; charset=utf-8');

const previewIcons = [
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6.042A8.967 8.967 0 0 0 6 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 0 1 6 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 0 1 6-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0 0 18 18a8.967 8.967 0 0 0-6 2.292m0-14.25v14.25"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m10.5 21 5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 0 1 6-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 0 1-3.827-5.802"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L6.832 19.82a4.5 4.5 0 0 1-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 0 1 1.13-1.897L16.863 4.487Z"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><circle cx="12" cy="4.25" r="1" fill="currentColor" stroke="none"/><path stroke-linecap="round" d="M12 5.25v2.25"/><rect x="4.5" y="7.5" width="15" height="12" rx="3.25"/><path stroke-linecap="round" d="M3 13.5h1.5M19.5 13.5h1.5M9.5 12.5v2M14.5 12.5v2"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6.429 9.75 2.25 12l4.179 2.25m0-4.5 5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0 4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0-5.571 3-5.571-3"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M12 16.5V9.75m0 0 3 3m-3-3-3 3M6.75 19.5a4.5 4.5 0 0 1-1.41-8.775 5.25 5.25 0 0 1 10.233-2.33 3 3 0 0 1 3.758 3.848A3.752 3.752 0 0 1 18 19.5H6.75Z"/></svg>',
];
const chevronDownSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19.5 8.25-7.5 7.5-7.5-7.5"/></svg>';
const chevronRightSvg = '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.5 5 5 5-5 5"/></svg>';
const bookOpenIconSvg = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6.042A8.967 8.967 0 0 0 6 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 0 1 6 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 0 1 6-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0 0 18 18a8.967 8.967 0 0 0-6 2.292m0-14.25v14.25"/></svg>';
const webAppIconSvg = '<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0 1 12 16.5c-3.162 0-6.133-.815-8.716-2.247m0 0A9.015 9.015 0 0 1 3 12c0-1.605.42-3.113 1.157-4.418"/></svg>';
const pluginsIconSvg = '<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25ZM13.5 6a2.25 2.25 0 0 1 2.25-2.25H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM13.5 15.75a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25A2.25 2.25 0 0 1 13.5 18v-2.25Z"/></svg>';
const pluginCardIcons = {
  ai: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><circle cx="12" cy="4.25" r="1" fill="currentColor" stroke="none"/><path stroke-linecap="round" d="M12 5.25v2.25"/><rect x="4.5" y="7.5" width="15" height="12" rx="3.25"/><path stroke-linecap="round" d="M3 13.5h1.5M19.5 13.5h1.5M9.5 12.5v2M14.5 12.5v2"/></svg>',
  notes: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L6.832 19.82a4.5 4.5 0 0 1-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 0 1 1.13-1.897L16.863 4.487Z"/></svg>',
  youtube: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" aria-hidden="true"><path d="M21.45 7.22a2.52 2.52 0 0 0-1.78-1.79C18.1 5 12 5 12 5s-6.1 0-7.67.43a2.52 2.52 0 0 0-1.78 1.79C2.12 8.8 2.12 12 2.12 12s0 3.2.43 4.78a2.52 2.52 0 0 0 1.78 1.79C5.9 19 12 19 12 19s6.1 0 7.67-.43a2.52 2.52 0 0 0 1.78-1.79c.43-1.58.43-4.78.43-4.78s0-3.2-.43-4.78Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/><path d="M10.1 9.45a.45.45 0 0 1 .67-.39l4.48 2.55a.45.45 0 0 1 0 .78l-4.48 2.55a.45.45 0 0 1-.67-.39V9.45Z" fill="currentColor"/></svg>',
  zlib: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"/></svg>',
};
const langIconSvg = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10.5 21 5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 0 1 6-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 0 1-3.827-5.802"/></svg>';
const downloadTraySvg = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3"/></svg>';
const appleBetaIconSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M16.365 12.66c-.02-2.01 1.64-2.98 1.715-3.03-.935-1.365-2.39-1.545-2.905-1.565-1.235-.125-2.415.73-3.04.73-.63 0-1.595-.71-2.625-.69-1.35.02-2.595.785-3.29 1.995-1.405 2.435-.36 6.04 1.005 8.015.67.965 1.465 2.05 2.51 2.01 1.01-.04 1.39-.65 2.61-.65 1.215 0 1.56.65 2.625.63 1.085-.02 1.775-.985 2.44-1.955.77-1.125 1.085-2.215 1.105-2.27-.025-.01-2.125-.815-2.15-3.22ZM14.37 6.675c.555-.675.93-1.61.825-2.545-.8.03-1.77.535-2.345 1.205-.515.595-.965 1.55-.845 2.465.895.07 1.81-.455 2.365-1.125Z"/></svg>';

function landingPage(latest, hasReader, locale = 'zh-CN', origin = '', explicitLocale = false) {
  const repository = REPOSITORY_URL;
  const copy = siteCopy(locale);
  const currentLang = SITE_LOCALES.find(item => item.code === locale) ?? SITE_LOCALES[0];
  const baseOrigin = origin.replace(/\/+$/, '');
  const canonicalUrl = baseOrigin ? (explicitLocale ? `${baseOrigin}/?lang=${locale}` : `${baseOrigin}/`) : '';
  const ogImage = baseOrigin ? `${baseOrigin}${copy.librarySrc}` : copy.librarySrc;
  const ogLocaleAlternates = SITE_LOCALES
    .filter(item => item.code !== currentLang.code)
    .map(item => `  <meta property="og:locale:alternate" content="${htmlEscape(item.ogLocale)}">`)
    .join('\n');
  const alternateLinks = baseOrigin
    ? `${SITE_LOCALES.map(item =>
      `  <link rel="alternate" hreflang="${item.hreflang}" href="${htmlEscape(`${baseOrigin}/?lang=${item.code}`)}">`
    ).join('\n')}\n  <link rel="alternate" hreflang="x-default" href="${htmlEscape(`${baseOrigin}/`)}">`
    : '';
  const jsonLdScript = baseOrigin
    ? `  <script type="application/ld+json">${serializeJsonLd(buildLandingJsonLd({
      origin: baseOrigin, canonicalUrl, locale, copy, latest,
    }))}</script>`
    : '';
  const langOptions = SITE_LOCALES.map(item =>
    `<li><a href="/?lang=${item.code}" lang="${item.code}"${item.code === locale ? ' aria-current="true"' : ''}>${htmlEscape(item.label)}</a></li>`
  ).join('');
  const downloads = Object.entries(latest?.downloads ?? {}).map(([platform, officialHref]) => {
    const mirrorHref = latest?.downloads_cn?.[platform];
    const preferMirror = locale === 'zh-CN' && Boolean(mirrorHref);
    const href = preferMirror ? mirrorHref : officialHref;
    const pathname = new URL(href).pathname;
    const dmg = platform === 'macos' && /\.dmg$/i.test(pathname);
    const appleSilicon = dmg && /arm64|aarch64/i.test(pathname);
    const label = copy.platformLabels?.[platform] ?? platformNames[platform];
    return `<li class="download-card">
      <a class="package-link" href="${htmlEscape(href)}" aria-label="${htmlEscape(copy.downloadAria(dmg ? copy.dmgTarget : label))}">
        <span class="download-icon" aria-hidden="true">${downloadTraySvg}</span>
        <span class="package-label">${htmlEscape(dmg ? copy.downloadDmg : copy.download)}</span>
        <span class="platform-detail">${htmlEscape(label)}${appleSilicon ? htmlEscape(copy.appleSilicon) : ''}</span>
      </a>
    </li>`;
  }).join('');
  const appleBetaCard = !latest?.downloads?.ios
    ? `<li class="download-card">
      <a class="package-link" href="${htmlEscape(TESTFLIGHT_URL)}" target="_blank" rel="noopener noreferrer" aria-label="${htmlEscape(copy.appleBetaAria)}">
        <span class="download-icon" aria-hidden="true">${appleBetaIconSvg}</span>
        <span class="package-label">${htmlEscape(copy.appleBetaLabel)}</span>
        <span class="platform-detail">${htmlEscape(copy.appleBetaDetail)}</span>
      </a>
    </li>`
    : '';
  const downloadCards = `${downloads}${appleBetaCard}`;
  const previewCards = copy.previews.map((item, idx) => `        <figure>
          <figcaption>
            <h3>${previewIcons[idx] ?? ''}${htmlEscape(item.title)}</h3>
            <p>${htmlEscape(item.body)}</p>
          </figcaption>
          <div class="site-mac-window site-mac-window-card">
            <img src="${htmlEscape(siteAssetUrls[item.src] ?? item.src)}" width="1280" height="800" loading="lazy" decoding="async" alt="${htmlEscape(item.alt)}">
          </div>
        </figure>`).join('\n');
  const pluginSourceGroups = (copy.pluginSources ?? []).map(group => `        <div class="site-plugin-group">
          <div class="site-plugin-group-head">
            <a class="site-plugin-source-link" href="${htmlEscape(group.href)}">
              <span>${htmlEscape(group.title)}</span>${chevronRightSvg}
            </a>
            <code class="site-plugin-source-url">${htmlEscape(group.sourceLabel)}</code>
          </div>
          <div class="site-plugin-cards">
${group.items.map(item => `            <a class="site-plugin-card" href="/plugins/#${htmlEscape(item.id)}">
              <div class="site-plugin-card-head">
                <span class="site-plugin-icon" aria-hidden="true">${pluginCardIcons[item.icon] ?? ''}</span>
                <div class="site-plugin-card-meta">
                  <h3>${htmlEscape(item.name)}</h3>
                  <span class="site-plugin-tag">${htmlEscape(item.tag)}</span>
                </div>
              </div>
              <p>${htmlEscape(item.desc)}</p>
            </a>`).join('\n')}
          </div>
        </div>`).join('\n');
  const capabilityRows = copy.capabilities.map(item => `        <div class="site-spec-row">
          <dt>${htmlEscape(item.title)}</dt>
          <dd>${htmlEscape(item.body)}</dd>
        </div>`).join('\n');
  const faqItems = copy.faqs.map(item => `        <details class="site-faq-item">
          <summary><span>${htmlEscape(item.question)}</span><span class="site-faq-icon" aria-hidden="true">${chevronDownSvg}</span></summary>
          <p class="site-faq-answer">${htmlEscape(item.answer)}</p>
        </details>`).join('\n');
  const librarySrc = siteAssetUrls[copy.librarySrc] ?? siteAssetUrls['/plip-library.webp'];
  const mobileSrc = siteAssetUrls[copy.mobileSrc] ?? siteAssetUrls['/plip-library-mobile.webp'];
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="${htmlEscape(copy.description)}">
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#10151f" media="(prefers-color-scheme: dark)">
  <title>${htmlEscape(copy.title)}</title>
${canonicalUrl ? `  <link rel="canonical" href="${htmlEscape(canonicalUrl)}">\n` : ''}${alternateLinks ? `${alternateLinks}\n` : ''}  <link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt">
  <link rel="alternate" type="text/plain" href="/llms-full.txt" title="LLMs-Full.txt">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Plip">
  <meta property="og:title" content="${htmlEscape(copy.title)}">
  <meta property="og:description" content="${htmlEscape(copy.description)}">
${canonicalUrl ? `  <meta property="og:url" content="${htmlEscape(canonicalUrl)}">\n` : ''}  <meta property="og:locale" content="${htmlEscape(currentLang.ogLocale)}">
${ogLocaleAlternates}
  <meta property="og:image" content="${htmlEscape(ogImage)}">
  <meta property="og:image:type" content="image/webp">
  <meta property="og:image:width" content="1600">
  <meta property="og:image:height" content="1000">
  <meta property="og:image:alt" content="${htmlEscape(copy.libraryAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:creator" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:title" content="${htmlEscape(copy.title)}">
  <meta name="twitter:description" content="${htmlEscape(copy.description)}">
  <meta name="twitter:image" content="${htmlEscape(ogImage)}">
  <meta name="twitter:image:alt" content="${htmlEscape(copy.libraryAlt)}">
${jsonLdScript ? `${jsonLdScript}\n` : ''}  <link rel="icon" href="/plip-logo.png">
  <link rel="stylesheet" href="${siteAssetUrls.css}">
</head>
<body>
  <header>
    <div class="shell masthead">
      <a class="wordmark" href="/" aria-label="${htmlEscape(copy.homeAria)}"><img src="/plip-logo.png" width="68" height="68" alt=""></a>
      <nav aria-label="${htmlEscape(copy.navAria)}">${hasReader ? `<a class="web-reader-link" href="/app/">${htmlEscape(copy.webReader)}${webAppIconSvg}</a>` : ''}<a href="/plugins/">${htmlEscape(copy.plugins)}${pluginsIconSvg}</a><a class="nav-github" href="${repository}" target="_blank" rel="noopener noreferrer"><svg class="github-icon" viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>GitHub</a><details class="lang-menu"><summary aria-label="${htmlEscape(copy.languageAria)}"><span class="lang-icon" aria-hidden="true">${langIconSvg}</span><span>${htmlEscape(currentLang.label)}</span></summary><ul class="lang-list">${langOptions}</ul></details></nav>
    </div>
  </header>
  <main class="shell">
    <section class="overview" aria-labelledby="overview-title">
      <div class="overview-copy">
        <h1 id="overview-title">Plip</h1>
        <p>${htmlEscape(copy.tagline)}</p>
        <div class="downloads" id="downloads" role="group" aria-label="${htmlEscape(copy.downloadsAria)}">
          <div class="download-actions">
            ${downloadCards ? `<ul class="download-list">${downloadCards}</ul>` : `<p class="download-empty"><span class="pulse-dot" aria-hidden="true"></span>${htmlEscape(copy.releaseEmpty)}</p>`}
            ${latest ? `<span class="version">${htmlEscape(latest.version)}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="showcase">
        <div class="site-mac-window site-mac-window-hero">
          <img src="${librarySrc}" width="1600" height="1000" fetchpriority="high" alt="${htmlEscape(copy.libraryAlt)}">
        </div>
        <div class="site-iphone">
          <div class="site-iphone-screen">
            <span class="site-iphone-island" aria-hidden="true"></span>
            <img src="${mobileSrc}" width="780" height="1696" alt="${htmlEscape(copy.mobileAlt)}">
            <span class="site-iphone-home" aria-hidden="true"></span>
          </div>
        </div>
      </div>
    </section>
    <section class="app-previews" aria-label="${htmlEscape(copy.previewsAria)}">
      <div class="section-head">
        <div>
          <div class="section-eyebrow">${htmlEscape(copy.previewsEyebrow)}</div>
          <h2>${htmlEscape(copy.previewsHeading)}</h2>
        </div>
        <p>${htmlEscape(copy.previewsLead)}</p>
      </div>
      <div class="preview-grid">
${previewCards}
      </div>
    </section>
    <section class="site-plugins" id="plugins" aria-labelledby="plugins-title">
      <div class="site-plugins-intro">
        <h2 id="plugins-title">${htmlEscape(copy.pluginsSectionHeading)}</h2>
        <p>${htmlEscape(copy.pluginsSectionLead)}</p>
        <div class="site-plugins-actions">
          <a class="package-link site-plugin-btn" href="/plugins/"><span class="site-plugin-btn-icon" aria-hidden="true">${pluginsIconSvg}</span><span>${htmlEscape(copy.browsePlugins)}</span></a>
          <a class="package-link site-plugin-btn site-plugin-btn-docs" href="/plugins/docs/" aria-label="${htmlEscape(copy.pluginDocsAria)}"><span class="site-plugin-btn-icon" aria-hidden="true">${bookOpenIconSvg}</span><span>${htmlEscape(copy.pluginDocs)}</span></a>
        </div>
      </div>
      <div class="site-plugins-groups">
${pluginSourceGroups}
      </div>
    </section>
    <section class="site-specs" aria-labelledby="capabilities-title">
      <div class="site-specs-intro">
        <h2 id="capabilities-title">${htmlEscape(copy.capabilitiesHeading)}</h2>
        <p>${htmlEscape(copy.capabilitiesLead)}</p>
      </div>
      <dl class="site-spec-list">
${capabilityRows}
      </dl>
    </section>
    <section class="site-faq" aria-labelledby="faq-title">
      <div class="site-faq-intro">
        <h2 id="faq-title">${htmlEscape(copy.faqHeading)}</h2>
        <p>${htmlEscape(copy.faqLead)}</p>
        <p class="site-faq-links"><a href="/privacy">${htmlEscape(copy.privacyPolicy)}</a><span aria-hidden="true"> · </span><a href="/llms.txt">LLMs.txt</a><span aria-hidden="true"> · </span><a href="/llms-full.txt">LLMs-Full</a></p>
      </div>
      <div class="site-faq-list">
${faqItems}
      </div>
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
  origin, directory, adminPassword, identityKey, apple, claude,
  webOrigins = [], readerDirectory, pluginsDirectory,
  modelscopeMirrorRepo, modelscopeMirrorRevision, translationMirrorBases = [], extraDownloadHosts,
}) {
  if (new URL(origin).origin !== origin || !origin.startsWith('https://')
    || !adminPassword || adminPassword.length < 24 || !identityKey || identityKey.length < 32) {
    throw new Error('Configure the public HTTPS origin, admin password, and identity key');
  }
  const expectedAuth = hash('plip-admin:' + adminPassword);
  const releases = createReleaseStore(directory, { extraDownloadHosts });
  const modelMirrors = createModelMirrorsStore({
    directory,
    modelscopeRepo: modelscopeMirrorRepo,
    modelscopeRevision: modelscopeMirrorRevision,
    translationMirrorBases,
  });
  const identities = accountStore(directory, identityKey);
  const claudeLinked = createClaudeLinkedBilling({ ...claude, origin, directory });
  const deviceEvents = createDeviceEventBus();
  const oauth = {
    apple: apple && createAppleSignIn({
      ...apple, callbackUrl: origin + '/api/apple/callback', onSignIn: identities.signIn,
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
    if (
      route === '/admin'
      || route.startsWith('/admin/')
      || route.startsWith('/api/')
      || route.startsWith('/app/api/')
      || route === '/yt-embed'
      || route === '/healthz'
    ) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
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
        getMirrorBases: () => modelMirrors.getBergamotBases(),
      });
    }
    if (readerDirectory && route === '/app/api/web-page') {
      return webPageApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
      });
    }
    if (readerDirectory && route === '/app/api/web-search') {
      return webSearchApi(req, res, () => reply(res, 404, 'Not found'), {
        basePath: '/app',
        origin,
      });
    }
    if (readerDirectory && route === '/app/api/webdav') {
      return webdavProxyApi(req, res, () => reply(res, 404, 'Not found'), {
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
<meta name="robots" content="noindex, nofollow">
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
    const sendStatic = (body, contentType, cacheControl = 'public, max-age=3600') => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': buf.byteLength,
        'Cache-Control': cacheControl,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    };
    if (read && route === '/robots.txt') {
      return sendStatic(buildRobotsTxt(origin), 'text/plain; charset=utf-8', 'public, max-age=3600');
    }
    if (read && route === '/sitemap.xml') {
      return sendStatic(buildSitemapXml(origin, releases.latest()), 'application/xml; charset=utf-8', 'public, max-age=300');
    }
    if (read && route === '/llms.txt') {
      return sendStatic(buildLlmsTxt(origin, releases.latest()), 'text/plain; charset=utf-8', 'public, max-age=300');
    }
    if (read && route === '/llms-full.txt') {
      return sendStatic(buildLlmsFullTxt(origin, releases.latest()), 'text/plain; charset=utf-8', 'public, max-age=300');
    }
    if (read && route === '/style.css') return sendStatic(css, 'text/css; charset=utf-8');
    if (read && route === '/plip-site.css') return sendStatic(siteCss, 'text/css; charset=utf-8');
    if (read && Object.hasOwn(staticWebpAssets, route)) return sendStatic(staticWebpAssets[route], 'image/webp');
    if (read && route === '/plip-logo.png') return sendStatic(logo, 'image/png');
    const llmsLinkHeader = `<${origin}/llms.txt>; rel="alternate"; type="text/plain", <${origin}/llms-full.txt>; rel="alternate"; type="text/plain"`;
    if (read && (route === '/privacy' || route === '/privacy/')) {
      const privacyCanonical = `${origin}/privacy`;
      const privacyDescription = 'Plip 隐私政策与本地优先数据说明：默认设备本地存储、可选自有 WebDAV 云盘同步范围、私密书架隔离、删除传播及零第三方追踪。';
      const privacyOgDescription = 'Plip local-first privacy policy: device-local storage, optional user-owned WebDAV sync scope, Private Shelf isolation, deletion propagation, and zero third-party tracking.';
      const privacyImage = `${origin}/plip-library.webp`;
      const privacyJsonLd = serializeJsonLd(buildPrivacyJsonLd({ origin }));
      const privacyBody = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="${htmlEscape(privacyDescription)}">
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
<title>Plip 隐私政策 / Privacy Policy</title>
<link rel="canonical" href="${htmlEscape(privacyCanonical)}">
<link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt">
<link rel="alternate" type="text/plain" href="/llms-full.txt" title="LLMs-Full.txt">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Plip">
<meta property="og:title" content="Plip 隐私政策 / Privacy Policy">
<meta property="og:description" content="${htmlEscape(privacyOgDescription)}">
<meta property="og:url" content="${htmlEscape(privacyCanonical)}">
<meta property="og:locale" content="zh_CN">
<meta property="og:locale:alternate" content="en_US">
<meta property="og:image" content="${htmlEscape(privacyImage)}">
<meta property="og:image:type" content="image/webp">
<meta property="og:image:width" content="1600">
<meta property="og:image:height" content="1000">
<meta property="og:image:alt" content="Plip">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="${OFFICIAL_X_HANDLE}">
<meta name="twitter:creator" content="${OFFICIAL_X_HANDLE}">
<meta name="twitter:title" content="Plip 隐私政策 / Privacy Policy">
<meta name="twitter:description" content="${htmlEscape(privacyOgDescription)}">
<meta name="twitter:image" content="${htmlEscape(privacyImage)}">
<script type="application/ld+json">${privacyJsonLd}</script>
<link rel="icon" href="/plip-logo.png">
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; color: #1e293b; background: #fff; margin: 0; padding: 40px 20px 80px; line-height: 1.75; -webkit-font-smoothing: antialiased; }
  main { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 28px; margin: 0 0 8px; letter-spacing: -0.02em; }
  h2 { font-size: 18px; margin: 28px 0 8px; }
  p, li { font-size: 15px; color: #4c5b70; }
  .meta { color: #76859b; font-size: 13px; margin-bottom: 24px; }
  a { color: #1b88ee; text-decoration: none; }
  a:hover { text-decoration: underline; }
  hr { border: none; border-top: 1px solid rgba(15, 23, 43, 0.08); margin: 36px 0; }
  @media (prefers-color-scheme: dark) {
    body { color: #e2e8f2; background: #10151f; }
    p, li { color: #9da9bd; }
    .meta { color: #707e94; }
    a { color: #3397f5; }
    hr { border-top-color: rgba(214, 228, 255, 0.08); }
  }
</style>
</head><body><main>
  <article lang="zh-CN">
  <h1>Plip 隐私政策</h1>
  <p class="meta">更新日期：2026-12-28 · <a href="/">返回 Plip 首页</a></p>
  <p>Plip 是一款以本地优先为核心理念的电子书与文档阅读器。我们高度重视您的隐私，以下说明 Plip 如何处理数据：</p>
  <h2>1. 本地存储的数据</h2>
  <p>您导入的电子书文件、阅读进度、书签、划线批注与笔记、译文、桌面任务、AI 对话记录、阅读偏好设置以及下载的离线语音/离线翻译模型默认仅保存在您的设备本地，Plip 不会主动上传或收集您的书库内容。</p>
  <h2>2. 可选的在线功能</h2>
  <ul>
    <li><strong>云盘同步（WebDAV）</strong>：当您主动配置并启用云同步后，Plip 会同步您的公开书籍（含原版 PDF）、阅读进度、书签、划线批注与笔记、译文、桌面任务以及 AI 对话记录（标记为私密的书籍不会上传）。上述同步数据仅保存在您自行配置的 WebDAV 云盘目录中，Plip 服务器不存储、不记录也不备份您的书库内容、WebDAV 凭据或 AI 对话（桌面端与移动端直连您的 WebDAV 服务器；网页版在浏览器跨域受限时仅通过无状态代理即时转发请求）。在任一已同步设备上删除书籍、书签、批注笔记、译文、任务或 AI 对话时，该删除操作会同步并传播到其他已连接设备；断开云同步仅停止本机同步，不会自动删除您云盘中已保存的文件。</li>
    <li><strong>账号登录（如通过 Apple 登录）</strong>：仅用于识别您的账号身份以便进行您主动开启的同步或授权功能，仅保存最小必要标识信息。</li>
    <li><strong>AI 问书与翻译</strong>：仅在您主动发起提问或翻译时，将您选中的文本片段及问题发送至您自行配置或选择的模型服务提供商。</li>
    <li><strong>在线语音朗读</strong>：仅在您主动开启在线朗读时，将当前朗读句段发送至语音合成接口以生成音频，不用于任何广告或画像用途。</li>
  </ul>
  <h2>3. 第三方追踪与广告</h2>
  <p>Plip 不包含任何第三方广告 SDK，不进行跨应用追踪，也不会向任何第三方出售或共享您的个人数据。</p>
  <h2>4. 数据删除与联系我们</h2>
  <p>您可以随时在应用内删除本地书籍、笔记、AI 对话、缓存模型或退出账号；若已开启云同步，相关删除会同步传播至其他已连接设备，您也可以直接前往自己的 WebDAV 云盘目录删除已同步文件。如对本隐私政策有任何疑问或数据删除请求，请联系：<a href="mailto:pskishere@gmail.com">pskishere@gmail.com</a>。</p>
  </article>
  <hr>
  <article lang="en">
  <h1>Plip Privacy Policy</h1>
  <p class="meta">Last updated: 2026-12-28 · <a href="/">Back to Plip</a></p>
  <p>Plip is a local-first e-book and document reader. By default, your books, reading progress, bookmarks, annotations and notes, translations, desktop tasks, AI conversations, preferences, and downloaded offline voice/translation models are stored locally on your device. Plip does not collect or upload your library on its own.</p>
  <h2>Optional Online Features</h2>
  <ul>
    <li><strong>Cloud Sync (WebDAV)</strong>: When you explicitly enable cloud sync, Plip synchronizes your non-private books (including original PDFs), reading progress, bookmarks, annotations and notes, translations, desktop tasks, and AI conversations (private books are excluded and never uploaded). Synced data is stored only in your own configured WebDAV cloud storage directory; Plip servers do not store, log, or retain copies of your library, WebDAV credentials, or AI conversations (native desktop and mobile apps connect directly to your WebDAV server; the web reader uses a stateless pass-through proxy only when browser CORS blocks direct access). Deleting synced books, bookmarks, annotations/notes, translations, tasks, or AI conversations on any connected device propagates those deletions across all synced devices. Disconnecting sync stops synchronization on that device without deleting existing files in your cloud storage.</li>
    <li><strong>Sign-In, AI, and Online TTS</strong>: Optional features (Sign in with Apple, user-configured AI assistance and translation, and online text-to-speech) only transmit the minimum data necessary when explicitly triggered by you.</li>
  </ul>
  <p>Plip does not include third-party advertising SDKs, does not track you across apps, and never sells your data. You can delete local or synced data at any time in the app or directly in your WebDAV storage. Contact: <a href="mailto:pskishere@gmail.com">pskishere@gmail.com</a>.</p>
  </article>
</main></body></html>`;
      return reply(
        res,
        200,
        req.method === 'HEAD' ? '' : privacyBody,
        'text/html; charset=utf-8',
        {
          'Content-Length': Buffer.byteLength(privacyBody),
          'Content-Language': 'zh-CN, en',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=600',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
          Link: llmsLinkHeader,
        },
      );
    }
    if (read && route === '/') {
      const { locale, persistCookie } = resolveSiteLocale(req, url);
      res.setHeader('Vary', 'Accept-Language, Cookie');
      if (persistCookie) {
        const secure = origin.startsWith('https://') ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${SITE_LANGUAGE_COOKIE}=${locale}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`);
      }
      const landingBody = landingPage(
        releases.latest(),
        Boolean(readerDirectory && existsSync(join(readerDirectory, 'index.html'))),
        locale,
        origin,
        persistCookie,
      );
      return reply(
        res,
        200,
        req.method === 'HEAD' ? '' : landingBody,
        'text/html; charset=utf-8',
        {
          'Content-Length': Buffer.byteLength(landingBody),
          'Content-Language': locale,
          'Cache-Control': persistCookie ? 'private, no-store' : 'public, max-age=60, stale-while-revalidate=300',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
          Link: llmsLinkHeader,
        },
      );
    }
    if (req.method === 'GET' && route === '/api/releases/latest') {
      const latest = releases.latest();
      const cors = { 'Access-Control-Allow-Origin': '*' };
      return latest
        ? json(res, 200, latest, cors)
        : reply(res, 404, 'No release published', 'text/plain; charset=utf-8', cors);
    }
    if (read && route === '/api/model-mirrors.json') {
      return modelMirrors.handle(req, res);
    }
    const match = /^\/api\/updates\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(route);
    if (req.method === 'GET' && match) {
      const routeHeader = typeof req.headers['x-plip-download-route'] === 'string'
        ? req.headers['x-plip-download-route']
        : url.searchParams.get('route') ?? 'auto';
      const update = updateFor(
        releases.latest(),
        match[1] + '-' + match[2],
        match[3],
        req.headers['x-plip-update-build'],
        routeHeader,
      );
      return update ? json(res, 200, update) : reply(res, 204, '');
    }
    if (req.method === 'GET' && route === '/api/auth/providers') {
      return json(res, 200, { apple: Boolean(oauth.apple) });
    }
    if (route.startsWith('/api/claude-linked/')) return claudeLinked.handle(req, res);
    const provider = /^\/api\/(apple)\/(start|status|callback)$/.exec(route)?.[1];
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
  const claudeProfiles = env.PLIP_CLAUDE_PROFILES_FILE;
  let cachedProfiles = null;
  let cachedProfilesStamp = '';
  const claude = claudeProfiles && isAbsolute(claudeProfiles) ? {
    storageKey: env.PLIP_CLAUDE_STORAGE_KEY,
    clientId: env.PLIP_CLAUDE_CLIENT_ID,
    clientAssertionFile: env.PLIP_CLAUDE_ASSERTION_FILE,
    clientAudience: env.PLIP_CLAUDE_ASSERTION_AUDIENCE,
    resolveProfile: id => {
      const info = statSync(claudeProfiles);
      const stamp = `${info.mtimeMs}:${info.size}`;
      if (stamp !== cachedProfilesStamp) {
        cachedProfiles = JSON.parse(readFileSync(claudeProfiles, 'utf8'));
        cachedProfilesStamp = stamp;
      }
      return cachedProfiles && Object.hasOwn(cachedProfiles, id) ? cachedProfiles[id] : undefined;
    },
  } : undefined;
  const handler = createPlipControl({
    origin: env.PLIP_ORIGIN, directory: env.STATE_DIRECTORY, adminPassword: env.PLIP_ADMIN_PASSWORD,
    identityKey: env.PLIP_IDENTITY_KEY, apple, claude,
    webOrigins: (env.PLIP_WEB_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
    readerDirectory: env.PLIP_READER_DIR || '/var/www/plip-reader/current',
    pluginsDirectory: env.PLIP_PLUGINS_DIR || (existsSync('/var/www/plip-plugins') ? '/var/www/plip-plugins' : undefined),
    modelscopeMirrorRepo: env.PLIP_MODELSCOPE_MIRROR_REPO || undefined,
    modelscopeMirrorRevision: env.PLIP_MODELSCOPE_MIRROR_REVISION || undefined,
    translationMirrorBases: (env.PLIP_TRANSLATION_MODELS_MIRRORS ?? '').split(',').map(value => value.trim()).filter(Boolean),
    extraDownloadHosts: env.PLIP_DOWNLOAD_HOSTS || undefined,
  });
  const server = createServer({ requestTimeout: 300000, headersTimeout: 61000, keepAliveTimeout: 72000 }, (req, res) =>
    handler(req, res).catch(() => {
      if (res.headersSent || res.writableEnded) {
        res.destroy();
        return;
      }
      reply(res, 500, 'Plip is temporarily unavailable.');
    }));
  server.on('close', handler.close);
  server.keepAliveTimeout = 72000;
  server.requestTimeout = 300000;
  server.listen(Number(env.PORT ?? 8797), '127.0.0.1');
}
