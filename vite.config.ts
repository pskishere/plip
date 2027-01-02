import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { zipSync } from 'fflate';

import { MAGPIE_CHAT_DEFAULTS } from './src/types/book.ts';
import { edgeTtsApi } from './server/edge-tts.mjs';
import { translationModelsApi } from './server/translation-models.mjs';
import { webPageDevProxy } from './server/webpage-dev-proxy.mjs';
import { pluginProxyApi } from './server/plugin-proxy.mjs';
import { webdavProxyApi } from './server/webdav-proxy.mjs';
import { buildFeaturePlugin } from './scripts/build-feature-plugins.mjs';
import { fileURLToPath } from 'node:url';

// Deferred modules that must be precached by the Service Worker so core views,
// local reader notes, and first-time offline book imports work without hitting
// the network.
//
// Reader/notes chunks included:
// - `/src/plugins/notes/readerDrawers.tsx`: lazy `reader.drawer` entry for the
//   local Notes panel (`ReaderNotesDrawer`) and Thought overlay (`ThoughtDrawer`),
//   required so pressing `N` or editing thoughts works offline on a fresh SW.
//
// Book import chunks included (and their transitive static JS/CSS dependencies):
// - `/src/lib/parsers/index.ts`: dynamic parser entry (`import('./lib/parsers')`
//   in App.tsx) and parser registry; without this chunk, first-time offline
//   imports fail even when individual format parsers are precached.
// - `/src/lib/parsers/{epub,markdown,txt}Parser.ts`: core ebook/text parsers.
// - `/src/lib/parsers/documentBookParser.ts`: HTML/ODT parser (heavy optional
//   decoders like mammoth, rtf.js, and foliate-js remain dynamic imports and
//   are not pulled into precache).
// - `/src/lib/parsers/imageBookParser.ts`: CBZ comic parser via pure-JS
//   zipArchive (heavy optional djvu-rs WASM and libarchive.wasm remain lazy).
// - `/src/lib/parsers/{mediaParser,subtitleParser}.ts`: local audio/video and
//   sidecar subtitle (.srt/.vtt/.ass) import modules.
// - `/src/lib/storage/parseStoredOriginal.ts`: parses already-synced original
//   files on demand when opening a book offline.
//
// Intentionally excluded from precache to avoid multi-MB install bloat:
// - `/src/lib/parsers/pdfParser.ts` (pulls pdfjs-dist / pdfWorker chunks and
//   cmaps/iccs/standard_fonts/WASM), mammoth, rtf.js, foliate-js, djvu-rs WASM,
//   libarchive.wasm, and translation-engine WASM.
export const OFFLINE_PRECACHE_MODULES = [
  '/src/components/bookshelf/ExternalBookSourcePage.tsx',
  '/src/plugins/ai/components/PlipAgentDrawer.tsx',
  '/src/plugins/notes/components/NotesCenterView.tsx',
  '/src/plugins/notes/readerDrawers.tsx',
  '/src/components/profile/ProfileStatsView.tsx',
  '/src/components/profile/WebAppPwaCard.tsx',
  '/src/components/reader/ReaderView.tsx',
  '/src/lib/parsers/index.ts',
  '/src/lib/parsers/epubParser.ts',
  '/src/lib/parsers/markdownParser.ts',
  '/src/lib/parsers/txtParser.ts',
  '/src/lib/parsers/documentBookParser.ts',
  '/src/lib/parsers/imageBookParser.ts',
  '/src/lib/parsers/mediaParser.ts',
  '/src/lib/parsers/subtitleParser.ts',
  '/src/lib/storage/parseStoredOriginal.ts',
] as const;

export interface OfflineBundleChunk {
  type: 'chunk';
  fileName: string;
  isEntry?: boolean;
  imports?: readonly string[];
  modules: Record<string, unknown>;
  viteMetadata?: { importedCss?: Iterable<string> };
}

export interface OfflineBundleAsset {
  type: 'asset';
  fileName: string;
}

export type OfflineBundleEntry = OfflineBundleChunk | OfflineBundleAsset;

/**
 * Collect the bundle files to precache in `sw.js`: entry chunks, stylesheets,
 * paper textures, every chunk containing an `offlineModules` entry, and all of
 * their transitive static chunk & CSS dependencies. Dynamic imports are NOT
 * traversed so heavy optional decoders (PDF, WASM, DOCX/RTF/MOBI) stay lazy.
 */
