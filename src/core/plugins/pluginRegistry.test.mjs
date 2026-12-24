import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSemver,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
  resolveRegistryEntryText,
} from './pluginRegistry.ts';

const VALID_SHA = 'a'.repeat(64);
const VALID_SHA_2 = 'b'.repeat(64);

test('normalizePublicHttpsUrl enforces public HTTPS URLs and blocks private hosts', () => {
  assert.equal(normalizePublicHttpsUrl('https://plugins.example.com/registry.json'), 'https://plugins.example.com/registry.json');
  assert.equal(normalizePublicHttpsUrl('http://plugins.example.com/registry.json'), null);
  assert.equal(normalizePublicHttpsUrl('https://127.0.0.1/registry.json'), null);
  assert.equal(normalizePublicHttpsUrl('https://[::1]/registry.json'), null);
  assert.equal(normalizePublicHttpsUrl('https://localhost/registry.json'), null);
  assert.equal(normalizePublicHttpsUrl('https://printer.local/registry.json'), null);
  assert.equal(normalizePublicHttpsUrl('https://user:pass@plugins.example.com/registry.json'), null);
});

test('compareSemver orders releases and prereleases accurately', () => {
  assert.ok(compareSemver('1.1.0', '1.0.9') > 0);
  assert.ok(compareSemver('2.0.0', '1.9.9') > 0);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-beta.1') > 0);
  assert.ok(compareSemver('1.0.0-alpha.1', '1.0.0-beta.1') < 0);
});

test('parsePluginRegistryIndex validates entries, keeps highest semver regardless of order, and drops unsafe entries', () => {
  const result = parsePluginRegistryIndex({
    schemaVersion: 1,
    name: 'Community Sources',
    updatedAt: '2026-12-24T00:00:00Z',
    plugins: [
      {
        id: 'plip.zlib',
        name: 'Zlib Source',
        version: '1.1.0',
        description: 'Updated mirror list',
        capabilities: ['book-search', 'book-download'],
        downloadUrl: 'https://cdn.example.com/plip.zlib-1.1.0.plipx',
        sha256: VALID_SHA_2.toUpperCase(),
        locales: { 'zh-CN': { name: 'Zlib 书源', description: '更新镜像列表' } },
      },
      {
        // Older release appearing later must not overwrite 1.1.0.
        id: 'plip.zlib',
        name: 'Zlib Source',
        version: '1.0.0',
        capabilities: ['book-search', 'book-download'],
        downloadUrl: 'https://cdn.example.com/plip.zlib-1.0.0.plipx',
        sha256: VALID_SHA,
      },
      {
        // Unsafe HTTP downloadUrl must be dropped.
        id: 'evil.http',
        name: 'Bad',
        version: '1.0.0',
        capabilities: ['book-search'],
        downloadUrl: 'http://cdn.example.com/bad.plipx',
        sha256: VALID_SHA,
      },
      {
        // Missing valid SHA-256 must be dropped.
        id: 'evil.nosha',
        name: 'No SHA',
        version: '1.0.0',
        capabilities: ['book-search'],
        downloadUrl: 'https://cdn.example.com/bad.plipx',
        sha256: 'not-a-sha',
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.index.plugins.length, 1);
  assert.equal(result.index.plugins[0].version, '1.1.0');
  assert.equal(result.index.plugins[0].sha256, VALID_SHA_2);
  assert.equal(resolveRegistryEntryText(result.index.plugins[0], 'name', 'zh-CN'), 'Zlib 书源');
  assert.equal(resolveRegistryEntryText(result.index.plugins[0], 'name', 'zh-HK'), 'Zlib 书源');
  assert.equal(resolveRegistryEntryText(result.index.plugins[0], 'description', 'zh-CN'), '更新镜像列表');
  assert.equal(resolveRegistryEntryText(result.index.plugins[0], 'description', 'ja'), 'Updated mirror list');
});

test('parsePluginRegistryIndex rejects malformed payloads and unsupported schema versions', () => {
  assert.deepEqual(parsePluginRegistryIndex(null), { ok: false, error: 'invalid_registry_format' });
  assert.deepEqual(parsePluginRegistryIndex([]), { ok: false, error: 'invalid_registry_format' });
  assert.deepEqual(parsePluginRegistryIndex({ schemaVersion: 2, name: 'x', plugins: [] }), {
    ok: false,
    error: 'unsupported_registry_version',
  });
  assert.deepEqual(parsePluginRegistryIndex({ schemaVersion: 1, name: '   ', plugins: [] }), {
    ok: false,
    error: 'invalid_registry_name',
  });
  assert.deepEqual(parsePluginRegistryIndex({ schemaVersion: 1, name: 'x', plugins: 'bad' }), {
    ok: false,
    error: 'invalid_registry_plugins',
  });
});
