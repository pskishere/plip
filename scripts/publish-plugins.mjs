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
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packPluginDirectory } from './pack-plipx.mjs';
import { buildPluginRegistry } from './build-plugin-registry.mjs';
import {
  isMonochromeSvgIconDataUrl,
  normalizePublicHttpsUrl,
} from '../src/core/plugins/pluginRegistry.ts';

const DEFAULT_PLUGINS_ROOT = resolve('src/plugins');
const DEFAULT_OUT_DIR = resolve('packages/plugins');
const DEFAULT_BASE_URL = 'https://plip.ycheung.cn/plugins';
const DEFAULT_NAME = 'Plip Plugins';

const CAPABILITY_LABELS = {
  'book-search': '书源搜索 / Book Search',
  'book-download': '书籍下载 / Download',
  'media-resolve': '媒体解析 / Media',
  'media-collection': '合集订阅 / Collection',
  'media-subtitles': '字幕 / Subtitles',
  'dictionary-lookup': '划词词典 / Dictionary',
  'export-target': '笔记导出 / Notes Export',
  'notes-center': '笔记中心 / Notes',
  'reader-drawer': '阅读抽屉 / Reader Drawer',
  'agent-tools': 'AI 笔记工具 / Agent Tools',
  'ai-assistant': 'AI 对话 / AI Assistant',
  'rag-knowledge': '知识库 / Knowledge Base',
};

