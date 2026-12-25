import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { MAGPIE_CHAT_DEFAULTS } from './src/types/book.ts';
import { edgeTtsApi } from './server/edge-tts.mjs';
import { translationModelsApi } from './server/translation-models.mjs';
import { webPageDevProxy } from './server/webpage-dev-proxy.mjs';
import { pluginProxyApi } from './server/plugin-proxy.mjs';
import { fileURLToPath } from 'node:url';

const offlineModules = [
  '/src/plugins/ai/components/PlipAgentDrawer.tsx',
  '/src/plugins/notes/components/NotesCenterView.tsx',
  '/src/components/profile/ProfileStatsView.tsx',
  '/src/components/reader/ReaderView.tsx',
  '/src/lib/parsers/epubParser.ts',
  '/src/lib/parsers/markdownParser.ts',
  '/src/lib/parsers/txtParser.ts',
];

const translationAssets = Object.fromEntries([
  'translator-worker.js', 'bergamot-translator-worker.js', 'bergamot-translator-worker.wasm',
].map(name => [`translation-engine/0.4.9/${name}`, new URL(`./node_modules/@browsermt/bergamot-translator/worker/${name}`, import.meta.url)]));

export default defineConfig(() => ({
  base: './',
  plugins: [react(), tailwindcss(), {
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
  }, {
    name: 'offline-app',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = new Set<string>();
      const include = (fileName: string) => {
        if (files.has(fileName) || !bundle[fileName]) return;
        files.add(fileName);
        const item = bundle[fileName];
        if (item.type === 'chunk') item.imports.forEach(include);
      };

      const deferredModules = new Set(offlineModules);
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset') {
          if (item.fileName.endsWith('.css') || (item.fileName.startsWith('assets/paper-texture-') && item.fileName.endsWith('.webp'))) {
            include(item.fileName);
          }
          continue;
        }
        if (item.isEntry) include(item.fileName);
        const modules = Object.keys(item.modules).map(id => id.replaceAll('\\', '/'));
        for (const module of deferredModules) {
          if (!modules.some(id => id.endsWith(module))) continue;
          include(item.fileName);
          deferredModules.delete(module);
        }
      }
      if (deferredModules.size) this.error(`Missing offline modules: ${[...deferredModules].join(', ')}`);

      const assets = JSON.stringify([...files].sort().map(file => `./${file}`));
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
    },
    configurePreviewServer(server) {
      const devPackagesDir = fileURLToPath(new URL('./packages/plugins', import.meta.url));
      server.middlewares.use((req, res, next) => edgeTtsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => translationModelsApi(req, res, next, { basePath: '' }));
      server.middlewares.use((req, res, next) => pluginProxyApi(req, res, next, { basePath: '', devPackagesDir }));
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
    target: ['chrome95', 'edge95', 'safari15.4', 'firefox102'],
    cssTarget: ['chrome95', 'edge95', 'safari15.4', 'firefox102'],
  },
}));
