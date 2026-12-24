#!/usr/bin/env node
/**
 * Compile first-party UI feature plugins (`src/plugins/<name>/packageEntry.tsx`)
 * into standalone CommonJS `source-package/index.js` bundles suitable for `.plipx`
 * packaging and host dynamic loading.
 *
 * Host runtime libraries (`react`, `react-dom`, `zod`, `ai`, `@tauri-apps/api/core`,
 * and shared `src/` host modules) are externalized as `@plip-host/*` specifiers so
 * each `.plipx` stays small, shares a single React instance with the host, and
 * contains zero dynamic `import()` / `import.meta` syntax.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const SRC_ROOT = resolve('src');
const DEFAULT_PLUGINS_ROOT = resolve('src/plugins');

const NPM_HOST_SPECIFIERS = new Map([
  ['react', '@plip-host/react'],
  ['react/jsx-runtime', '@plip-host/react/jsx-runtime'],
  ['react/jsx-dev-runtime', '@plip-host/react/jsx-runtime'],
  ['react-dom', '@plip-host/react-dom'],
  ['zod', '@plip-host/zod'],
  ['ai', '@plip-host/ai'],
  ['@tauri-apps/api/core', '@plip-host/tauri-core'],
]);

function normalizeHostSrcId(absPath) {
  let rel = relative(SRC_ROOT, absPath).replaceAll('\\', '/');
  rel = rel.replace(/\.(?:tsx?|mts|cts|mjs|cjs|js)$/, '');
  rel = rel.replace(/\/index$/, '');
  if (rel === 'core/plugins/hostSdk') {
    return '@plip-host/sdk';
  }
  return `@plip-host/src/${rel}`;
}

export function discoverFeaturePluginBuildDirs(pluginsRoot = DEFAULT_PLUGINS_ROOT) {
  const absRoot = resolve(pluginsRoot);
  if (!existsSync(absRoot)) return [];
  const found = [];
  for (const name of readdirSync(absRoot).sort()) {
    if (name.startsWith('.')) continue;
    const pluginDir = join(absRoot, name);
    const entryPath = join(pluginDir, 'packageEntry.tsx');
    const manifestPath = join(pluginDir, 'source-package', 'manifest.json');
    if (
      existsSync(entryPath)
      && statSync(entryPath).isFile()
      && existsSync(manifestPath)
      && statSync(manifestPath).isFile()
    ) {
      found.push({ name, pluginDir, entryPath, outDir: join(pluginDir, 'source-package') });
    }
  }
  return found;
}

export async function buildFeaturePlugin({ name, pluginDir, entryPath, outDir }) {
  const absPluginDir = resolve(pluginDir);
  const externalized = new Set();

  const externalizeHostPlugin = {
    name: `plip-feature-host-externals:${name}`,
    enforce: 'pre',
    resolveId(source, importer) {
      const mappedNpm = NPM_HOST_SPECIFIERS.get(source);
      if (mappedNpm) {
        externalized.add(mappedNpm);
        return { id: mappedNpm, external: true };
      }
      if (source.startsWith('@plip-host/')) {
        externalized.add(source);
        return { id: source, external: true };
      }
      if (importer && (source.startsWith('./') || source.startsWith('../'))) {
        const cleanImporter = importer.split('?')[0];
        const candidate = resolve(dirname(cleanImporter), source);
        const insidePlugin = candidate === absPluginDir || candidate.startsWith(`${absPluginDir}/`);
        const insideSrc = candidate.startsWith(`${SRC_ROOT}/`);
        if (!insidePlugin && insideSrc) {
          const id = normalizeHostSrcId(candidate);
          externalized.add(id);
          return { id, external: true };
        }
      }
      return null;
    },
  };

  await build({
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    plugins: [externalizeHostPlugin, react()],
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      write: true,
      emptyOutDir: false,
      outDir,
      minify: true,
      sourcemap: false,
      target: ['chrome95', 'edge95', 'safari15.4', 'firefox102'],
      lib: {
        entry: entryPath,
        formats: ['cjs'],
        fileName: () => 'index.js',
      },
      rolldownOptions: {
        output: {
          exports: 'named',
          codeSplitting: false,
        },
      },
    },
  });

  const outFile = join(outDir, 'index.js');
  const sortedExternals = [...externalized].sort();

  // Enforce convergence onto `@plip-host/sdk`: only the legacy `ai` feature bundle is
  // permitted to keep existing `@plip-host/src/*` compatibility aliases.
  if (name !== 'ai') {
    const legacyPaths = sortedExternals.filter((spec) => spec.startsWith('@plip-host/src/'));
    if (legacyPaths.length > 0) {
      throw new Error(
        `Feature plugin "${name}" must import host APIs via @plip-host/sdk instead of internal paths: ${legacyPaths.join(', ')}`,
      );
    }
  }

  // Guard: verify every `@plip-host/*` module required by this bundle is registered
  // in `src/lib/native/featureHostBridge.ts` so runtime activation can never fail.
  const bridgePath = resolve('src/lib/native/featureHostBridge.ts');
  if (existsSync(bridgePath)) {
    const bridgeSource = readFileSync(bridgePath, 'utf8');
    const missing = sortedExternals.filter(
      (spec) => !bridgeSource.includes(`'${spec}'`) && !bridgeSource.includes(`"${spec}"`),
    );
    if (missing.length > 0) {
      throw new Error(
        `Feature plugin "${name}" requires host modules missing from featureHostBridge.ts: ${missing.join(', ')}`,
      );
    }
  }

  return {
    name,
    outFile,
    externals: sortedExternals,
  };
}

export async function buildAllFeaturePlugins(pluginsRoot = DEFAULT_PLUGINS_ROOT) {
  const targets = discoverFeaturePluginBuildDirs(pluginsRoot);
  const results = [];
  for (const target of targets) {
    results.push(await buildFeaturePlugin(target));
  }
  return results;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  buildAllFeaturePlugins()
    .then((results) => {
      for (const item of results) {
        console.log(`Built feature plugin ${item.name} -> ${relative(process.cwd(), item.outFile)} (${item.externals.length} host externals)`);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.stack || err.message : String(err));
      process.exit(1);
    });
}
