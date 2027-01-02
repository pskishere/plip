import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import {
  buildFeaturePlugin,
  checkFeaturePluginVersionDrift,
} from './build-feature-plugins.mjs';

const FIXED_MTIME = new Date(2025, 0, 1, 0, 0, 0);

function packFiles(files) {
  const bytes = zipSync(files, { level: 6, mtime: FIXED_MTIME });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

test('buildFeaturePlugin always emits production jsx-runtime even under NODE_ENV=development', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const outDir = mkdtempSync(join(tmpdir(), 'plip-feature-plugin-dev-env-'));
  process.env.NODE_ENV = 'development';
  try {
    const result = await buildFeaturePlugin({
      name: 'notes',
      pluginDir: resolve('src/plugins/notes'),
      entryPath: resolve('src/plugins/notes/packageEntry.tsx'),
      outDir,
    });
    const code = readFileSync(result.outFile, 'utf8');
    assert.equal(code.includes('jsxDEV'), false);
    assert.equal(code.includes('jsx-dev-runtime'), false);
    assert.equal(code.includes('@plip-host/react/jsx-runtime'), true);
    assert.equal(result.externals.includes('@plip-host/react/jsx-runtime'), true);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('checkFeaturePluginVersionDrift allows identical rebuilds, rejects same-version drift, and accepts bumped versions', () => {
  const root = mkdtempSync(join(tmpdir(), 'plip-plugin-drift-'));
  try {
    const outDir = join(root, 'source-package');
    const packagesDir = join(root, 'packages');
    const distDir = join(root, 'dist-default');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(packagesDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });

    const manifestV1 = JSON.stringify({
      id: 'plip.notes',
      name: 'Notes',
      kind: 'feature',
      version: '1.0.5',
      entry: 'index.js',
      icon: 'icon.svg',
    }, null, 2);
    const entryV1 = 'module.exports = { build: "v1" };\n';
    const iconSvg = '<svg viewBox="0 0 16 16"></svg>\n';

    writeFileSync(join(outDir, 'manifest.json'), manifestV1);
    writeFileSync(join(outDir, 'index.js'), entryV1);
    writeFileSync(join(outDir, 'icon.svg'), iconSvg);

    const packedV1 = packFiles({
      'icon.svg': strToU8(iconSvg),
      'index.js': strToU8(entryV1),
      'manifest.json': strToU8(manifestV1),
    });
    writeFileSync(join(packagesDir, 'plip.notes-1.0.5.plipx'), packedV1.bytes);
    writeFileSync(
      join(packagesDir, 'registry.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'Test',
        plugins: [{ id: 'plip.notes', version: '1.0.5', sha256: packedV1.sha256 }],
      }),
    );
    writeFileSync(join(distDir, 'plip.notes.plipx'), packedV1.bytes);

    // 1. Identical bytes pass cleanly.
    const identical = checkFeaturePluginVersionDrift({
      outDir,
      packagesDir,
      distDefaultPluginsDir: distDir,
      allowDrift: false,
    });
    assert.equal(identical.status, 'ok');
    assert.equal(identical.drifted, false);
    assert.equal(identical.archiveSha256, packedV1.sha256);

    // 2. Changing index.js without bumping version fails against packages archive, registry, and dist bundle.
    writeFileSync(join(outDir, 'index.js'), 'module.exports = { build: "v1-mutated" };\n');
    assert.throws(
      () => checkFeaturePluginVersionDrift({
        outDir,
        packagesDir,
        distDefaultPluginsDir: distDir,
        allowDrift: false,
      }),
      /plip\.notes.*v1\.0\.5.*index\.js.*Bump "version"/s,
    );

    // 3. Registry-only conflict is also detected when the .plipx file is absent.
    rmSync(join(packagesDir, 'plip.notes-1.0.5.plipx'));
    assert.throws(
      () => checkFeaturePluginVersionDrift({
        outDir,
        packagesDir,
        distDefaultPluginsDir: null,
        allowDrift: false,
      }),
      /plip\.notes.*v1\.0\.5.*registry\.json/s,
    );

    // 4. Dist default-plugins conflict is also detected on its own.
    assert.throws(
      () => checkFeaturePluginVersionDrift({
        outDir,
        packagesDir: null,
        distDefaultPluginsDir: distDir,
        allowDrift: false,
      }),
      /plip\.notes.*v1\.0\.5.*plip\.notes\.plipx.*index\.js/s,
    );

    // 5. Explicit opt-in bypass reports drift without throwing.
    const allowed = checkFeaturePluginVersionDrift({
      outDir,
      packagesDir,
      distDefaultPluginsDir: distDir,
      allowDrift: true,
    });
    assert.equal(allowed.status, 'allowed-drift');
    assert.equal(allowed.drifted, true);
    assert.ok(allowed.conflicts.length >= 2);

    // 6. Bumping manifest.json to 1.0.6 passes cleanly even with older 1.0.5 artifacts present.
    writeFileSync(join(packagesDir, 'plip.notes-1.0.5.plipx'), packedV1.bytes);
    const manifestV2 = JSON.stringify({
      id: 'plip.notes',
      name: 'Notes',
      kind: 'feature',
      version: '1.0.6',
      entry: 'index.js',
      icon: 'icon.svg',
    }, null, 2);
    writeFileSync(join(outDir, 'manifest.json'), manifestV2);

    const bumped = checkFeaturePluginVersionDrift({
      outDir,
      packagesDir,
      distDefaultPluginsDir: distDir,
      allowDrift: false,
    });
    assert.equal(bumped.status, 'ok');
    assert.equal(bumped.version, '1.0.6');
    assert.equal(bumped.drifted, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildFeaturePlugin enforces same-version drift guard when checkVersionDrift is enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plip-build-drift-e2e-'));
  try {
    const outDir = join(root, 'source-package');
    const packagesDir = join(root, 'packages');
    mkdirSync(packagesDir, { recursive: true });
    cpSync(resolve('src/plugins/notes/source-package'), outDir, { recursive: true });

    const manifestPath = join(outDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const staleArchive = packFiles({
      'icon.svg': readFileSync(join(outDir, 'icon.svg')),
      'index.js': strToU8('module.exports = { stalePreviousBuild: true };\n'),
      'manifest.json': readFileSync(manifestPath),
    });
    writeFileSync(join(packagesDir, `${manifest.id}-${manifest.version}.plipx`), staleArchive.bytes);

    await assert.rejects(
      () =>
        buildFeaturePlugin({
          name: 'notes',
          pluginDir: resolve('src/plugins/notes'),
          entryPath: resolve('src/plugins/notes/packageEntry.tsx'),
          outDir,
          checkVersionDrift: true,
          packagesDir,
          distDefaultPluginsDir: null,
          allowVersionDrift: false,
        }),
      /changed packaged content without bumping manifest\.json version/i,
    );

    // Bumping the manifest version resolves the drift guard cleanly.
    manifest.version = '9.9.9';
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const built = await buildFeaturePlugin({
      name: 'notes',
      pluginDir: resolve('src/plugins/notes'),
      entryPath: resolve('src/plugins/notes/packageEntry.tsx'),
      outDir,
      checkVersionDrift: true,
      packagesDir,
      distDefaultPluginsDir: null,
      allowVersionDrift: false,
    });
    assert.equal(built.driftCheck.status, 'ok');
    assert.equal(built.driftCheck.version, '9.9.9');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('packPluginDirectory writes timezone-independent DOS midnight timestamps', async () => {
  const { execFileSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'plip-zip-tz-'));
  try {
    const srcDir = join(root, 'pkg');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, 'manifest.json'),
      JSON.stringify({
        id: 'example.tz',
        name: 'TZ Test',
        version: '1.0.0',
        minAppVersion: '1.0.2',
        platforms: ['desktop'],
        capabilities: ['book-search'],
        domains: ['example.com'],
        entry: 'index.js',
      }),
    );
    writeFileSync(join(srcDir, 'index.js'), 'module.exports = {};\n');

    const packInTz = (tz) =>
      execFileSync(
        process.execPath,
        [
          '--import',
          './scripts/ts-resolve-register.mjs',
          '-e',
          `import { packPluginDirectory } from './scripts/pack-plipx.mjs';
           const r = packPluginDirectory(process.argv[1]);
           console.log(r.sha256);`,
          srcDir,
        ],
        { env: { ...process.env, TZ: tz }, encoding: 'utf8' },
      ).trim();

    const utcHash = packInTz('UTC');
    const shanghaiHash = packInTz('Asia/Shanghai');
    const laHash = packInTz('America/Los_Angeles');
    assert.equal(utcHash, shanghaiHash);
    assert.equal(utcHash, laHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