export function collectOfflinePrecacheFiles(
  bundle: Record<string, OfflineBundleEntry>,
  offlineModules: readonly string[] = OFFLINE_PRECACHE_MODULES,
): { files: string[]; missingModules: string[] } {
  const files = new Set<string>();
  const include = (fileName: string) => {
    if (files.has(fileName) || !bundle[fileName]) return;
    files.add(fileName);
    const item = bundle[fileName];
    if (item.type === 'chunk') {
      item.imports?.forEach(include);
      if (item.viteMetadata?.importedCss) {
        for (const cssFile of item.viteMetadata.importedCss) {
          include(cssFile);
        }
      }
    }
  };

  const matchedModules = new Set<string>();
  for (const item of Object.values(bundle)) {
    if (item.type === 'asset') {
      if (
        item.fileName.endsWith('.css')
        || (item.fileName.startsWith('assets/paper-texture-') && item.fileName.endsWith('.webp'))
      ) {
        include(item.fileName);
      }
      continue;
    }
    if (item.isEntry) include(item.fileName);
    const modules = Object.keys(item.modules).map((id) => id.replaceAll('\\', '/'));
    for (const module of offlineModules) {
      if (!modules.some((id) => id.endsWith(module))) continue;
      include(item.fileName);
      matchedModules.add(module);
    }
  }

  const missingModules = offlineModules.filter((module) => !matchedModules.has(module));
  return { files: [...files].sort(), missingModules };
}

const translationAssets = Object.fromEntries([
  'translator-worker.js', 'bergamot-translator-worker.js', 'bergamot-translator-worker.wasm',
].map(name => [`translation-engine/0.4.9/${name}`, new URL(`./node_modules/@browsermt/bergamot-translator/worker/${name}`, import.meta.url)]));

const defaultFeaturePlugins = [
  { name: 'notes', id: 'plip.notes', assetPath: 'default-plugins/plip.notes.plipx' },
  { name: 'ai', id: 'plip.ai', assetPath: 'default-plugins/plip.ai.plipx' },
] as const;

// Local wall-clock midnight keeps fflate's DOS ZIP headers byte-identical across timezones.
const FIXED_PLUGIN_MTIME = new Date(2025, 0, 1, 0, 0, 0);

function readAppVersionMeta(): { version: string; build: string } {
  const confPath = fileURLToPath(new URL('./src-tauri/tauri.conf.json', import.meta.url));
  let version = '';
  let build = '';
  if (existsSync(confPath)) {
    try {
      const parsed = JSON.parse(readFileSync(confPath, 'utf8')) as {
        version?: unknown;
        bundle?: { iOS?: { bundleVersion?: unknown } };
      };
      if (typeof parsed.version === 'string') version = parsed.version.trim();
      if (typeof parsed.bundle?.iOS?.bundleVersion === 'string') {
        build = parsed.bundle.iOS.bundleVersion.trim();
      }
    } catch {
      // Ignore malformed tauri.conf.json while editing.
    }
  }
  const envBuild = process.env.PLIP_UPDATE_BUILD?.trim();
  if (envBuild && /^[1-9]\d{0,8}$/.test(envBuild)) {
    build = envBuild;
  }
  return { version, build };
}

function readDefaultPluginVersions(): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const target of defaultFeaturePlugins) {
    const manifestPath = fileURLToPath(
      new URL(`./src/plugins/${target.name}/source-package/manifest.json`, import.meta.url),
    );
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        versions[target.id] = parsed.version.trim();
      }
    } catch {
      // Ignore malformed manifest while editing.
    }
  }
  return versions;
}

function newestPluginSourceMtimeMs(dir: string, outIndexFile: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.test.mjs')) continue;
    const full = join(dir, entry.name);
    if (full === outIndexFile) continue;
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestPluginSourceMtimeMs(full, outIndexFile));
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

function isFeaturePluginStale(pluginDir: string, outIndexFile: string): boolean {
  if (!existsSync(outIndexFile)) return true;
  const outMtime = statSync(outIndexFile).mtimeMs;
  if (newestPluginSourceMtimeMs(pluginDir, outIndexFile) > outMtime) return true;
  // Auto-heal bundles previously compiled with dev-only `jsxDEV` calls.
  if (/\bjsxDEV\b|react\/jsx-dev-runtime/.test(readFileSync(outIndexFile, 'utf8'))) return true;
  return false;
}

