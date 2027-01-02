#!/usr/bin/env node
/**
 * Build a static, self-contained Plip plugin source directory:
 *   - Discovers `src/plugins/<name>/source-package/manifest.json` (or explicit `--source` dirs)
 *   - Packs each plugin into `<outDir>/<id>-<version>.plipx`
 *   - Generates validated `<outDir>/registry.json` with SHA-256 checksums
 *   - Optionally renders a minimal static `<outDir>/index.html` browsing page
 *
 * Usage:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
 *     --base-url https://plip.ycheung.cn/plugins \
 *     --out packages/plugins \
 *     --name "Plip Plugins"
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packPluginDirectory } from './pack-plipx.mjs';
import { buildPluginRegistry } from './build-plugin-registry.mjs';
import { buildPluginDocsPages } from './build-plugin-docs.mjs';
import {
  isMonochromeSvgIconDataUrl,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
} from '../src/core/plugins/pluginRegistry.ts';
import {
  SITE_LANGUAGE_COOKIE,
  SITE_LOCALES,
  siteCopy,
} from '../server/plip-site-i18n.mjs';
import {
  COMMUNITY_PLUGINS_REPOSITORY_URL,
  OFFICIAL_X_HANDLE,
  OFFICIAL_X_URL,
  REPOSITORY_URL,
} from '../server/plip-seo.mjs';

const DEFAULT_PLUGINS_ROOT = resolve('src/plugins');
const DEFAULT_OUT_DIR = resolve('packages/plugins');
const DEFAULT_BASE_URL = 'https://plip.ycheung.cn/plugins';
const DEFAULT_NAME = 'Plip Plugins';
const DEFAULT_EXTERNAL_SOURCES_PATH = new URL('./external-plugin-sources.json', import.meta.url);
const OFFICIAL_SITE_CSS = readFileSync(new URL('../server/plip-site.css', import.meta.url), 'utf8').trim();
const DEFAULT_LOCALE = 'zh-CN';
const DOWNLOAD_TRAY_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3"/></svg>';
const CHEVRON_DOWN_SVG = '<svg class="locales-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19.5 8.25-7.5 7.5-7.5-7.5"/></svg>';
const BOOK_OPEN_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6.042A8.967 8.967 0 0 0 6 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 0 1 6 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 0 1 6-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0 0 18 18a8.967 8.967 0 0 0-6 2.292m0-14.25v14.25"/></svg>';
const CHEVRON_RIGHT_SVG = '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.5 5 5 5-5 5"/></svg>';
const EXTERNAL_ARROW_SVG = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4"/></svg>';
const GITHUB_MARK_SVG = '<svg class="github-icon" viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

const PLUGIN_PAGE_COPY = {
  'zh-CN': {
    pageTitle: 'Plip · 插件',
    heroTitle: '插件',
    lead: '在 Plip「设置 → 插件」中添加插件源，或直接下载安装。',
    metaDescription: 'Plip 官方 .plipx 插件目录：浏览并安装开放沙箱书源、视频源、笔记与 AI 模块化扩展，支持 macOS、Windows、Linux、iOS、Android 与网页版。',
    ogImageAlt: 'Plip 模块化插件管理界面',
    copyUrl: '复制',
    copied: '已复制',
    copyFailed: '失败',
    officialSourceTitle: '官方插件源',
    officialSourceDesc: 'Plip 官方维护的内置模块化扩展（AI 助手、笔记）。',
    emptyPlugins: '暂无可用插件',
    metaId: '插件 ID',
    metaVersion: '版本',
    metaPlatforms: '平台',
    metaCapabilities: '能力',
    metaLanguages: '多语言简介',
  },
  'zh-TW': {
    pageTitle: 'Plip · 外掛',
    heroTitle: '外掛',
    lead: '在 Plip「設定 → 外掛」中加入外掛來源，或直接下載安裝。',
    metaDescription: 'Plip 官方 .plipx 外掛目錄：瀏覽並安裝開放沙盒書源、影音來源、筆記與 AI 模組化擴充，支援 macOS、Windows、Linux、iOS、Android 與網頁版。',
    ogImageAlt: 'Plip 模組化外掛管理介面',
    copyUrl: '複製',
    copied: '已複製',
    copyFailed: '失敗',
    officialSourceTitle: '官方外掛來源',
    officialSourceDesc: 'Plip 官方維護的內建模組化擴充（AI 助手、筆記）。',
    emptyPlugins: '目前沒有可用外掛',
    metaId: '外掛 ID',
    metaVersion: '版本',
    metaPlatforms: '平台',
    metaCapabilities: '能力',
    metaLanguages: '多語言簡介',
  },
  en: {
    pageTitle: 'Plip · Plugins',
    heroTitle: 'Plugins',
    lead: 'Add the registry URL in Plip Settings → Plugins, or download packages directly.',
    metaDescription: 'Official Plip .plipx plugin directory: browse and install sandboxed book sources, media sources, notes, and AI modular extensions for macOS, Windows, Linux, iOS, Android, and Web.',
    ogImageAlt: 'Plip modular plugins management interface',
    copyUrl: 'Copy',
    copied: 'Copied',
    copyFailed: 'Failed',
    officialSourceTitle: 'Official Plugins',
    officialSourceDesc: 'First-party modular feature extensions maintained by Plip (AI Assistant, Notes).',
    emptyPlugins: 'No plugins available yet',
    metaId: 'Plugin ID',
    metaVersion: 'Version',
    metaPlatforms: 'Platforms',
    metaCapabilities: 'Capabilities',
    metaLanguages: 'Localized descriptions',
  },
  ja: {
    pageTitle: 'Plip · プラグイン',
    heroTitle: 'プラグイン',
    lead: 'Plip の「設定 → プラグイン」にソースを追加するか、直接ダウンロードしてインストールします。',
    metaDescription: 'Plip 公式 .plipx プラグインディレクトリ：サンドボックス化された書源、動画ソース、ノート、AI 拡張機能を macOS・Windows・Linux・iOS・Android・Web 向けに提供します。',
    ogImageAlt: 'Plip プラグイン管理画面',
    copyUrl: 'コピー',
    copied: '完了',
    copyFailed: '失敗',
    officialSourceTitle: '公式プラグイン',
    officialSourceDesc: 'Plip 公式が提供する内蔵モジュール拡張（AI アシスタント、ノート）。',
    emptyPlugins: '利用可能なプラグインはまだありません',
    metaId: 'プラグイン ID',
    metaVersion: 'バージョン',
    metaPlatforms: '対応環境',
    metaCapabilities: '機能',
    metaLanguages: '多言語の説明',
  },
};

const PLATFORM_LABELS = {
  desktop: 'Desktop',
  android: 'Android',
  ios: 'iOS',
  web: 'Web',
};

const SITE_LOCALE_LABELS = Object.fromEntries(SITE_LOCALES.map((item) => [item.code, item.label]));

function deriveDirectoryUrls(registryUrl, baseUrl) {
  let canonicalUrl = `${DEFAULT_BASE_URL}/`;
  let origin = new URL(DEFAULT_BASE_URL).origin;
  const candidate = baseUrl || registryUrl;
  try {
    const parsed = new URL(candidate);
    origin = parsed.origin;
    if (baseUrl) {
      canonicalUrl = parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`;
    } else {
      canonicalUrl = new URL('.', parsed).href;
    }
  } catch {
    // Fall back to default official URLs when given a non-URL string.
  }
  return {
    origin,
    canonicalUrl,
    docsPath: new URL('docs/', canonicalUrl).pathname,
    homeUrl: `${origin}/`,
    llmsUrl: `${origin}/llms.txt`,
    llmsFullUrl: `${origin}/llms-full.txt`,
    ogImageUrl: `${origin}/plip-plugins.webp`,
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function serializeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function formatBytes(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '—';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Discover all plugin `source-package` directories containing `manifest.json`.
 */
