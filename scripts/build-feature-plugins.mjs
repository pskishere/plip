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
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const SRC_ROOT = resolve('src');
const DEFAULT_PLUGINS_ROOT = resolve('src/plugins');
const DEFAULT_PACKAGES_DIR = resolve('packages/plugins');
const DEFAULT_DIST_PLUGINS_DIR = resolve('dist/default-plugins');
// Local wall-clock midnight keeps fflate's DOS ZIP headers byte-identical across timezones.
const FIXED_PLUGIN_MTIME = new Date(2025, 0, 1, 0, 0, 0);

const NPM_HOST_SPECIFIERS = new Map([
  ['react', '@plip-host/react'],
  ['react/jsx-runtime', '@plip-host/react/jsx-runtime'],
  ['react-dom', '@plip-host/react-dom'],
  ['zod', '@plip-host/zod'],
  ['ai', '@plip-host/ai'],
  ['@tauri-apps/api/core', '@plip-host/tauri-core'],
]);

function normalizeHostSrcId(absPath) {
  let rel = relative(SRC_ROOT, absPath).replaceAll('\\', '/');
  rel = rel.replace(/\.(?:tsx?|mts|cts|mjs|cjs|js)$/, '');
  rel = rel.replace(/\/index$/, '');
  if (rel === 'core/plugins/hostSdk' || rel === 'core/plugins/hostSdkCore') {
    return '@plip-host/sdk';
  }
  if (rel === 'core/plugins/hostAiSdk') {
    return '@plip-host/sdk/ai';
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

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function collectPackageFiles(rootDir, currentDir = rootDir, entries = {}) {
  for (const name of readdirSync(currentDir).sort()) {
    if (name.startsWith('.') || name.endsWith('.test.mjs')) continue;
    const full = join(currentDir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      collectPackageFiles(rootDir, full, entries);
    } else if (info.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      entries[rel] = new Uint8Array(readFileSync(full));
    }
  }
  return entries;
}

function buildDeterministicPackageSnapshot(packageDir) {
  const absDir = resolve(packageDir);
  const manifestPath = join(absDir, 'manifest.json');
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    return null;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const id = typeof manifest?.id === 'string' ? manifest.id.trim() : '';
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  if (!id || !version) {
    throw new Error(`Invalid manifest.json in ${absDir}: missing id or version`);
  }
  const collected = collectPackageFiles(absDir);
  const sortedNames = Object.keys(collected).sort();
  const files = {};
  const fileDigests = {};
  for (const name of sortedNames) {
    files[name] = collected[name];
    fileDigests[name] = sha256Hex(collected[name]);
  }
  const archiveBytes = zipSync(files, { level: 6, mtime: FIXED_PLUGIN_MTIME });
  return {
    id,
    version,
    manifestPath,
    archiveSha256: sha256Hex(archiveBytes),
    fileDigests,
  };
}

function diffFileDigests(baselineDigests, currentDigests) {
  const allNames = new Set([
    ...Object.keys(baselineDigests),
    ...Object.keys(currentDigests),
  ]);
  const changed = [];
  for (const name of [...allNames].sort()) {
    if (baselineDigests[name] !== currentDigests[name]) {
      changed.push(name);
    }
  }
  return changed;
}

function inspectArchiveForVersion(archivePath, expectedId, expectedVersion) {
  const bytes = new Uint8Array(readFileSync(archivePath));
  const unpacked = unzipSync(bytes);
  const manifestBytes = unpacked['manifest.json'];
  if (!manifestBytes) return null;
  const manifest = JSON.parse(strFromU8(manifestBytes));
  if (manifest?.id !== expectedId || manifest?.version !== expectedVersion) {
    return null;
  }
  const fileDigests = {};
  for (const name of Object.keys(unpacked).sort()) {
    if (name.endsWith('/')) continue;
    fileDigests[name] = sha256Hex(unpacked[name]);
  }
  return {
    archiveSha256: sha256Hex(bytes),
    fileDigests,
  };
}

/**
 * Guard against mutating a feature plugin's compiled bundle or package files
 * without bumping `manifest.json`'s `version`.
 *
 * Native activation strictly verifies bundled official feature plugins against
 * the app-bundled archive when `installed.version === bundled.version`. Shipping
 * different bytes under an already-packaged `id@version` causes existing users
 * with a trust record to hit `plugin_integrity_mismatch` on upgrade.
 */
export function checkFeaturePluginVersionDrift({
  outDir,
  packagesDir = DEFAULT_PACKAGES_DIR,
  distDefaultPluginsDir = DEFAULT_DIST_PLUGINS_DIR,
  allowDrift = process.env.PLIP_ALLOW_SAME_VERSION_PLUGIN_REBUILD === '1',
}) {
  const current = buildDeterministicPackageSnapshot(outDir);
  if (!current) {
    return { status: 'skipped', drifted: false, conflicts: [] };
  }

  const conflicts = [];
  const checkedArchivePaths = new Set();

  const checkArchivePath = (archivePath, sourceLabel) => {
    const absPath = resolve(archivePath);
    if (checkedArchivePaths.has(absPath) || !existsSync(absPath) || !statSync(absPath).isFile()) {
      return;
    }
    checkedArchivePaths.add(absPath);
    let baseline;
    try {
      baseline = inspectArchiveForVersion(absPath, current.id, current.version);
    } catch {
      return;
    }
    if (!baseline) return;
    const changedFiles = diffFileDigests(baseline.fileDigests, current.fileDigests);
    if (baseline.archiveSha256 !== current.archiveSha256 || changedFiles.length > 0) {
      conflicts.push({
        source: sourceLabel,
        path: absPath,
        baselineSha256: baseline.archiveSha256,
        currentSha256: current.archiveSha256,
        changedFiles,
      });
    }
  };

  if (packagesDir) {
    const absPackagesDir = resolve(packagesDir);
    checkArchivePath(
      join(absPackagesDir, `${current.id}-${current.version}.plipx`),
      'packages-archive',
    );

    const registryPath = join(absPackagesDir, 'registry.json');
    if (existsSync(registryPath) && statSync(registryPath).isFile()) {
      try {
        const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
        const entries = Array.isArray(registry?.plugins) ? registry.plugins : [];
        const match = entries.find(
          (entry) =>
            entry?.id === current.id
            && entry?.version === current.version
            && typeof entry?.sha256 === 'string',
        );
        if (match && match.sha256.toLowerCase() !== current.archiveSha256.toLowerCase()) {
          conflicts.push({
            source: 'packages-registry',
            path: registryPath,
            baselineSha256: match.sha256.toLowerCase(),
            currentSha256: current.archiveSha256,
            changedFiles: [],
          });
        }
      } catch {
        // Ignore malformed local registry cache.
      }
    }
  }

  if (distDefaultPluginsDir) {
    const absDistDir = resolve(distDefaultPluginsDir);
    checkArchivePath(
      join(absDistDir, `${current.id}.plipx`),
      'dist-default-plugin',
    );
  }

  if (conflicts.length > 0 && !allowDrift) {
    const details = conflicts
      .map((item) => {
        const filesNote = item.changedFiles.length > 0
          ? ` (changed: ${item.changedFiles.join(', ')})`
          : '';
        return `${item.path}${filesNote} [existing=${item.baselineSha256.slice(0, 12)} new=${item.currentSha256.slice(0, 12)}]`;
      })
      .join('; ');
    throw new Error(
      `Feature plugin "${current.id}" v${current.version} changed packaged content without bumping manifest.json version: ${details}. `
      + `Bump "version" in ${current.manifestPath} before building (or set PLIP_ALLOW_SAME_VERSION_PLUGIN_REBUILD=1 for local dev rebuilds).`,
    );
  }

  return {
    status: conflicts.length > 0 ? 'allowed-drift' : 'ok',
    id: current.id,
    version: current.version,
    archiveSha256: current.archiveSha256,
    fileDigests: current.fileDigests,
    drifted: conflicts.length > 0,
    conflicts,
  };
}

export async function buildFeaturePlugin({
  name,
  pluginDir,
  entryPath,
  outDir,
  checkVersionDrift = process.env.NODE_ENV !== 'development',
  packagesDir = DEFAULT_PACKAGES_DIR,
  distDefaultPluginsDir = DEFAULT_DIST_PLUGINS_DIR,
  allowVersionDrift = process.env.PLIP_ALLOW_SAME_VERSION_PLUGIN_REBUILD === '1',
}) {
  const absPluginDir = resolve(pluginDir);
  const externalized = new Set();

  const externalizeHostPlugin = {
    name: `plip-feature-host-externals:${name}`,
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'react/jsx-dev-runtime') {
        throw new Error(
          `Feature plugin "${name}" attempted to import react/jsx-dev-runtime; production automatic JSX runtime is required.`,
        );
      }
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
    mode: 'production',
    logLevel: 'warn',
    // Force production automatic JSX (`react/jsx-runtime`) even when invoked from inside
    // Vite dev server where `process.env.NODE_ENV === 'development'`. Otherwise Vite 8's
    // Oxc transform emits `jsxDEV` calls that `@plip-host/react/jsx-runtime` does not export.
    oxc: {
      jsx: {
        runtime: 'automatic',
        development: false,
      },
    },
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
  const builtSource = readFileSync(outFile, 'utf8');
  if (/\bjsxDEV\b|react\/jsx-dev-runtime/.test(builtSource)) {
    throw new Error(
      `Feature plugin "${name}" bundle contains dev-only JSX runtime references (jsxDEV / react/jsx-dev-runtime).`,
    );
  }
  const sortedExternals = [...externalized].sort();

  // Enforce strict convergence onto `@plip-host/sdk` and `@plip-host/sdk/ai`
  // for every feature plugin (zero internal `@plip-host/src/*` host imports).
  const legacyPaths = sortedExternals.filter((spec) => spec.startsWith('@plip-host/src/'));
  if (legacyPaths.length > 0) {
    throw new Error(
      `Feature plugin "${name}" must import host APIs via @plip-host/sdk or @plip-host/sdk/ai instead of internal paths: ${legacyPaths.join(', ')}`,
    );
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

  const driftCheck = checkVersionDrift
    ? checkFeaturePluginVersionDrift({
        outDir,
        packagesDir,
        distDefaultPluginsDir,
        allowDrift: allowVersionDrift,
      })
    : { status: 'skipped', drifted: false, conflicts: [] };

  return {
    name,
    outFile,
    externals: sortedExternals,
    driftCheck,
  };
}

export async function buildAllFeaturePlugins(pluginsRoot = DEFAULT_PLUGINS_ROOT, options = {}) {
  const targets = discoverFeaturePluginBuildDirs(pluginsRoot);
  const results = [];
  for (const target of targets) {
    results.push(await buildFeaturePlugin({ ...target, ...options }));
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