async function packDefaultFeaturePlugin(name: 'notes' | 'ai', rebuild: boolean): Promise<Uint8Array> {
  const pluginDir = fileURLToPath(new URL(`./src/plugins/${name}`, import.meta.url));
  const entryPath = join(pluginDir, 'packageEntry.tsx');
  const outDir = join(pluginDir, 'source-package');
  const outIndexFile = join(outDir, 'index.js');
  if (rebuild || isFeaturePluginStale(pluginDir, outIndexFile)) {
    await buildFeaturePlugin({ name, pluginDir, entryPath, outDir });
  }
  const files: Record<string, Uint8Array> = {};
  for (const fileName of readdirSync(outDir).sort()) {
    if (fileName.startsWith('.') || fileName.endsWith('.test.mjs')) continue;
    files[fileName] = new Uint8Array(readFileSync(join(outDir, fileName)));
  }
  return zipSync(files, { level: 6, mtime: FIXED_PLUGIN_MTIME });
}

export default defineConfig(({ mode }) => {
  const appMeta = readAppVersionMeta();
  const einkBuild = process.env.PLIP_EINK_BUILD === '1';
  return {
  base: './',
  define: {
    __PLIP_APP_VERSION__: JSON.stringify(appMeta.version),
    __PLIP_APP_BUILD__: JSON.stringify(appMeta.build),
    __PLIP_DEFAULT_PLUGIN_VERSIONS__: JSON.stringify(readDefaultPluginVersions()),
    __PLIP_EINK_BUILD__: JSON.stringify(einkBuild),
  },
  plugins: [react(), tailwindcss(), ...(einkBuild ? [{
    name: 'eink-html-bootstrap',
    transformIndexHtml(html: string) {
      const bootScript = `<script>(function(){var r=document.documentElement;r.dataset.eink='on';function showErr(m){var box=document.getElementById('plip-eink-diag');if(!box){box=document.createElement('div');box.id='plip-eink-diag';box.style.cssText='position:fixed;inset:0;z-index:99999;background:#fff;color:#000;padding:20px;font:14px/1.6 sans-serif;overflow:auto;white-space:pre-wrap;border:2px solid #000';document.body.appendChild(box);}var ua=navigator.userAgent||'';var ch=(ua.match(/Chrome\\/([0-9.]+)/)||[])[1]||'unknown';box.textContent='Plip E-Ink Startup Diagnostic\\nWebView Chrome: '+ch+'\\nUA: '+ua+'\\n\\n'+m;}window.addEventListener('error',function(e){if(!document.getElementById('root')||!document.getElementById('root').childNodes.length){showErr((e&&e.message)||String(e));}});window.addEventListener('unhandledrejection',function(e){if(!document.getElementById('root')||!document.getElementById('root').childNodes.length){showErr((e&&e.reason&&(e.reason.stack||e.reason.message))||String(e&&e.reason));}});setTimeout(function(){var rt=document.getElementById('root');if(rt&&rt.childNodes.length===0&&!document.getElementById('plip-eink-diag')){showErr('App did not mount within 8s. System WebView may be too old for ES modules / CSS.');}},8000);})();</script>`;
      return html
        .replace('<html lang="zh-CN">', '<html lang="zh-CN" data-eink="on">')
        .replace('<div id="root"></div>', `<div id="root"></div>\n    ${bootScript}`);
    },
  }] : []), {
    // Mermaid bundles a ~1.4 MB elkjs layout engine only used when diagrams explicitly request
    // `layout: elk`; omitting its loader lets Mermaid's own fallback use Dagre while shrinking dist/.
    name: 'mermaid-trim-elk',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').includes('/mermaid/dist/chunks/')) return null;
      if (!code.includes('...elkLayoutLoaders()')) return null;
      return { code: code.replaceAll('...elkLayoutLoaders()', ''), map: null };
    },
  }, {
    name: 'book-decoder-resources',
    apply: 'build',
    generateBundle() {
      // PDF.js looks up decoders and font resources by their original names.
      for (const folder of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) {
        const directory = new URL(`./node_modules/pdfjs-dist/${folder}/`, import.meta.url);
        for (const name of readdirSync(directory)) {
          this.emitFile({
            type: 'asset',
            fileName: `pdfjs/${folder}/${name}`,
            source: readFileSync(new URL(name, directory)),
          });
        }
      }
      for (const name of ['worker-bundle.js', 'libarchive.wasm']) {
        this.emitFile({
          type: 'asset',
          fileName: `book-decoders/archive/${name}`,
          source: readFileSync(new URL(`./node_modules/libarchive.js/dist/${name}`, import.meta.url)),
        });
      }
    },
  }, {
    name: 'local-translation-engine',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url?.split('?')[0] ?? '').slice(1);
        if (!Object.hasOwn(translationAssets, path)) return next();
        res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8');
        res.end(readFileSync(translationAssets[path]));
      });
    },
    generateBundle() {
      // The classic worker loads both its Emscripten script and wasm by their relative names.
      for (const [fileName, source] of Object.entries(translationAssets)) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(source) });
      }
    },
  }, ...(mode === 'app-store' || mode === 'web' || process.env.PLIP_WEB_ONLY === '1' ? [] : [{
    name: 'default-feature-plugins',
    configureServer(server) {
      const cache = new Map<string, Promise<Uint8Array>>();
      const buildingIds = new Set<string>();
      const selfWrittenMtimes = new Map<string, number>();
      const pluginDirs = defaultFeaturePlugins.map((plugin) => ({
        ...plugin,
        dir: fileURLToPath(new URL(`./src/plugins/${plugin.name}`, import.meta.url)),
        outIndexFile: fileURLToPath(
          new URL(`./src/plugins/${plugin.name}/source-package/index.js`, import.meta.url),
        ),
      }));
      const notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const invalidateIfMatched = (changedPath: string) => {
        for (const plugin of pluginDirs) {
          if (changedPath === plugin.outIndexFile) {
            if (buildingIds.has(plugin.id)) continue;
            const currentMtime = existsSync(changedPath) ? statSync(changedPath).mtimeMs : -1;
            if (currentMtime > 0 && selfWrittenMtimes.get(plugin.id) === currentMtime) {
              continue;
            }
          }
          if (changedPath.startsWith(`${plugin.dir}/`)) {
            cache.delete(plugin.id);
            const prev = notifyTimers.get(plugin.id);
            if (prev) clearTimeout(prev);
            notifyTimers.set(
              plugin.id,
              setTimeout(() => {
                notifyTimers.delete(plugin.id);
                server.ws.send({
                  type: 'custom',
                  event: 'plip:feature-plugin-changed',
                  data: { id: plugin.id },
                });
              }, 120),
            );
          }
        }
      };
      server.watcher.on('change', invalidateIfMatched);
      server.watcher.on('add', invalidateIfMatched);
      server.watcher.on('unlink', invalidateIfMatched);
      server.middlewares.use((req, res, next) => {
        const path = (req.url?.split('?')[0] ?? '').slice(1);
        const target = defaultFeaturePlugins.find(plugin => plugin.assetPath === path);
        if (!target) return next();
        let pending = cache.get(target.id);
        if (!pending) {
          const outIndexFile = pluginDirs.find((plugin) => plugin.id === target.id)?.outIndexFile;
          buildingIds.add(target.id);
          pending = packDefaultFeaturePlugin(target.name, false).catch((error) => {
            cache.delete(target.id);
            throw error;
          }).finally(() => {
            if (outIndexFile && existsSync(outIndexFile)) {
              selfWrittenMtimes.set(target.id, statSync(outIndexFile).mtimeMs);
            }
            buildingIds.delete(target.id);
          });
          cache.set(target.id, pending);
        }
        void pending.then((bytes) => {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Cache-Control', 'no-store');
          res.end(Buffer.from(bytes));
        }, (error) => {
          next(error);
        });
      });
    },
    async generateBundle() {
      const built = await Promise.all(
        defaultFeaturePlugins.map(async (target) => ({
          assetPath: target.assetPath,
          bytes: await packDefaultFeaturePlugin(target.name, true),
        })),
      );
      for (const { assetPath, bytes } of built) {
        this.emitFile({ type: 'asset', fileName: assetPath, source: bytes });
      }
    },
  }]), {
    name: 'offline-app',
    apply: 'build',
    generateBundle(_, bundle) {
      const precacheModules = mode === 'app-store'
        ? OFFLINE_PRECACHE_MODULES.filter(
            (module) => module !== '/src/components/bookshelf/ExternalBookSourcePage.tsx',
          )
        : OFFLINE_PRECACHE_MODULES;
      const { files, missingModules } = collectOfflinePrecacheFiles(bundle, precacheModules);
      if (missingModules.length) this.error(`Missing offline modules: ${missingModules.join(', ')}`);

      const assets = JSON.stringify(files.map(file => `./${file}`));
      const worker = readFileSync(new URL('./src/service-worker.js', import.meta.url), 'utf8');
      const buildHash = createHash('sha256').update(assets).update(worker);
      const indexAsset = bundle['index.html'];
      if (indexAsset?.type === 'asset') {
        buildHash.update(indexAsset.source);
      }
      const publicDir = new URL('./public/', import.meta.url);
      const publicFiles = readdirSync(publicDir, { withFileTypes: true })
        .filter(file => file.isFile()).map(file => file.name).sort();
      for (const name of publicFiles) {
        buildHash.update(name).update(readFileSync(new URL(encodeURIComponent(name), publicDir)));
      }
      // Include non-hashed decoder & translation engine package versions so upgrading
      // pdfjs-dist / libarchive.js / bergamot-translator always rotates the SW cache.
      const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      for (const dep of ['pdfjs-dist', 'libarchive.js', '@browsermt/bergamot-translator']) {
        buildHash.update(dep).update(pkg.dependencies?.[dep] ?? '');
      }
      const buildId = buildHash.digest('hex').slice(0, 16);
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `const BUILD_ID = "${buildId}";\nconst BUILD_ASSETS = ${assets};\n${worker}`,
      });
    },
  }, {
    name: 'plip-dev-api',
    configureServer(server) {
      const devPackagesDir = fileURLToPath(new URL('./packages/plugins', import.meta.url));
      server.middlewares.use((req, res, next) => edgeTtsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => translationModelsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => pluginProxyApi(req, res, next, { basePath: '', devPackagesDir }));
      server.middlewares.use((req, res, next) => {
        void webdavProxyApi(req, res, next, { basePath: '', allowPrivateHosts: true });
      });
    },
    configurePreviewServer(server) {
      const devPackagesDir = fileURLToPath(new URL('./packages/plugins', import.meta.url));
      server.middlewares.use((req, res, next) => edgeTtsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => translationModelsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => pluginProxyApi(req, res, next, { basePath: '', devPackagesDir }));
      server.middlewares.use((req, res, next) => {
        void webdavProxyApi(req, res, next, { basePath: '', allowPrivateHosts: true });
      });
    },
  }, webPageDevProxy()],
  server: {
    port: 5173,
    host: true,
    watch: {
      // The Rust build writes into `src-tauri/target`, and the Android
      // project fills `src-tauri/gen` with gigabytes of Gradle output.
      // Watching those directories makes the dev app reload for every
      // artifact a build produces, and the locked files crash the watcher.
      ignored: [
        '**/src-tauri/target/**',
        '**/src-tauri/gen/**',
        '**/src-tauri/android-*/android/build/**',
        '**/src-tauri/android-*/android/.tauri/**',
        '**/dist/**',
        '**/dist-android/**',
        '**/dist-app-store/**',
        '**/dist-extension/**',
        '**/packages/**',
        '**/scratchpad/**',
      ],
    },
    proxy: {
      '^/api/magpie/v1/(models|chat/completions)$': {
        target: new URL(MAGPIE_CHAT_DEFAULTS.baseUrl).origin,
        changeOrigin: true,
        rewrite: path => path.slice('/api/magpie'.length),
        bypass(req) {
          const host = req.headers.host ?? '';
          const origin = req.headers.origin;
          const localClient = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
          const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
          const sameOrigin = !origin || origin === `http://${host}` || origin === `https://${host}`;
          const method = req.url === '/api/magpie/v1/models' ? 'GET' : 'POST';
          if (!localClient || !localHost || !sameOrigin || req.method !== method ||
              req.headers['x-plip-magpie'] !== '1') return false;
          delete req.headers.cookie;
          delete req.headers['proxy-authorization'];
          delete req.headers['x-plip-magpie'];
          delete req.headers.origin;
          delete req.headers.referer;
        },
      },
    },
  },
  preview: { proxy: {} },
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: einkBuild ? ['chrome80', 'safari15.4'] : ['chrome95', 'edge95', 'safari15.4', 'firefox102'],
    cssTarget: einkBuild ? ['chrome80', 'safari15.4'] : ['chrome95', 'edge95', 'safari15.4', 'firefox102'],
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
  };
});