export function discoverPluginPackages(pluginsRoot = DEFAULT_PLUGINS_ROOT) {
  const absRoot = resolve(pluginsRoot);
  if (!existsSync(absRoot)) return [];
  const found = [];
  for (const name of readdirSync(absRoot).sort()) {
    if (name.startsWith('.')) continue;
    const candidate = join(absRoot, name, 'source-package');
    const manifestPath = join(candidate, 'manifest.json');
    if (existsSync(manifestPath) && statSync(manifestPath).isFile()) {
      found.push(candidate);
    }
  }
  return found;
}

/**
 * Normalize and validate an external/community plugin source entry before rendering.
 */
function normalizeExternalPluginSource(raw, fallbackIndex = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const registryUrl = normalizePublicHttpsUrl(raw.registryUrl);
  if (!registryUrl) return null;
  const rawId = typeof raw.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(raw.id.trim())
    ? raw.id.trim().toLowerCase()
    : `source-${fallbackIndex + 1}`;
  const sourceInput = typeof raw.sourceInput === 'string' && raw.sourceInput.trim()
    ? raw.sourceInput.trim()
    : registryUrl;
  const repositoryUrl = typeof raw.repositoryUrl === 'string' && raw.repositoryUrl.trim()
    ? normalizePublicHttpsUrl(raw.repositoryUrl)
    : null;
  const repositoryLabel = typeof raw.repositoryLabel === 'string' && raw.repositoryLabel.trim()
    ? raw.repositoryLabel.trim()
    : repositoryUrl
      ? repositoryUrl.replace(/^https:\/\/github\.com\//i, '')
      : '';
  const locales = {};
  if (raw.locales && typeof raw.locales === 'object') {
    for (const [code, entry] of Object.entries(raw.locales)) {
      if (!entry || typeof entry !== 'object') continue;
      const title = typeof entry.title === 'string' ? entry.title.trim() : '';
      const description = typeof entry.description === 'string' ? entry.description.trim() : '';
      if (title || description) locales[code] = { title, description };
    }
  }
  let snapshot = null;
  if (raw.snapshot && typeof raw.snapshot === 'object') {
    const parsed = parsePluginRegistryIndex(raw.snapshot);
    if (parsed.ok) snapshot = parsed.index;
  }
  const fallbackTitle = locales[DEFAULT_LOCALE]?.title
    || locales.en?.title
    || snapshot?.name
    || raw.name
    || rawId;
  const fallbackDesc = locales[DEFAULT_LOCALE]?.description
    || locales.en?.description
    || snapshot?.description
    || '';
  return {
    id: rawId,
    sourceInput,
    registryUrl,
    repositoryUrl,
    repositoryLabel,
    title: fallbackTitle,
    description: fallbackDesc,
    locales,
    snapshot,
  };
}

/**
 * Load configured external/community plugin sources (e.g. `pskishere/plip-community-plugins`).
 */
export function loadExternalPluginSources(configPath = DEFAULT_EXTERNAL_SOURCES_PATH) {
  if (!existsSync(configPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry, idx) => normalizeExternalPluginSource(entry, idx))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Optionally refresh external plugin source snapshots from their public HTTPS `registry.json`
 * endpoints at build/deploy time, falling back cleanly to the checked-in snapshot if offline.
 */
export async function syncExternalPluginSources(
  sources,
  { timeoutMs = 10_000, writeBackPath } = {},
) {
  const list = Array.isArray(sources) ? sources : [];
  const synced = [];
  let updatedCount = 0;

  for (const source of list) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(source.registryUrl, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const rawJson = await res.json();
      const parsed = parsePluginRegistryIndex(rawJson);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Invalid registry.json schema');
      }
      synced.push({ ...source, snapshot: parsed.index });
      updatedCount += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[publish-plugins] Could not sync external source "${source.id}" (${source.registryUrl}): ${reason}; using bundled snapshot.`);
      synced.push(source);
    }
  }

  if (writeBackPath && updatedCount > 0 && existsSync(writeBackPath)) {
    try {
      const existing = JSON.parse(readFileSync(writeBackPath, 'utf8'));
      if (Array.isArray(existing)) {
        const byId = new Map(synced.map((item) => [item.id, item]));
        const nextConfig = existing.map((entry) => {
          const fresh = entry && typeof entry === 'object' ? byId.get(entry.id) : null;
          return fresh?.snapshot ? { ...entry, snapshot: fresh.snapshot } : entry;
        });
        writeFileSync(writeBackPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
      }
    } catch (error) {
      console.warn(`[publish-plugins] Failed to write updated snapshots: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return synced;
}

/**
 * Render a single `.plugin-card` article and record its client-side i18n and JSON-LD entries.
 */
function renderPluginCard(plugin, {
  headingTag = 'h2',
  anchorId,
  pluginI18n,
  jsonLdItems,
  canonicalUrl,
  homeUrl,
  publisher,
  defaultNav,
  defaultPage,
}) {
  const zhName = plugin.locales?.[DEFAULT_LOCALE]?.name ?? plugin.name;
  const zhDesc = plugin.locales?.[DEFAULT_LOCALE]?.description ?? plugin.description ?? '';
  const enName = plugin.locales?.en?.name ?? plugin.name;
  const enDesc = plugin.locales?.en?.description ?? plugin.description ?? '';
  pluginI18n[anchorId] = {
    name: plugin.name,
    description: plugin.description ?? '',
    locales: plugin.locales ?? {},
  };
  const platformList = Array.isArray(plugin.platforms) ? plugin.platforms : [];
  const platformLabels = platformList.map((platform) => PLATFORM_LABELS[platform] ?? platform);
  const platforms = platformLabels
    .map((label) => `<span class="badge-platform">${escapeHtml(label)}</span>`)
    .join('');
  const capabilityList = Array.isArray(plugin.capabilities) ? plugin.capabilities : [];
  const capabilitiesHtml = capabilityList
    .map((cap) => `<code class="badge-cap">${escapeHtml(cap)}</code>`)
    .join('');
  const versionSummary = plugin.minAppVersion
    ? `v${plugin.version} · Plip >= ${plugin.minAppVersion}`
    : `v${plugin.version}`;
  const localeKeys = [
    ...SITE_LOCALES.map((item) => item.code),
    ...Object.keys(plugin.locales ?? {}).filter((code) => !SITE_LOCALE_LABELS[code]),
  ];
  const seenLocaleKeys = new Set();
  const localizedRows = [];
  for (const code of localeKeys) {
    if (seenLocaleKeys.has(code)) continue;
    seenLocaleKeys.add(code);
    const loc = plugin.locales?.[code];
    if (!loc || (!loc.name && !loc.description)) continue;
    const locName = loc.name || plugin.name;
    const locDesc = loc.description || plugin.description || '';
    const label = SITE_LOCALE_LABELS[code] ?? code;
    localizedRows.push(
      `            <div class="plugin-locale-row" lang="${escapeHtml(code)}"><dt>${escapeHtml(label)}</dt><dd><strong>${escapeHtml(locName)}</strong>${locDesc ? ` — ${escapeHtml(locDesc)}` : ''}</dd></div>`,
    );
  }
  const localizedDetailsHtml = localizedRows.length > 0
    ? `        <details class="plugin-locales">
          <summary><span data-i18n="metaLanguages">${escapeHtml(defaultPage.metaLanguages)}</span>${CHEVRON_DOWN_SVG}</summary>
          <dl class="plugin-locales-list">
${localizedRows.join('\n')}
          </dl>
        </details>`
    : '';

  const combinedDesc = enDesc && zhDesc && enDesc !== zhDesc
    ? `${enDesc} (${zhDesc})`
    : (enDesc || zhDesc || `${enName} plugin for Plip.`);
  const kindLabel = plugin.kind === 'feature' ? 'feature' : 'source';
  const keywords = [
    'Plip',
    'plipx',
    `${kindLabel}-plugin`,
    ...capabilityList,
    ...platformLabels,
  ];
  const pluginAnchorUrl = `${canonicalUrl}#${encodeURIComponent(anchorId)}`;
  const softwareRequirements = plugin.minAppVersion
    ? `Plip >= ${plugin.minAppVersion}`
    : 'Plip';
  jsonLdItems.push({
    '@type': 'ListItem',
    position: jsonLdItems.length + 1,
    url: pluginAnchorUrl,
    item: {
      '@type': 'SoftwareApplication',
      '@id': pluginAnchorUrl,
      identifier: plugin.id,
      name: enName,
      ...(zhName && zhName !== enName ? { alternateName: zhName } : {}),
      softwareVersion: plugin.version,
      applicationCategory: 'UtilitiesApplication',
      applicationSubCategory: plugin.kind === 'feature' ? 'Plip Feature Plugin' : 'Plip Source Plugin',
      ...(platformLabels.length > 0 ? { operatingSystem: platformLabels.join(', ') } : {}),
      description: combinedDesc,
      featureList: capabilityList,
      keywords: keywords.join(', '),
      downloadUrl: plugin.downloadUrl,
      ...(Number.isFinite(plugin.sizeBytes) && plugin.sizeBytes > 0 ? { fileSize: formatBytes(plugin.sizeBytes) } : {}),
      softwareRequirements,
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
      },
      publisher: publisher ?? {
        '@type': 'Organization',
        '@id': `${homeUrl}#organization`,
        name: 'Plip',
        url: homeUrl,
      },
      ...(plugin.homepage ? { sameAs: plugin.homepage } : {}),
    },
  });

  const fileName = `${plugin.id}-${plugin.version}.plipx`;
  const isSvgIcon = isMonochromeSvgIconDataUrl(plugin.icon);
  const iconHtml = plugin.icon
    ? isSvgIcon
      ? `<span class="plugin-icon-box" aria-hidden="true"><span class="plugin-icon-mask" style="-webkit-mask-image:url('${escapeHtml(plugin.icon)}');mask-image:url('${escapeHtml(plugin.icon)}')"></span></span>`
      : `<span class="plugin-icon-box" aria-hidden="true"><img class="plugin-icon" src="${escapeHtml(plugin.icon)}" alt="" width="17" height="17" /></span>`
    : '';
  const downloadTitle = `${plugin.id} · ${formatBytes(plugin.sizeBytes)} · SHA-256: ${plugin.sha256}`;
  return `      <article class="plugin-card" id="${escapeHtml(anchorId)}" data-plugin-id="${escapeHtml(plugin.id)}">
        <div class="card-head">
          <div class="card-brand">
            ${iconHtml}
            <div class="card-title">
              <${headingTag} data-plugin-name>${escapeHtml(zhName)}</${headingTag}>
              <span class="card-ver">v${escapeHtml(plugin.version)}</span>
            </div>
          </div>
          <a class="package-link plugin-download" href="${escapeHtml(plugin.downloadUrl)}" download="${escapeHtml(fileName)}" title="${escapeHtml(downloadTitle)}" aria-label="${escapeHtml(`${defaultNav.download} ${fileName}`)}">
            <span class="download-icon" aria-hidden="true">${DOWNLOAD_TRAY_SVG}</span>
            <span class="package-label" data-i18n="download">${escapeHtml(defaultNav.download)}</span>
          </a>
        </div>
        ${zhDesc || plugin.description ? `<p class="desc" data-plugin-desc>${escapeHtml(zhDesc)}</p>` : ''}
        <dl class="plugin-meta">
          <div class="plugin-meta-row">
            <dt data-i18n="metaId">${escapeHtml(defaultPage.metaId)}</dt>
            <dd><code class="meta-code">${escapeHtml(plugin.id)}</code></dd>
          </div>
          <div class="plugin-meta-row">
            <dt data-i18n="metaVersion">${escapeHtml(defaultPage.metaVersion)}</dt>
            <dd>${escapeHtml(versionSummary)}</dd>
          </div>
          ${platforms ? `<div class="plugin-meta-row">
            <dt data-i18n="metaPlatforms">${escapeHtml(defaultPage.metaPlatforms)}</dt>
            <dd class="platforms">${platforms}</dd>
          </div>` : ''}
          ${capabilitiesHtml ? `<div class="plugin-meta-row">
            <dt data-i18n="metaCapabilities">${escapeHtml(defaultPage.metaCapabilities)}</dt>
            <dd class="capabilities">${capabilitiesHtml}</dd>
          </div>` : ''}
        </dl>${localizedDetailsHtml ? `\n${localizedDetailsHtml}` : ''}
      </article>`;
}

/**
 * Render a zero-dependency static HTML directory page aligned with the official Plip site style.
 */
export function renderPluginDirectoryHtml(index, registryUrl, options = {}) {
  const defaultNav = siteCopy(DEFAULT_LOCALE);
  const defaultPage = PLUGIN_PAGE_COPY[DEFAULT_LOCALE];
  const rawName = typeof index.name === 'string' && index.name.trim() ? index.name.trim() : DEFAULT_NAME;
  const isDefaultName = rawName === DEFAULT_NAME;
  const customDescription = typeof index.description === 'string' && index.description.trim()
    ? index.description.trim()
    : '';

  const pageTitle = isDefaultName ? defaultPage.pageTitle : rawName;
  const heroTitle = isDefaultName ? defaultPage.heroTitle : rawName;
  const leadText = customDescription || defaultPage.lead;
  const metaDescription = customDescription || defaultPage.metaDescription;
  const escapedRegistryUrl = escapeHtml(registryUrl);
  const {
    canonicalUrl,
    docsPath,
    homeUrl,
    llmsUrl,
    llmsFullUrl,
    ogImageUrl,
  } = deriveDirectoryUrls(registryUrl, options.baseUrl);
  const registryLinkTitle = isDefaultName ? 'Plip Plugin Registry' : `${rawName} Registry`;
  const pluginCount = index.plugins.length;
  const currentLang = SITE_LOCALES.find((item) => item.code === DEFAULT_LOCALE) ?? SITE_LOCALES[0];

  const extraSources = Array.isArray(options.extraSources)
    ? options.extraSources
        .map((entry, idx) => normalizeExternalPluginSource(entry, idx))
        .filter(Boolean)
    : [];
  const hasExtraSources = extraSources.length > 0;
  const cardHeadingTag = hasExtraSources ? 'h3' : 'h2';

  const langOptions = SITE_LOCALES.map(
    (item) => `<li><a href="?lang=${item.code}" lang="${item.code}" data-lang="${item.code}"${item.code === DEFAULT_LOCALE ? ' aria-current="true"' : ''}>${escapeHtml(item.label)}</a></li>`,
  ).join('');

  const pluginI18n = {};
  const sourceI18n = {};
  const usedAnchors = new Set();
  const claimAnchor = (preferred, sourceId) => {
    if (!usedAnchors.has(preferred)) {
      usedAnchors.add(preferred);
      return preferred;
    }
    const scoped = `${sourceId}-${preferred}`;
    usedAnchors.add(scoped);
    return scoped;
  };

  const jsonLdItems = [];
  const cards = index.plugins
    .map((plugin) => renderPluginCard(plugin, {
      headingTag: cardHeadingTag,
      anchorId: claimAnchor(plugin.id, 'official'),
      pluginI18n,
      jsonLdItems,
      canonicalUrl,
      homeUrl,
      defaultNav,
      defaultPage,
    }))
    .join('\n');

  const extraItemLists = [];
  const extraSectionsHtml = extraSources
    .map((source) => {
      sourceI18n[source.id] = {
        title: source.title,
        description: source.description,
        locales: source.locales,
      };
      const sourcePlugins = source.snapshot?.plugins ?? [];
      const sourceJsonLdItems = [];
      const sourcePublisher = {
        '@type': 'Organization',
        name: source.locales.en?.title || source.snapshot?.name || source.title,
        ...(source.repositoryUrl ? { url: source.repositoryUrl } : {}),
      };
      const sourceCards = sourcePlugins
        .map((plugin) => renderPluginCard(plugin, {
          headingTag: 'h3',
          anchorId: claimAnchor(plugin.id, source.id),
          pluginI18n,
          jsonLdItems: sourceJsonLdItems,
          canonicalUrl,
          homeUrl,
          publisher: sourcePublisher,
          defaultNav,
          defaultPage,
        }))
        .join('\n');

      if (sourceJsonLdItems.length > 0) {
        extraItemLists.push({
          '@type': 'ItemList',
          '@id': `${canonicalUrl}#plugin-list-${encodeURIComponent(source.id)}`,
          name: source.locales.en?.title || source.snapshot?.name || source.title,
          ...(source.repositoryUrl ? { url: source.repositoryUrl } : {}),
          numberOfItems: sourceJsonLdItems.length,
          itemListElement: sourceJsonLdItems,
        });
      }

      const sectionTitleId = `source-${source.id}-title`;
      const feedUrlId = `feed-url-${source.id}`;
      const escapedSourceInput = escapeHtml(source.sourceInput);
      const repoLinkHtml = source.repositoryUrl
        ? `<a class="source-repo-link" href="${escapeHtml(source.repositoryUrl)}" target="_blank" rel="noopener noreferrer">${GITHUB_MARK_SVG}<span>${escapeHtml(source.repositoryLabel || source.repositoryUrl)}</span>${EXTERNAL_ARROW_SVG}</a>`
        : '';

      return `    <section class="plugin-source" id="source-${escapeHtml(source.id)}" data-source-id="${escapeHtml(source.id)}" aria-labelledby="${escapeHtml(sectionTitleId)}">
      <div class="source-head">
        <h2 id="${escapeHtml(sectionTitleId)}" data-source-title>${escapeHtml(source.title)}</h2>
        ${repoLinkHtml}
      </div>
      ${source.description ? `<p class="source-desc" data-source-desc>${escapeHtml(source.description)}</p>` : ''}
      <div class="feed">
        <div class="feed-bar">
          <code class="feed-url" id="${escapeHtml(feedUrlId)}">${escapedSourceInput}</code>
          <button class="btn-copy copy-btn" type="button" data-copy="${escapedSourceInput}" aria-describedby="${escapeHtml(feedUrlId)}">${escapeHtml(defaultPage.copyUrl)}</button>
        </div>
      </div>
      ${sourcePlugins.length > 0 ? `<div class="plugins-grid">\n${sourceCards}\n      </div>` : `<p class="download-empty"><span class="pulse-dot" aria-hidden="true"></span><span data-i18n="emptyPlugins">${escapeHtml(defaultPage.emptyPlugins)}</span></p>`}
    </section>`;
    })
    .join('\n');

  const itemListId = `${canonicalUrl}#plugin-list`;
  const publisherOrg = {
    '@type': 'Organization',
    '@id': `${homeUrl}#organization`,
    name: 'Plip',
    url: homeUrl,
    logo: `${homeUrl}plip-logo.png`,
    sameAs: [REPOSITORY_URL, COMMUNITY_PLUGINS_REPOSITORY_URL, OFFICIAL_X_URL],
  };
  const structuredData = serializeInlineJson({
    '@context': 'https://schema.org',
    '@graph': [
      publisherOrg,
      {
        '@type': 'CollectionPage',
        '@id': `${canonicalUrl}#collection`,
        url: canonicalUrl,
        name: isDefaultName ? 'Plip Plugins' : rawName,
        ...(isDefaultName ? { alternateName: defaultPage.pageTitle } : {}),
        description: customDescription || PLUGIN_PAGE_COPY.en.metaDescription,
        inLanguage: SITE_LOCALES.map((item) => item.hreflang),
        isPartOf: {
          '@type': 'WebSite',
          '@id': `${homeUrl}#website`,
          name: 'Plip',
          url: homeUrl,
        },
        primaryImageOfPage: {
          '@type': 'ImageObject',
          url: ogImageUrl,
          width: 1280,
          height: 800,
        },
        mainEntity: { '@id': itemListId },
        ...(extraItemLists.length > 0 ? { hasPart: extraItemLists.map((list) => ({ '@id': list['@id'] })) } : {}),
        ...(index.updatedAt ? { dateModified: index.updatedAt } : {}),
        publisher: {
          '@type': 'Organization',
          '@id': `${homeUrl}#organization`,
          name: 'Plip',
          url: homeUrl,
        },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Plip', item: homeUrl },
          { '@type': 'ListItem', position: 2, name: isDefaultName ? 'Plugins' : rawName, item: canonicalUrl },
        ],
      },
      {
        '@type': 'ItemList',
        '@id': itemListId,
        name: isDefaultName ? 'Official Plip .plipx Plugins' : `${rawName} Plugins`,
        numberOfItems: jsonLdItems.length,
        itemListElement: jsonLdItems,
      },
      ...extraItemLists,
    ],
  });

  const clientLocales = Object.fromEntries(
    SITE_LOCALES.map(({ code, label }) => {
      const nav = siteCopy(code);
      const page = PLUGIN_PAGE_COPY[code] ?? defaultPage;
      return [
        code,
        {
          label,
          homeAria: nav.homeAria,
          navAria: nav.navAria,
          webReader: nav.webReader,
          plugins: nav.plugins,
          pluginDocs: nav.pluginDocs,
          pluginDocsAria: nav.pluginDocsAria,
          languageAria: nav.languageAria,
          download: nav.download,
          pageTitle: isDefaultName ? page.pageTitle : rawName,
          heroTitle: isDefaultName ? page.heroTitle : rawName,
          lead: customDescription || page.lead,
          metaDescription: customDescription || page.metaDescription,
          copyUrl: page.copyUrl,
          copied: page.copied,
          copyFailed: page.copyFailed,
          officialSourceTitle: isDefaultName ? page.officialSourceTitle : rawName,
          officialSourceDesc: page.officialSourceDesc,
          emptyPlugins: page.emptyPlugins,
          metaId: page.metaId,
          metaVersion: page.metaVersion,
          metaPlatforms: page.metaPlatforms,
          metaCapabilities: page.metaCapabilities,
          metaLanguages: page.metaLanguages,
        },
      ];
    }),
  );

  const clientPayload = serializeInlineJson({
    cookieName: SITE_LANGUAGE_COOKIE,
    defaultLocale: DEFAULT_LOCALE,
    locales: clientLocales,
    sources: sourceI18n,
    plugins: pluginI18n,
  });

  const pluginPageCss = `
button:focus-visible {
  outline: 2px solid var(--ink);
  outline-offset: 3px;
  border-radius: .3rem;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.wordmark {
  text-decoration: none;
}
.wordmark-fallback {
  font-size: 1.05rem;
  font-weight: 730;
  letter-spacing: -.025em;
  color: var(--ink);
}
.masthead nav .nav-current {
  color: var(--ink);
  font-weight: 600;
}

.plugins-page {
  padding-block: clamp(1.75rem, 3.8vw, 3.25rem) clamp(3rem, 6vw, 5rem);
}

.plugins-title-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: .5rem 1rem;
}
.plugins-head h1 {
  font-size: clamp(1.55rem, 1.3rem + .8vw, 1.9rem);
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -.03em;
  color: var(--ink);
}
.plugins-docs-link {
  display: inline-flex;
  align-items: center;
  gap: .28rem;
  color: var(--muted);
  font-size: .84rem;
  font-weight: 500;
  text-decoration: none;
  transition: color .15s ease;
}
.plugins-docs-link:hover {
  color: var(--ink);
}
.plugins-lead {
  margin-top: .4rem;
  color: var(--muted);
  font-size: .88rem;
  line-height: 1.55;
  text-wrap: pretty;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.plugin-source {
  margin-top: 1.85rem;
}
.plugin-source + .plugin-source {
  margin-top: 2.65rem;
  padding-top: 2.25rem;
  border-top: 1px solid var(--hairline);
}
.source-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: .4rem 1rem;
}
.source-head h2 {
  font-size: clamp(1.06rem, .98rem + .3vw, 1.2rem);
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -.02em;
  color: var(--ink);
}
.source-repo-link {
  display: inline-flex;
  align-items: center;
  gap: .32rem;
  color: var(--muted);
  font-size: .8rem;
  font-weight: 500;
  text-decoration: none;
  transition: color .15s ease;
}
.source-repo-link:hover {
  color: var(--ink);
}
.source-repo-link .github-icon {
  display: block;
  flex-shrink: 0;
  opacity: .8;
  transition: opacity .15s ease;
}
.source-repo-link:hover .github-icon {
  opacity: 1;
}
.source-desc {
  margin-top: .32rem;
  color: var(--muted);
  font-size: .84rem;
  line-height: 1.55;
  text-wrap: pretty;
}

.feed {
  margin-top: 1.15rem;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: .5rem .75rem;
}
.plugin-source .feed {
  margin-top: .95rem;
}
.feed-bar {
  flex: 0 1 34rem;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .6rem;
  padding: .28rem .28rem .28rem .9rem;
  border-radius: 999px;
  background: var(--ctrl-fill);
}
.feed-url {
  min-width: 0;
  color: var(--ink-soft);
  font-size: .79rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.btn-copy {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 1.9rem;
  padding: .24rem .82rem;
  border: 0;
  border-radius: 999px;
  background: var(--card);
  color: var(--ink);
  font: 520 .78rem/1.2 inherit;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: var(--elev-ctrl);
  transition: color .14s ease, transform .14s ease, box-shadow .15s ease;
}
.btn-copy:hover {
  background: var(--card);
  color: var(--ink);
  box-shadow: var(--elev-card);
  transform: translateY(-1px);
}
.btn-copy.is-copied {
  background: var(--accent-soft);
  color: var(--accent);
  box-shadow: none;
  transform: none;
}

.plugins-grid {
  margin-top: 1.6rem;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 1rem;
}
.plugin-source .plugins-grid {
  margin-top: 1.25rem;
}
.plugin-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 1.15rem 1.25rem;
  border-radius: 1rem;
  background: var(--card);
  box-shadow: var(--elev-card);
  transition: box-shadow .18s ease, transform .18s ease;
}
.plugin-card:hover {
  box-shadow: var(--elev-menu);
  transform: translateY(-1px);
}
@media (prefers-reduced-motion: reduce) {
  .plugin-card:hover,
  .plugin-download:hover,
  .btn-copy:hover {
    transform: none;
  }
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .75rem;
}
.card-brand {
  display: flex;
  align-items: center;
  gap: .75rem;
  min-width: 0;
}
.plugin-icon-box {
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: .65rem;
  flex: 0 0 2.25rem;
  background: var(--ctrl-fill);
  color: var(--ink);
}
.plugin-icon-mask {
  display: inline-block;
  width: 1.05rem;
  height: 1.05rem;
  background: currentColor;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-size: contain;
  mask-size: contain;
}
.plugin-icon {
  width: 1.05rem;
  height: 1.05rem;
  object-fit: contain;
}
.card-title {
  min-width: 0;
}
.card-title h2,
.card-title h3 {
  margin: 0;
  font-size: .95rem;
  font-weight: 620;
  line-height: 1.3;
  letter-spacing: -.012em;
  color: var(--ink);
}
.card-ver {
  display: block;
  margin-top: .08rem;
  font-size: .74rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.plugin-download {
  flex: 0 0 auto;
  height: 2rem;
  padding: 0 .88rem;
  gap: .38rem;
  border: 0;
  border-radius: 999px;
  background: var(--card);
  color: var(--ink);
  font-size: .8rem;
  font-weight: 520;
  box-shadow: var(--elev-ctrl);
  transition: color .14s ease, transform .14s ease, box-shadow .15s ease;
}
.plugin-download .download-icon,
.plugin-download .download-icon svg {
  width: 14px;
  height: 14px;
}
.plugin-download:hover {
  background: var(--card);
  color: var(--ink);
  box-shadow: var(--elev-card);
  transform: translateY(-1px);
}
.desc {
  margin-top: .8rem;
  color: var(--muted);
  font-size: .84rem;
  line-height: 1.58;
}
.plugin-meta {
  margin-top: .85rem;
  padding-top: .85rem;
  margin-bottom: 0;
  border-top: 1px solid var(--hairline);
  display: grid;
  gap: .36rem;
  font-size: .74rem;
  line-height: 1.45;
}
.plugin-meta-row {
  display: grid;
  grid-template-columns: 5.5rem minmax(0, 1fr);
  align-items: baseline;
  gap: .45rem;
}
.plugin-meta-row dt {
  color: var(--muted);
  opacity: .8;
  font-weight: 500;
}
.plugin-meta-row dd {
  margin: 0;
  color: var(--ink-soft);
  min-width: 0;
}
.meta-code {
  font-size: .72rem;
  color: var(--ink);
}
.platforms {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .28rem;
  color: var(--muted);
  font-size: .74rem;
  opacity: .9;
}
.badge-platform {
  display: inline-flex;
  align-items: center;
}
.badge-platform + .badge-platform::before {
  content: "·";
  margin-right: .28rem;
  opacity: .55;
}
.capabilities {
  display: flex;
  flex-wrap: wrap;
  gap: .28rem;
}
.badge-cap {
  display: inline-flex;
  align-items: center;
  padding: .08rem .45rem;
  border-radius: 999px;
  background: var(--ctrl-fill);
  color: var(--ink-soft);
  font-size: .7rem;
  line-height: 1.35;
}
.plugin-locales {
  margin-top: .65rem;
  padding-top: .55rem;
  border-top: 1px solid var(--hairline);
  font-size: .74rem;
  color: var(--muted);
}
.plugin-locales summary {
  display: inline-flex;
  align-items: center;
  gap: .28rem;
  cursor: pointer;
  list-style: none;
  user-select: none;
  font-weight: 500;
  color: var(--muted);
  transition: color .15s ease;
}
.plugin-locales summary::-webkit-details-marker {
  display: none;
}
.plugin-locales .locales-chevron {
  flex-shrink: 0;
  opacity: .72;
  transition: transform .2s ease, opacity .15s ease;
}
.plugin-locales[open] .locales-chevron {
  transform: rotate(180deg);
  opacity: 1;
}
.plugin-locales summary:hover {
  color: var(--ink);
}
.plugin-locales summary:hover .locales-chevron {
  opacity: 1;
}
@supports selector(::details-content) {
  .plugin-locales {
    interpolate-size: allow-keywords;
  }
  .plugin-locales::details-content {
    block-size: 0;
    opacity: 0;
    overflow: hidden;
    transition: block-size .22s ease, opacity .18s ease, content-visibility .22s allow-discrete;
  }
  .plugin-locales[open]::details-content {
    block-size: auto;
    opacity: 1;
  }
}
.plugin-locales-list {
  margin: .45rem 0 0;
  display: grid;
  gap: .35rem;
}
.plugin-locale-row {
  display: grid;
  grid-template-columns: 4.75rem minmax(0, 1fr);
  gap: .45rem;
  align-items: baseline;
}
.plugin-locale-row dt {
  color: var(--muted);
  opacity: .85;
}
.plugin-locale-row dd {
  margin: 0;
  color: var(--ink-soft);
  line-height: 1.48;
}
.plugin-locale-row strong {
  color: var(--ink);
  font-weight: 600;
}

@media (max-width: 44rem) {
  .plugins-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: .85rem;
  }
}

@media (max-width: 36rem) {
  .plugins-page {
    padding-block: 1.35rem 2.5rem;
  }
  .plugin-source {
    margin-top: 1.4rem;
  }
  .plugin-source + .plugin-source {
    margin-top: 2rem;
    padding-top: 1.75rem;
  }
  .feed-bar {
    flex-basis: 100%;
    padding: .26rem .26rem .26rem .72rem;
  }
  .feed-url {
    font-size: .74rem;
    white-space: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .feed-url::-webkit-scrollbar {
    display: none;
  }
  .plugin-card {
    padding: 1rem 1.05rem;
  }
}
`.trim();

  return `<!doctype html>
<html lang="${DEFAULT_LOCALE}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="${escapeHtml(metaDescription)}">
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#10151f" media="(prefers-color-scheme: dark)">
  <title>${escapeHtml(pageTitle)}</title>
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <link rel="alternate" type="text/plain" href="${escapeHtml(llmsUrl)}" title="LLMs.txt">
  <link rel="alternate" type="text/plain" href="${escapeHtml(llmsFullUrl)}" title="LLMs-Full.txt">
  <link rel="alternate" type="application/json" href="${escapedRegistryUrl}" title="${escapeHtml(registryLinkTitle)}">
  <link rel="icon" href="/plip-logo.png">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Plip">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(metaDescription)}">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:locale" content="zh_CN">
  <meta property="og:locale:alternate" content="zh_TW">
  <meta property="og:locale:alternate" content="en_US">
  <meta property="og:locale:alternate" content="ja_JP">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:type" content="image/webp">
  <meta property="og:image:width" content="1280">
  <meta property="og:image:height" content="800">
  <meta property="og:image:alt" content="${escapeHtml(defaultPage.ogImageAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:creator" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(metaDescription)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <meta name="twitter:image:alt" content="${escapeHtml(defaultPage.ogImageAlt)}">
  <script type="application/ld+json">${structuredData}</script>
  <style>
${OFFICIAL_SITE_CSS}

${pluginPageCss}
  </style>
</head>
<body>
  <header>
    <div class="shell masthead">
      <a class="wordmark" href="/" aria-label="${escapeHtml(defaultNav.homeAria)}" data-i18n-aria="homeAria"><img src="/plip-logo.png" width="68" height="68" alt=""></a>
      <nav aria-label="${escapeHtml(defaultNav.navAria)}" data-i18n-aria="navAria"><a class="web-reader-link" href="/app/" data-i18n="webReader">${escapeHtml(defaultNav.webReader)}<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0 1 12 16.5c-3.162 0-6.133-.815-8.716-2.247m0 0A9.015 9.015 0 0 1 3 12c0-1.605.42-3.113 1.157-4.418"/></svg></a><a class="nav-current" href="/plugins/" aria-current="page" data-i18n="plugins">${escapeHtml(defaultNav.plugins)}<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25ZM13.5 6a2.25 2.25 0 0 1 2.25-2.25H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM13.5 15.75a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25A2.25 2.25 0 0 1 13.5 18v-2.25Z"/></svg></a><a class="nav-github" href="${REPOSITORY_URL}" target="_blank" rel="noopener noreferrer"><svg class="github-icon" viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>GitHub</a><details class="lang-menu"><summary aria-label="${escapeHtml(defaultNav.languageAria)}" data-i18n-aria="languageAria"><span class="lang-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m10.5 21 5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 0 1 6-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 0 1-3.827-5.802"/></svg></span><span class="lang-current">${escapeHtml(currentLang.label)}</span></summary><ul class="lang-list">${langOptions}</ul></details></nav>
    </div>
  </header>
  <main class="shell plugins-page">
    <section class="plugins-head" aria-labelledby="plugins-title">
      <div class="plugins-title-row">
        <h1 id="plugins-title" data-i18n="heroTitle">${escapeHtml(heroTitle)}</h1>
        <a class="plugins-docs-link" href="${escapeHtml(docsPath)}" aria-label="${escapeHtml(defaultNav.pluginDocsAria)}" data-i18n-aria="pluginDocsAria">${BOOK_OPEN_SVG}<span data-i18n="pluginDocs">${escapeHtml(defaultNav.pluginDocs)}</span>${CHEVRON_RIGHT_SVG}</a>
      </div>
      <p class="plugins-lead" data-i18n="lead">${escapeHtml(leadText)}</p>
      ${hasExtraSources ? '' : `<div class="feed">
        <div class="feed-bar">
          <code class="feed-url" id="feed-url-primary">${escapedRegistryUrl}</code>
          <button class="btn-copy copy-btn" type="button" data-copy="${escapedRegistryUrl}" aria-describedby="feed-url-primary">${escapeHtml(defaultPage.copyUrl)}</button>
        </div>
      </div>`}
    </section>
    ${hasExtraSources
      ? `<section class="plugin-source" id="source-official" aria-labelledby="source-official-title">
      <div class="source-head">
        <h2 id="source-official-title" data-i18n="officialSourceTitle">${escapeHtml(isDefaultName ? defaultPage.officialSourceTitle : rawName)}</h2>
      </div>
      <p class="source-desc" data-i18n="officialSourceDesc">${escapeHtml(defaultPage.officialSourceDesc)}</p>
      <div class="feed">
        <div class="feed-bar">
          <code class="feed-url" id="feed-url-official">${escapedRegistryUrl}</code>
          <button class="btn-copy copy-btn" type="button" data-copy="${escapedRegistryUrl}" aria-describedby="feed-url-official">${escapeHtml(defaultPage.copyUrl)}</button>
        </div>
      </div>
      ${pluginCount > 0 ? `<div class="plugins-grid">\n${cards}\n      </div>` : `<p class="download-empty"><span class="pulse-dot" aria-hidden="true"></span><span data-i18n="emptyPlugins">${escapeHtml(defaultPage.emptyPlugins)}</span></p>`}
    </section>
${extraSectionsHtml}`
      : (pluginCount > 0
        ? `<section class="plugins-grid" aria-label="${escapeHtml(defaultNav.plugins)}" data-i18n-aria="plugins">\n${cards}\n    </section>`
        : `<p class="download-empty"><span class="pulse-dot" aria-hidden="true"></span><span data-i18n="emptyPlugins">${escapeHtml(defaultPage.emptyPlugins)}</span></p>`)}
    <span class="sr-only" role="status" aria-live="polite" id="copy-status"></span>
  </main>
  <script>
    (() => {
      const DATA = ${clientPayload};
      const localeCodes = Object.keys(DATA.locales);

      function normalizeLocale(tag) {
        if (typeof tag !== 'string') return null;
        const trimmed = tag.trim();
        if (!trimmed) return null;
        if (DATA.locales[trimmed]) return trimmed;
        try {
          const parsed = new Intl.Locale(trimmed);
          if (parsed.language === 'zh') {
            return parsed.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
          }
          if (parsed.language === 'ja') return 'ja';
          if (parsed.language === 'en') return 'en';
        } catch {
          const lower = trimmed.toLowerCase();
          if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.includes('hant')) return 'zh-TW';
          if (lower.startsWith('zh')) return 'zh-CN';
          if (lower.startsWith('ja')) return 'ja';
          if (lower.startsWith('en')) return 'en';
        }
        return null;
      }

      function readCookie(name) {
        const prefix = name + '=';
        for (const part of document.cookie.split(';')) {
          const trimmed = part.trim();
          if (trimmed.startsWith(prefix)) {
            try { return decodeURIComponent(trimmed.slice(prefix.length)); } catch { return null; }
          }
        }
        return null;
      }

      function writeCookie(locale) {
        try {
          const secure = location.protocol === 'https:' ? '; Secure' : '';
          document.cookie = DATA.cookieName + '=' + encodeURIComponent(locale) + '; Path=/; Max-Age=31536000; SameSite=Lax' + secure;
        } catch {}
      }

      function resolveInitialLocale() {
        try {
          const params = new URLSearchParams(location.search);
          const fromQuery = normalizeLocale(params.get('lang'));
          if (fromQuery) {
            writeCookie(fromQuery);
            return fromQuery;
          }
        } catch {}
        const fromCookie = normalizeLocale(readCookie(DATA.cookieName));
        if (fromCookie) return fromCookie;
        const langs = Array.isArray(navigator.languages) && navigator.languages.length
          ? navigator.languages
          : [navigator.language];
        for (const lang of langs) {
          const resolved = normalizeLocale(lang);
          if (resolved) return resolved;
        }
        return DATA.defaultLocale;
      }

      let activeLocale = DATA.defaultLocale;
      let lastAnnouncement = '';
      const statusRegion = document.getElementById('copy-status');

      function announceCopy(message) {
        if (!statusRegion) return;
        let nextMsg = message;
        if (nextMsg === lastAnnouncement) nextMsg += '\u00A0';
        lastAnnouncement = nextMsg;
        statusRegion.textContent = '';
        requestAnimationFrame(() => {
          statusRegion.textContent = nextMsg;
        });
      }

      function applyLocale(locale, persist) {
        const next = DATA.locales[locale] ? locale : DATA.defaultLocale;
        const copy = DATA.locales[next];
        activeLocale = next;
        document.documentElement.lang = next;
        document.title = copy.pageTitle;
        const metaDesc = document.querySelector('meta[name="description"]');
        if (metaDesc) metaDesc.setAttribute('content', copy.metaDescription || copy.lead);

        document.querySelectorAll('[data-i18n]').forEach((el) => {
          const key = el.getAttribute('data-i18n');
          if (!key || typeof copy[key] !== 'string') return;
          if (el.querySelector('svg')) {
            const textNode = Array.from(el.childNodes).find((node) => node.nodeType === 3);
            if (textNode) { textNode.textContent = copy[key]; return; }
          }
          el.textContent = copy[key];
        });
        document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
          const key = el.getAttribute('data-i18n-aria');
          if (key && typeof copy[key] === 'string') el.setAttribute('aria-label', copy[key]);
        });
        document.querySelectorAll('.copy-btn').forEach((btn) => {
          btn.classList.remove('is-copied');
          btn.textContent = copy.copyUrl;
        });
        document.querySelectorAll('[data-source-id]').forEach((section) => {
          const sourceId = section.getAttribute('data-source-id');
          const meta = sourceId && DATA.sources && DATA.sources[sourceId];
          if (!meta) return;
          const localized = (meta.locales && meta.locales[next]) || {};
          const titleEl = section.querySelector('[data-source-title]');
          if (titleEl) titleEl.textContent = localized.title || meta.title;
          const descEl = section.querySelector('[data-source-desc]');
          if (descEl) descEl.textContent = localized.description || meta.description || '';
        });
        document.querySelectorAll('[data-plugin-id]').forEach((card) => {
          const key = card.id || card.getAttribute('data-plugin-id');
          const meta = key && DATA.plugins[key];
          if (!meta) return;
          const localized = (meta.locales && meta.locales[next]) || {};
          const nameEl = card.querySelector('[data-plugin-name]');
          if (nameEl) nameEl.textContent = localized.name || meta.name;
          const descEl = card.querySelector('[data-plugin-desc]');
          if (descEl) descEl.textContent = localized.description || meta.description || '';
          const dl = card.querySelector('.plugin-download');
          if (dl) {
            const file = dl.getAttribute('download') || '';
            dl.setAttribute('aria-label', copy.download + (file ? ' ' + file : ''));
          }
        });

        const currentLabel = document.querySelector('.lang-current');
        if (currentLabel) currentLabel.textContent = copy.label;
        document.querySelectorAll('.lang-list a[data-lang]').forEach((link) => {
          if (link.getAttribute('data-lang') === next) link.setAttribute('aria-current', 'true');
          else link.removeAttribute('aria-current');
        });
        if (persist) writeCookie(next);
      }

      const wordmarkImg = document.querySelector('.wordmark img');
      if (wordmarkImg) {
        const showFallback = () => {
          if (wordmarkImg.dataset.fallbackApplied) return;
          wordmarkImg.dataset.fallbackApplied = '1';
          wordmarkImg.style.display = 'none';
          const span = document.createElement('span');
          span.className = 'wordmark-fallback';
          span.textContent = 'Plip';
          wordmarkImg.parentElement && wordmarkImg.parentElement.appendChild(span);
        };
        wordmarkImg.addEventListener('error', showFallback);
        if (wordmarkImg.complete && wordmarkImg.naturalWidth === 0) showFallback();
      }

      const langMenu = document.querySelector('.lang-menu');
      document.addEventListener('click', async (event) => {
        const langLink = event.target.closest('.lang-list a[data-lang]');
        if (langLink) {
          event.preventDefault();
          const chosen = langLink.getAttribute('data-lang');
          if (chosen && localeCodes.includes(chosen)) {
            applyLocale(chosen, true);
            try {
              const nextUrl = new URL(location.href);
              nextUrl.searchParams.delete('lang');
              history.replaceState(null, '', nextUrl);
            } catch {}
          }
          if (langMenu) langMenu.removeAttribute('open');
          return;
        }
        if (langMenu && langMenu.hasAttribute('open') && !langMenu.contains(event.target)) {
          langMenu.removeAttribute('open');
        }

        const btn = event.target.closest('.copy-btn');
        if (!btn) return;
        const text = btn.getAttribute('data-copy');
        if (!text) return;
        const copy = DATA.locales[activeLocale] || DATA.locales[DATA.defaultLocale];
        let ok = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch {}
        if (!ok) {
          const prevFocus = document.activeElement;
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            ta.remove();
          } catch {}
          if (prevFocus && typeof prevFocus.focus === 'function') {
            try { prevFocus.focus({ preventScroll: true }); } catch {}
          }
        }
        const statusMsg = ok ? copy.copied : copy.copyFailed;
        btn.classList.toggle('is-copied', ok);
        btn.textContent = statusMsg;
        announceCopy(statusMsg);
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
          btn.classList.remove('is-copied');
          const latest = DATA.locales[activeLocale] || DATA.locales[DATA.defaultLocale];
          btn.textContent = latest.copyUrl;
          if (statusRegion) statusRegion.textContent = '';
        }, 1600);
      });

      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && langMenu && langMenu.hasAttribute('open')) {
          langMenu.removeAttribute('open');
        }
      });

      const initial = resolveInitialLocale();
      if (initial !== DATA.defaultLocale) applyLocale(initial, false);
    })();
  </script>
</body>
</html>
`;
}

