import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const EXT_ROOT = resolve(ROOT, 'chrome-extension');
const OUT_DIR = resolve(ROOT, 'dist-extension');
const SOURCE_LOGO = resolve(ROOT, 'public/plip-logo-512.png');
const SNAPSHOT_COLLECTOR_SRC = resolve(ROOT, 'src-tauri/src/web_snapshot_collector.js');
const ELEMENT_PICKER_SRC = resolve(ROOT, 'src-tauri/src/web_element_picker.js');
const BERGAMOT_WORKER_DIR = resolve(ROOT, 'node_modules/@browsermt/bergamot-translator/worker');
const BERGAMOT_FILES = [
  'translator-worker.js',
  'bergamot-translator-worker.js',
  'bergamot-translator-worker.wasm',
];

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  return typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)
    ? pkg.version.split('-')[0]
    : '1.0.0';
}

function readPngDimensions(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error(`Invalid PNG file: ${filePath}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function generateExtensionIcons(iconsDir) {
  mkdirSync(iconsDir, { recursive: true });
  // Include 32px so macOS Retina toolbars render a crisp, larger Plip duck icon.
  const specs = [
    { size: 16, padRatio: 0.0 },
    { size: 32, padRatio: 0.02 },
    { size: 48, padRatio: 0.04 },
    { size: 128, padRatio: 0.06 },
  ];

  if (!existsSync(SOURCE_LOGO)) {
    return null;
  }

  // Tightly crop transparent margins from the source logo so the duck fills the icon cleanly.
  let pythonOk = false;
  try {
    const pyScript = `
import json, sys
from PIL import Image

src = sys.argv[1]
out_dir = sys.argv[2]
specs = json.loads(sys.argv[3])

img = Image.open(src).convert("RGBA")
alpha = img.getchannel("A")
mask = alpha.point(lambda a: 255 if a > 12 else 0)
bbox = mask.getbbox() or img.getbbox()
if bbox:
    # Expand by 2px to preserve soft anti-aliased edge highlights without re-adding whitespace.
    x0 = max(0, bbox[0] - 2)
    y0 = max(0, bbox[1] - 2)
    x1 = min(img.width, bbox[2] + 2)
    y1 = min(img.height, bbox[3] + 2)
    cropped = img.crop((x0, y0, x1, y1))
else:
    cropped = img

for spec in specs:
    size = int(spec["size"])
    pad = round(size * float(spec["padRatio"]))
    inner = max(1, size - pad * 2)
    scale = min(inner / cropped.width, inner / cropped.height)
    tw = max(1, round(cropped.width * scale))
    th = max(1, round(cropped.height * scale))
    resized = cropped.resize((tw, th), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(resized, ((size - tw) // 2, (size - th) // 2), resized)
    canvas.save(f"{out_dir}/icon-{size}.png", format="PNG", optimize=True)
`;
    execFileSync('python3', ['-c', pyScript, SOURCE_LOGO, iconsDir, JSON.stringify(specs)], {
      stdio: 'ignore',
    });
    pythonOk = specs.every(({ size }) => existsSync(resolve(iconsDir, `icon-${size}.png`)));
  } catch {
    pythonOk = false;
  }

  const created = {};
  for (const { size } of specs) {
    const outPath = resolve(iconsDir, `icon-${size}.png`);
    if (!pythonOk && process.platform === 'darwin') {
      try {
        execFileSync('sips', ['-c', '380', '380', '-z', String(size), String(size), SOURCE_LOGO, '--out', outPath], {
          stdio: 'ignore',
        });
      } catch {
        return null;
      }
    }

    if (!existsSync(outPath)) {
      return null;
    }

    const dims = readPngDimensions(outPath);
    if (dims.width !== size || dims.height !== size) {
      throw new Error(`Icon ${outPath} has dimensions ${dims.width}x${dims.height}, expected ${size}x${size}`);
    }
    created[String(size)] = `icons/icon-${size}.png`;
  }

  return created;
}

function emitSnapshotCollector() {
  const raw = readFileSync(SNAPSHOT_COLLECTOR_SRC, 'utf8').trim();
  const invoked = `${raw}({ includeSelection: true });\n`;
  writeFileSync(resolve(OUT_DIR, 'snapshot-collector.js'), invoked, 'utf8');
}

function emitElementPicker() {
  const raw = readFileSync(ELEMENT_PICKER_SRC, 'utf8').trim();
  const anchor = 'window.__plipPickedAt = Date.now();';
  if (!raw.includes(anchor)) {
    throw new Error('Could not locate selection hook in web_element_picker.js');
  }
  const patched = raw.replace(
    anchor,
    `${anchor}\n    setTimeout(function () { try { window.dispatchEvent(new CustomEvent('plip-ext-element-picked')); } catch (_) {} }, 180);`,
  );
  const invoked = `${patched}(true);\n`;
  writeFileSync(resolve(OUT_DIR, 'element-picker.js'), invoked, 'utf8');
}

function emitBergamotEngine() {
  const destDir = resolve(OUT_DIR, 'translation-engine/0.4.9');
  mkdirSync(destDir, { recursive: true });
  for (const name of BERGAMOT_FILES) {
    const src = resolve(BERGAMOT_WORKER_DIR, name);
    if (!existsSync(src)) {
      throw new Error(`Missing Bergamot translation asset: ${src}`);
    }
    copyFileSync(src, resolve(destDir, name));
  }
}

function emitManifest(version, icons) {
  const manifest = {
    manifest_version: 3,
    name: 'Plip Reader',
    version,
    description: '一键将任意网页渲染为 Plip 沉浸式阅读页，支持纸张纹理、多主题排版、正文区域点选、离线与 AI 双语翻译、划线笔记与 Markdown 导出。',
    permissions: ['activeTab', 'scripting', 'storage', 'contextMenus'],
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    action: {
      default_title: '用 Plip 阅读此网页 (Alt+R)',
      ...(icons ? { default_icon: icons } : {}),
    },
    ...(icons ? { icons } : {}),
    commands: {
      'toggle-reader': {
        suggested_key: {
          default: 'Alt+R',
          mac: 'Alt+R',
        },
        description: '切换 Plip 阅读页',
      },
    },
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    web_accessible_resources: [
      {
        resources: ['reader.html', 'assets/*', ...(icons ? ['icons/*'] : [])],
        matches: ['<all_urls>'],
      },
    ],
  };

  writeFileSync(
    resolve(OUT_DIR, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
}

function collectFilesForZip(dir, rootDir, out = {}) {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.DS_Store' || name === '.git' || name === 'node_modules' || name === 'CHROMEWEBSTORE.md' || name.endsWith('.map')) {
      continue;
    }
    const full = resolve(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFilesForZip(full, rootDir, out);
    } else if (stat.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      out[rel] = new Uint8Array(readFileSync(full));
    }
  }
  return out;
}

function emitStoreZip(version) {
  const files = collectFilesForZip(OUT_DIR, OUT_DIR);
  const archive = zipSync(files, { level: 6 });
  const zipPath = resolve(ROOT, `dist-extension-plip-reader-v${version}.zip`);
  writeFileSync(zipPath, archive);
  return { zipPath, fileCount: Object.keys(files).length, sizeBytes: archive.byteLength };
}

function createExtensionSlimPlugin() {
  // The Chrome extension renders live web pages only; stub out heavy desktop ebook/PDF/DjVu/SES
  // decoders that are only referenced via shared lazy imports so the extension stays fast and slim.
  const STUB_PREFIX = '\0plip-ext-stub:';
  const STUB_MODULES = {
    'original-pdf': `
      export function loadPdfOriginalView() { return Promise.resolve({ default: () => null }); }
      export function prepareOriginalPdf() { return Promise.resolve(undefined); }
    `,
    'parsers': `
      export async function parseBookFile() { throw new Error('Document import is not enabled in the Chrome extension'); }
    `,
    'pdf-worker': `export default '';`,
    'ses': `export default {}; export function lockdown() {} export const Compartment = undefined;`,
    'djvu': `export default async function init() {}`,
    'libarchive': `export const Archive = { init() {}, open() { throw new Error('Unsupported'); } };`,
    'mammoth': `export default { convertToHtml() { throw new Error('Unsupported'); } };`,
    'rtf': `export const RTFJS = { Document: class {} }; export const WMFJS = {}; export const EMFJS = {};`,
    'foliate': `export function makeMOBI() { throw new Error('Unsupported'); } export function makeFB2() { throw new Error('Unsupported'); }`,
  };

  return {
    name: 'plip-extension-trim-heavy-decoders',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'ses' || source.startsWith('ses/')) return `${STUB_PREFIX}ses`;
      if (source === 'djvu-rs' || source.startsWith('djvu-rs/')) return `${STUB_PREFIX}djvu`;
      if (source === 'libarchive.js' || source.startsWith('libarchive.js/')) return `${STUB_PREFIX}libarchive`;
      if (source === 'mammoth' || source.startsWith('mammoth/')) return `${STUB_PREFIX}mammoth`;
      if (source === 'rtf.js' || source.startsWith('rtf.js/')) return `${STUB_PREFIX}rtf`;
      if (source === 'foliate-js' || source.startsWith('foliate-js/')) return `${STUB_PREFIX}foliate`;
      if (source === 'pdfjs-dist' || source.startsWith('pdfjs-dist/')) return `${STUB_PREFIX}pdf-worker`;
      if (importer) {
        const normImporter = importer.replaceAll('\\', '/');
        if (normImporter.endsWith('/src/components/reader/ReaderView.tsx') && source === './originalPdfPrep') {
          return `${STUB_PREFIX}original-pdf`;
        }
        if (normImporter.endsWith('/src/lib/web/webPageExtractor.ts') && source === '../parsers') {
          return `${STUB_PREFIX}parsers`;
        }
      }
      return null;
    },
    load(id) {
      if (!id.startsWith(STUB_PREFIX)) return null;
      const key = id.slice(STUB_PREFIX.length);
      return STUB_MODULES[key] ?? 'export default {};';
    },
  };
}

async function main() {
  const shouldZip = process.argv.includes('--zip');
  const version = readPackageVersion();

  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  console.log('[plip-ext] Building reader page...');
  await build({
    configFile: false,
    root: EXT_ROOT,
    base: './',
    define: {
      __PLIP_APP_VERSION__: JSON.stringify(version),
      __PLIP_APP_BUILD__: JSON.stringify('ext'),
      __PLIP_DEFAULT_PLUGIN_VERSIONS__: JSON.stringify({}),
    },
    plugins: [createExtensionSlimPlugin(), react(), tailwindcss()],
    build: {
      outDir: OUT_DIR,
      emptyOutDir: false,
      sourcemap: false,
      target: ['chrome114'],
      cssTarget: ['chrome114'],
      rolldownOptions: {
        input: {
          reader: resolve(EXT_ROOT, 'reader.html'),
        },
      },
    },
  });

  console.log('[plip-ext] Building MV3 service worker...');
  await build({
    configFile: false,
    root: EXT_ROOT,
    build: {
      outDir: OUT_DIR,
      emptyOutDir: false,
      sourcemap: false,
      target: ['chrome114'],
      lib: {
        entry: resolve(EXT_ROOT, 'src/background.ts'),
        formats: ['es'],
        fileName: () => 'background.js',
      },
      rolldownOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  });

  console.log('[plip-ext] Building fullscreen Shadow DOM overlay script...');
  await build({
    configFile: false,
    root: EXT_ROOT,
    build: {
      outDir: OUT_DIR,
      emptyOutDir: false,
      sourcemap: false,
      target: ['chrome114'],
      lib: {
        entry: resolve(EXT_ROOT, 'src/content-overlay.ts'),
        name: 'PlipExtOverlay',
        formats: ['iife'],
        fileName: () => 'content-overlay.js',
      },
      rolldownOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  });

  console.log('[plip-ext] Emitting snapshot collector, element picker, Bergamot engine, icons, and manifest.json...');
  emitSnapshotCollector();
  emitElementPicker();
  emitBergamotEngine();
  const icons = generateExtensionIcons(resolve(OUT_DIR, 'icons'));
  emitManifest(version, icons);

  if (shouldZip) {
    const zipInfo = emitStoreZip(version);
    const mb = (zipInfo.sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(`[plip-ext] Created Chrome Web Store zip: ${zipInfo.zipPath} (${zipInfo.fileCount} files, ${mb} MB)`);
  }

  console.log(`[plip-ext] Done! Load unpacked extension from: ${OUT_DIR}`);
}

main().catch((err) => {
  console.error('[plip-ext] Build failed:', err);
  process.exit(1);
});