const PLATFORM_LABELS = {
  desktop: 'Desktop',
  android: 'Android',
  ios: 'iOS',
  web: 'Web',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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
 * Render a zero-dependency static HTML directory page for a plugin source.
 */
export function renderPluginDirectoryHtml(index, registryUrl) {
  const title = escapeHtml(index.name || DEFAULT_NAME);
  const description = index.description
    ? `<p class="lead">${escapeHtml(index.description)}</p>`
    : '<p class="lead">复制下方插件源地址粘贴到 Plip「设置 → 插件 → 插件源」，或直接下载 <code>.plipx</code> 安装包。</p>';
  const updatedText = index.updatedAt ? escapeHtml(index.updatedAt) : '';
  const escapedRegistryUrl = escapeHtml(registryUrl);

  const cards = index.plugins
    .map((plugin) => {
      const zhName = plugin.locales?.['zh-CN']?.name;
      const displayName = zhName && zhName !== plugin.name ? `${zhName} (${plugin.name})` : plugin.name;
      const desc = plugin.locales?.['zh-CN']?.description ?? plugin.description ?? '';
      const caps = plugin.capabilities
        .map((cap) => `<span class="badge">${escapeHtml(CAPABILITY_LABELS[cap] ?? cap)}</span>`)
        .join('');
      const platforms = (plugin.platforms ?? [])
        .map((platform) => `<span class="badge badge-platform">${escapeHtml(PLATFORM_LABELS[platform] ?? platform)}</span>`)
        .join('');
      const fileName = `${plugin.id}-${plugin.version}.plipx`;
      const isSvgIcon = isMonochromeSvgIconDataUrl(plugin.icon);
      const iconHtml = plugin.icon
        ? isSvgIcon
          ? `<span class="plugin-icon-box" aria-hidden="true"><span class="plugin-icon-mask" style="-webkit-mask-image:url('${escapeHtml(plugin.icon)}');mask-image:url('${escapeHtml(plugin.icon)}')"></span></span>`
          : `<span class="plugin-icon-box" aria-hidden="true"><img class="plugin-icon" src="${escapeHtml(plugin.icon)}" alt="" width="18" height="18" /></span>`
        : '';
      return `      <article class="card">
        <div class="card-head">
          <div class="card-brand">
            ${iconHtml}
            <div>
              <h2>${escapeHtml(displayName)}</h2>
              <div class="meta"><code>${escapeHtml(plugin.id)}</code> · v${escapeHtml(plugin.version)}${plugin.minAppVersion ? ` · Plip ≥ ${escapeHtml(plugin.minAppVersion)}` : ''} · ${escapeHtml(formatBytes(plugin.sizeBytes))}</div>
            </div>
          </div>
          <a class="btn primary" href="${escapeHtml(plugin.downloadUrl)}" download="${escapeHtml(fileName)}">下载 .plipx</a>
        </div>
        ${desc ? `<p class="desc">${escapeHtml(desc)}</p>` : ''}
        <div class="badges">${caps}${platforms}</div>
        <div class="checksum">
          <span class="label">SHA-256</span>
          <code>${escapeHtml(plugin.sha256)}</code>
          <button class="btn subtle copy-btn" type="button" data-copy="${escapeHtml(plugin.sha256)}">复制</button>
        </div>
      </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${title}</title>
  <style>
    :root {
      --bg: #f8f7f4;
      --surface: #ffffff;
      --text: #1c1b18;
      --muted: #64615a;
      --border: #e5e1d8;
      --accent: #1d4ed8;
      --accent-text: #ffffff;
      --code-bg: #f1efe9;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #141413;
        --surface: #1e1e1c;
        --text: #f3f1ec;
        --muted: #a39f95;
        --border: #2e2d29;
        --accent: #3b82f6;
        --accent-text: #ffffff;
        --code-bg: #262522;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 16px 64px;
      font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    main { max-width: 780px; margin: 0 auto; }
    header { margin-bottom: 24px; }
    h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -0.02em; }
    h2 { margin: 0 0 4px; font-size: 17px; }
    .lead { margin: 0; color: var(--muted); }
    .feed-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      margin: 20px 0 28px;
    }
    .feed-label { font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.04em; }
    .feed-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .feed-url {
      flex: 1 1 280px;
      padding: 9px 12px;
      border-radius: 9px;
      background: var(--code-bg);
      font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      word-break: break-all;
      border: 1px solid var(--border);
    }
    .steps { margin: 12px 0 0; padding-left: 18px; font-size: 13px; color: var(--muted); }
    .grid { display: grid; gap: 14px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px 18px;
    }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
    .card-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .plugin-icon-box {
      display: grid;
      place-items: center;
      width: 36px;
      height: 36px;
      border-radius: 9px;
      flex: 0 0 36px;
      background: color-mix(in srgb, var(--accent) 12%, transparent);
      color: var(--accent);
    }
    .plugin-icon-mask {
      display: inline-block;
      width: 18px;
      height: 18px;
      background: currentColor;
      -webkit-mask-repeat: no-repeat;
      mask-repeat: no-repeat;
      -webkit-mask-position: center;
      mask-position: center;
      -webkit-mask-size: contain;
      mask-size: contain;
    }
    .plugin-icon {
      width: 18px;
      height: 18px;
      object-fit: contain;
    }
    .meta { font-size: 13px; color: var(--muted); }
    .desc { margin: 10px 0 12px; font-size: 14px; }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
    .badge {
      display: inline-block;
      padding: 2px 9px;
      border-radius: 999px;
      background: var(--code-bg);
      border: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .badge-platform {
      color: var(--text);
      font-weight: 500;
    }
    .checksum {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      padding-top: 10px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .checksum code {
      flex: 1 1 260px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      word-break: break-all;
      background: var(--code-bg);
      padding: 4px 8px;
      border-radius: 6px;
      color: var(--text);
    }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 14px;
      border-radius: 9px;
      font: 500 13px/1.2 inherit;
      text-decoration: none;
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      white-space: nowrap;
    }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
    .btn.subtle { padding: 4px 10px; font-size: 12px; }
    footer { margin-top: 28px; font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${title}</h1>
      ${description}
    </header>
    <section class="feed-box">
      <div class="feed-label">插件源索引地址 · Registry URL</div>
      <div class="feed-row">
        <div class="feed-url">${escapedRegistryUrl}</div>
        <button class="btn primary copy-btn" type="button" data-copy="${escapedRegistryUrl}">复制地址</button>
        <a class="btn" href="./registry.json">查看 JSON</a>
      </div>
      <ol class="steps">
        <li>打开 Plip → <strong>设置 → 插件</strong></li>
        <li>在「插件源（registry.json）」中粘贴上方地址并添加</li>
        <li>选择需要的插件，核对权限与 SHA-256 后确认安装</li>
      </ol>
    </section>
    <section class="grid">
${cards}
    </section>
    <footer>
      <span>共 ${index.plugins.length} 个插件包</span>
      ${updatedText ? `<span>更新于 ${updatedText}</span>` : ''}
    </footer>
  </main>
  <script>
    document.addEventListener('click', async (event) => {
      const btn = event.target.closest('.copy-btn');
      if (!btn) return;
      const text = btn.getAttribute('data-copy');
      if (!text) return;
      const prev = btn.textContent;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = '已复制';
      } catch {
        btn.textContent = '复制失败';
      }
      setTimeout(() => { btn.textContent = prev; }, 1600);
    });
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
  clean = true,
  writeHtml = true,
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

  let htmlPath = null;
  if (writeHtml) {
    htmlPath = join(absOut, 'index.html');
    writeFileSync(htmlPath, renderPluginDirectoryHtml(index, registryUrl), 'utf8');
  }

  return {
    outDir: absOut,
    baseUrl: normalizedBase,
    registryUrl,
    index,
    packed,
    htmlPath,
  };
}

function parseCliArgs(argv) {
  const opts = {
    baseUrl: DEFAULT_BASE_URL,
    outDir: DEFAULT_OUT_DIR,
    name: DEFAULT_NAME,
    description: undefined,
    sourceDirs: [],
    clean: true,
    writeHtml: true,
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
    } else if (arg === '--no-clean') {
      opts.clean = false;
    } else if (arg === '--no-html') {
      opts.writeHtml = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage:
  node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs [options]

Options:
  --base-url <url>       Public HTTPS base URL (default: ${DEFAULT_BASE_URL})
  --out <dir>            Output directory (default: packages/plugins)
  --name <title>         Registry display name (default: ${DEFAULT_NAME})
  --description <text>   Optional registry description
  --source <dir>         Explicit plugin source-package directory (repeatable)
  --sign-key <pem|path>  Ed25519 private key PEM or path to sign registry entries
  --key-id <id>          Optional signing keyId (defaults to key fingerprint)
  --no-clean             Keep existing .plipx files in output directory
  --no-html              Skip generating static index.html
`);
      process.exit(0);
    }
    const result = buildPluginSourceBundle(opts);
    for (const item of result.packed) {
      console.log(`Packed ${item.fileName} (${item.bytes.byteLength} bytes, sha256=${item.sha256})`);
    }
    console.log(`Generated ${join(result.outDir, 'registry.json')} (${result.index.plugins.length} plugins)`);
    console.log(`Registry URL: ${result.registryUrl}`);
    if (result.htmlPath) {
      console.log(`Generated ${result.htmlPath}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
