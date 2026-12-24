import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPluginSourceBundle,
  discoverPluginPackages,
  renderPluginDirectoryHtml,
} from './publish-plugins.mjs';
import { parsePluginRegistryIndex } from '../src/core/plugins/pluginRegistry.ts';

test('discoverPluginPackages finds official source packages', () => {
  const dirs = discoverPluginPackages();
  const joined = dirs.join('\n');
  assert.match(joined, /src\/plugins\/zlib\/source-package$/m);
  assert.match(joined, /src\/plugins\/youtube\/source-package$/m);
});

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
  } finally {
    rmSync(outDir, { recursive: true, force: true });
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

    // Keep an existing valid archive when clean=false by copying one under a second versioned name.
    const extraPath = join(outDir, 'plip.zlib-0.9.0.plipx');
    writeFileSync(extraPath, readFileSync(join(outDir, 'plip.zlib-1.0.0.plipx')));
    buildPluginSourceBundle({
      baseUrl: 'https://github.com/pskishere/plip/releases/download/plugins-latest',
      outDir,
      name: 'Plip Plugins',
      clean: false,
      writeHtml: false,
    });
    assert.equal(existsSync(extraPath), true);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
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