/**
 * Pack plugin packages, build `registry.json`, and optionally emit `index.html`.
 */
export function buildPluginSourceBundle({
  baseUrl = DEFAULT_BASE_URL,
  outDir = DEFAULT_OUT_DIR,
  name = DEFAULT_NAME,
  description,
  pluginsRoot = DEFAULT_PLUGINS_ROOT,
  sourceDirs,
  extraSources,
  includeExternalSources,
  clean = true,
  writeHtml = true,
  writeDocs = writeHtml,
  signKey,
  keyId,
} = {}) {
  const normalizedBase = normalizePublicHttpsUrl(baseUrl);
  if (!normalizedBase) {
    throw new Error(`Base URL must be a public https:// URL: ${baseUrl}`);
  }
  const baseWithSlash = normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`;
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });

  const dirs = sourceDirs && sourceDirs.length > 0
    ? sourceDirs.map((dir) => resolve(dir))
    : discoverPluginPackages(pluginsRoot);
  if (dirs.length === 0) {
    throw new Error(`No plugin source-package directories found under ${resolve(pluginsRoot)}`);
  }

  if (clean) {
    for (const file of readdirSync(absOut)) {
      if (file.endsWith('.plipx')) {
        rmSync(join(absOut, file), { force: true });
      }
    }
  }

  const packed = dirs.map((dir) => packPluginDirectory(dir, absOut));
  const index = buildPluginRegistry(absOut, normalizedBase, name, {
    description,
    ...(signKey ? { signKey } : {}),
    ...(keyId ? { keyId } : {}),
  });
  const registryUrl = new URL('registry.json', baseWithSlash).href;

  const resolvedExtraSources = Array.isArray(extraSources)
    ? extraSources
    : (includeExternalSources === false
      ? []
      : (includeExternalSources === true || normalizedBase.replace(/\/+$/, '') === DEFAULT_BASE_URL
        ? loadExternalPluginSources()
        : []));

  let htmlPath = null;
  let docsPages = [];
  if (writeHtml) {
    htmlPath = join(absOut, 'index.html');
    writeFileSync(
      htmlPath,
      renderPluginDirectoryHtml(index, registryUrl, {
        baseUrl: baseWithSlash,
        extraSources: resolvedExtraSources,
      }),
      'utf8',
    );
    if (writeDocs !== false) {
      const builtDocs = buildPluginDocsPages({
        outDir: absOut,
        baseUrl: normalizedBase,
      });
      docsPages = builtDocs.pages;
    }
  }

  return {
    outDir: absOut,
    baseUrl: normalizedBase,
    registryUrl,
    index,
    packed,
    htmlPath,
    docsPages,
    extraSources: resolvedExtraSources,
  };
}

function parseCliArgs(argv) {
  const opts = {
    baseUrl: DEFAULT_BASE_URL,
    outDir: DEFAULT_OUT_DIR,
    name: DEFAULT_NAME,
    description: undefined,
    sourceDirs: [],
    includeExternalSources: undefined,
    syncExternalSources: false,
    writeExternalSnapshots: false,
    clean: true,
    writeHtml: true,
    writeDocs: undefined,
    signKey: undefined,
    keyId: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--base-url') {
      opts.baseUrl = argv[++i] ?? '';
    } else if (arg === '--out') {
      opts.outDir = argv[++i] ?? '';
    } else if (arg === '--name') {
      opts.name = argv[++i] ?? '';
    } else if (arg === '--description') {
      opts.description = argv[++i] ?? '';
    } else if (arg === '--source') {
      const val = argv[++i];
      if (val) opts.sourceDirs.push(val);
    } else if (arg === '--sign-key') {
      opts.signKey = argv[++i] ?? '';
    } else if (arg === '--key-id') {
      opts.keyId = argv[++i] ?? '';
    } else if (arg === '--sync-external-sources') {
      opts.syncExternalSources = true;
    } else if (arg === '--write-external-snapshots') {
      opts.syncExternalSources = true;
      opts.writeExternalSnapshots = true;
    } else if (arg === '--no-external-sources') {
      opts.includeExternalSources = false;
    } else if (arg === '--no-clean') {
      opts.clean = false;
    } else if (arg === '--no-html') {
      opts.writeHtml = false;
    } else if (arg === '--no-docs') {
      opts.writeDocs = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage:
  node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs [options]

Options:
  --base-url <url>            Public HTTPS base URL (default: ${DEFAULT_BASE_URL})
  --out <dir>                 Output directory (default: packages/plugins)
  --name <title>              Registry display name (default: ${DEFAULT_NAME})
  --description <text>        Optional registry description
  --source <dir>              Explicit plugin source-package directory (repeatable)
  --sign-key <pem|path>       Ed25519 private key PEM or path to sign registry entries
  --key-id <id>               Optional signing keyId (defaults to key fingerprint)
  --sync-external-sources     Refresh external plugin source snapshots from HTTPS before rendering HTML
  --write-external-snapshots  Sync and persist refreshed snapshots to scripts/external-plugin-sources.json
  --no-external-sources       Omit external/community plugin sources from rendered index.html
  --no-clean                  Keep existing .plipx files in output directory
  --no-html                   Skip generating static index.html
  --no-docs                   Skip generating static docs/ HTML pages
`);
      process.exit(0);
    }
    if (!opts.signKey && !process.env.PLIP_PLUGIN_SIGNING_KEY && !process.env.PLIP_PLUGIN_SIGNING_KEY_FILE) {
      const defaultKeyPath = join(homedir(), '.tauri', 'plip-plugin-signing.pem');
      if (existsSync(defaultKeyPath)) {
        opts.signKey = defaultKeyPath;
        if (!opts.keyId && !process.env.PLIP_PLUGIN_SIGNING_KEY_ID) {
          const defaultKeyIdPath = join(homedir(), '.tauri', 'plip-plugin-signing.key-id');
          if (existsSync(defaultKeyIdPath)) {
            const loadedId = readFileSync(defaultKeyIdPath, 'utf8').trim();
            if (loadedId) opts.keyId = loadedId;
          }
        }
      }
    }
    let extraSources;
    if (opts.syncExternalSources && opts.includeExternalSources !== false && opts.writeHtml) {
      const configured = loadExternalPluginSources();
      extraSources = await syncExternalPluginSources(configured, {
        writeBackPath: opts.writeExternalSnapshots ? DEFAULT_EXTERNAL_SOURCES_PATH : undefined,
      });
    }
    const result = buildPluginSourceBundle({ ...opts, ...(extraSources ? { extraSources } : {}) });
    for (const item of result.packed) {
      console.log(`Packed ${item.fileName} (${item.bytes.byteLength} bytes, sha256=${item.sha256})`);
    }
    console.log(`Generated ${join(result.outDir, 'registry.json')} (${result.index.plugins.length} plugins)`);
    console.log(`Registry URL: ${result.registryUrl}`);
    if (result.htmlPath) {
      const extraPluginCount = result.extraSources.reduce((sum, src) => sum + (src.snapshot?.plugins?.length ?? 0), 0);
      console.log(`Generated ${result.htmlPath}${result.extraSources.length ? ` (+${result.extraSources.length} external source, ${extraPluginCount} plugins)` : ''}`);
    }
    if (result.docsPages?.length) {
      console.log(`Generated ${result.docsPages.length} plugin docs pages under ${join(result.outDir, 'docs')}`);
    }
  })().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
