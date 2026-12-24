import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import {
  buildPluginSourceBundle,
  renderPluginDirectoryHtml,
} from './publish-plugins.mjs';
import { packPluginDirectory } from './pack-plipx.mjs';
import { buildPluginRegistry } from './build-plugin-registry.mjs';
import { parsePluginRegistryIndex } from '../src/core/plugins/pluginRegistry.ts';

test('buildPluginSourceBundle packs archives, validates sha256, cleans stale files, and writes html', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-bundle-'));
  try {
    const stalePath = join(outDir, 'stale.plugin-0.0.1.plipx');
    writeFileSync(stalePath, 'stale');

    const res = buildPluginSourceBundle({
      baseUrl: 'https://plip.ycheung.cn/plugins',
      outDir,
      name: 'Plip Plugins',
      description: 'Official static source bundle',
    });

    assert.equal(existsSync(stalePath), false, 'stale .plipx should be cleaned');
    assert.equal(res.registryUrl, 'https://plip.ycheung.cn/plugins/registry.json');
    assert.ok(res.packed.length >= 2);
    assert.ok(res.htmlPath && existsSync(res.htmlPath));

    const rawRegistry = JSON.parse(readFileSync(join(outDir, 'registry.json'), 'utf8'));
    const validated = parsePluginRegistryIndex(rawRegistry);
    assert.equal(validated.ok, true);
    assert.equal(rawRegistry.description, 'Official static source bundle');

    const ids = rawRegistry.plugins.map((p) => p.id).sort();
    assert.deepEqual(ids, ['plip.youtube', 'plip.zlib']);

    for (const entry of rawRegistry.plugins) {
      const fileName = `${entry.id}-${entry.version}.plipx`;
      assert.equal(entry.downloadUrl, `https://plip.ycheung.cn/plugins/${encodeURIComponent(fileName)}`);
      const bytes = readFileSync(join(outDir, fileName));
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      assert.equal(entry.sha256, actualSha);
      assert.equal(entry.sizeBytes, bytes.byteLength);
      assert.ok(entry.description && entry.description.length > 0);
      assert.ok(entry.locales?.['zh-CN']?.name);
    }

    const html = readFileSync(res.htmlPath, 'utf8');
    assert.match(html, /https:\/\/plip\.ycheung\.cn\/plugins\/registry\.json/);
    assert.match(html, /plip\.zlib/);
    assert.match(html, /plip\.youtube/);
    assert.match(html, /badge-platform">Desktop</);
    assert.match(html, /badge-platform">Android</);
    assert.match(html, /badge-platform">iOS</);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('packPluginDirectory produces bit-for-bit deterministic archives and identical sha256 hashes', async () => {
  const outA = mkdtempSync(join(tmpdir(), 'plip-plugins-det-a-'));
  const outB = mkdtempSync(join(tmpdir(), 'plip-plugins-det-b-'));
  try {
    const first = packPluginDirectory('src/plugins/zlib/source-package', outA);
    // Pause across a second boundary so non-deterministic timestamps would diverge.
    await new Promise((r) => setTimeout(r, 1100));
    const second = packPluginDirectory('src/plugins/zlib/source-package', outB);
    assert.equal(first.sha256, second.sha256);
    assert.deepEqual(first.bytes, second.bytes);
  } finally {
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test('packPluginDirectory rejects invalid JavaScript in manifest.entry', () => {
  const badDir = mkdtempSync(join(tmpdir(), 'plip-plugins-badjs-'));
  try {
    cpSync('src/plugins/zlib/source-package', badDir, { recursive: true });
    writeFileSync(join(badDir, 'index.js'), 'module.exports = { broken(: };\n', 'utf8');
    assert.throws(
      () => packPluginDirectory(badDir),
      /invalid JavaScript/i,
    );
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('buildPluginSourceBundle rejects non-public or non-https base URLs', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-invalid-'));
  try {
    assert.throws(
      () => buildPluginSourceBundle({ baseUrl: 'http://plip.ycheung.cn/plugins', outDir }),
      /public https/i,
    );
    assert.throws(
      () => buildPluginSourceBundle({ baseUrl: 'https://127.0.0.1/plugins', outDir }),
      /public https/i,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('buildPluginSourceBundle supports writeHtml=false and clean=false flags', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-opts-'));
  const olderSrc = mkdtempSync(join(tmpdir(), 'plip-plugins-older-'));
  try {
    const res = buildPluginSourceBundle({
      baseUrl: 'https://github.com/pskishere/plip/releases/download/plugins-latest',
      outDir,
      name: 'Plip Plugins',
      writeHtml: false,
    });
    assert.equal(res.htmlPath, null);
    assert.equal(existsSync(join(outDir, 'index.html')), false);
    assert.equal(existsSync(join(outDir, 'registry.json')), true);

    // Pack an older version (0.9.0) into outDir and verify clean=false keeps it while selecting 1.0.0.
    cpSync('src/plugins/zlib/source-package', olderSrc, { recursive: true });
    const manifestPath = join(olderSrc, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.version = '0.9.0';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    packPluginDirectory(olderSrc, outDir);
    const extraPath = join(outDir, 'plip.zlib-0.9.0.plipx');
    assert.equal(existsSync(extraPath), true);

    const rebuilt = buildPluginSourceBundle({
      baseUrl: 'https://github.com/pskishere/plip/releases/download/plugins-latest',
      outDir,
      name: 'Plip Plugins',
      clean: false,
      writeHtml: false,
    });
    assert.equal(existsSync(extraPath), true);
    assert.equal(rebuilt.index.plugins.find((p) => p.id === 'plip.zlib')?.version, '1.0.0');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(olderSrc, { recursive: true, force: true });
  }
});

test('buildPluginRegistry rejects duplicate id@version collisions and archives missing manifest.entry', () => {
  const dupDir = mkdtempSync(join(tmpdir(), 'plip-plugins-dup-'));
  const missingEntryDir = mkdtempSync(join(tmpdir(), 'plip-plugins-noentry-'));
  try {
    const packed = packPluginDirectory('src/plugins/zlib/source-package', dupDir);
    writeFileSync(join(dupDir, 'copy-plip.zlib-1.0.0.plipx'), packed.bytes);
    assert.throws(
      () => buildPluginRegistry(dupDir, 'https://plip.ycheung.cn/plugins'),
      /Duplicate plugin archive/i,
    );

    const manifestBytes = readFileSync('src/plugins/zlib/source-package/manifest.json');
    const archiveWithoutEntry = zipSync({ 'manifest.json': new Uint8Array(manifestBytes) });
    writeFileSync(join(missingEntryDir, 'plip.zlib-1.0.0.plipx'), archiveWithoutEntry);
    assert.throws(
      () => buildPluginRegistry(missingEntryDir, 'https://plip.ycheung.cn/plugins'),
      /missing declared entry file/i,
    );
  } finally {
    rmSync(dupDir, { recursive: true, force: true });
    rmSync(missingEntryDir, { recursive: true, force: true });
  }
});

test('renderPluginDirectoryHtml escapes special HTML characters', () => {
  const html = renderPluginDirectoryHtml(
    {
      schemaVersion: 1,
      name: 'Plip <script>alert(1)</script>',
      description: 'Safe & "quoted"',
      plugins: [],
    },
    'https://example.com/plugins/registry.json',
  );
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Safe &amp; &quot;quoted&quot;/);
});
