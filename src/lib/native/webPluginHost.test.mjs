import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { packPluginDirectory } from '../../../scripts/pack-plipx.mjs';
import {
  webDiscardStagedPlugin,
  webFetchPluginRegistry,
  webStagePluginArchive,
  webStagePluginUrl,
} from './webPluginHost.ts';

test('webStagePluginArchive accepts dynamically packed web source plugin and rejects tampered, non-web, or forbidden archives', async () => {
  const sampleDir = mkdtempSync(join(tmpdir(), 'plip-web-plugin-fixture-'));
  let packed;
  try {
    writeFileSync(
      join(sampleDir, 'manifest.json'),
      JSON.stringify({
        id: 'community.samplebook',
        name: 'Sample Book Source',
        version: '1.0.3',
        minAppVersion: '1.0.2',
        platforms: ['desktop', 'android', 'ios', 'web'],
        capabilities: ['book-search', 'book-download'],
        domains: ['books.example.org'],
        assetDomains: ['*.cdn.example.org'],
        entry: 'index.js',
        icon: 'icon.svg',
      }),
      'utf8',
    );
    writeFileSync(
      join(sampleDir, 'index.js'),
      'module.exports = { async search() { return { items: [], hasNext: false }; }, async resolveDownload() { return { ok: false, errorCode: "file_unavailable" }; } };\n',
      'utf8',
    );
    writeFileSync(
      join(sampleDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M4 4h16v16H4z"/></svg>\n',
      'utf8',
    );
    packed = packPluginDirectory(sampleDir);
  } finally {
    rmSync(sampleDir, { recursive: true, force: true });
  }

  const staged = await webStagePluginArchive(packed.bytes, packed.sha256);
  try {
    assert.equal(staged.manifest.id, 'community.samplebook');
    assert.equal(staged.manifest.version, packed.manifest.version);
    assert.equal(staged.sha256, packed.sha256);
    assert.equal(staged.sizeBytes, packed.bytes.byteLength);
    assert.equal(staged.manifest.platforms.includes('web'), true);
    assert.ok(staged.iconDataUrl?.startsWith('data:image/svg+xml;base64,'));
  } finally {
    await webDiscardStagedPlugin(staged.stageId);
  }

  // Rejects mismatched SHA-256
  await assert.rejects(
    webStagePluginArchive(packed.bytes, '0'.repeat(64)),
    /sha256_mismatch/,
  );

  // Rejects plugins that do not declare web support
  const desktopOnly = zipSync({
    'manifest.json': strToU8(JSON.stringify({
      id: 'plip.desktoponly',
      name: 'Desktop Only',
      version: '1.0.0',
      minAppVersion: '1.0.2',
      platforms: ['desktop'],
      capabilities: ['book-search'],
      domains: ['example.com'],
      entry: 'index.js',
    })),
    'index.js': strToU8('module.exports = { async search() { return { items: [] }; } };'),
  });
  await assert.rejects(
    webStagePluginArchive(desktopOnly),
    /unsupported_platform/,
  );

  // Rejects dynamic import() syntax
  const forbidden = zipSync({
    'manifest.json': strToU8(JSON.stringify({
      id: 'plip.forbidden',
      name: 'Forbidden',
      version: '1.0.0',
      minAppVersion: '1.0.2',
      platforms: ['web'],
      capabilities: ['book-search'],
      domains: ['example.com'],
      entry: 'index.js',
    })),
    'index.js': strToU8('module.exports = { async search() { return import("https://evil.example/x.js"); } };'),
  });
  await assert.rejects(
    webStagePluginArchive(forbidden),
    /plugin_forbidden_syntax/,
  );
});

test('webStagePluginUrl rejects non-public and non-https URLs before network access', async () => {
  for (const badUrl of [
    'http://plip.example.org/plugins/plip.zlib.plipx',
    'https://127.0.0.1/plip.zlib.plipx',
    'https://localhost/plip.zlib.plipx',
    'https://user:pass@plip.example.org/plip.zlib.plipx',
  ]) {
    await assert.rejects(
      webStagePluginUrl(badUrl),
      /invalid_url/,
      `expected ${badUrl} to be rejected`,
    );
  }
});

test('webFetchPluginRegistry fetches same-origin directly and falls back to direct CORS when proxy fails', async (t) => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
    globalThis.fetch = originalFetch;
  });

  globalThis.window = { location: { origin: 'https://plip.example.org' } };
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === 'https://plip.example.org/plugins/registry.json') {
      return new Response(JSON.stringify({ schemaVersion: 1, name: 'Same Origin', plugins: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('./api/plugin/registry?url=')) {
      return new Response(JSON.stringify({ code: 'network' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://raw.githubusercontent.com/org/repo/main/registry.json') {
      return new Response(JSON.stringify({ schemaVersion: 1, name: 'CORS Fallback', plugins: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected url: ' + url);
  };

  const sameOrigin = await webFetchPluginRegistry('https://plip.example.org/plugins/registry.json');
  assert.equal(sameOrigin.name, 'Same Origin');
  assert.deepEqual(calls, ['https://plip.example.org/plugins/registry.json']);

  calls.length = 0;
  const corsFallback = await webFetchPluginRegistry(
    'https://raw.githubusercontent.com/org/repo/main/registry.json',
  );
  assert.equal(corsFallback.name, 'CORS Fallback');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('./api/plugin/registry?url='));
  assert.equal(calls[1], 'https://raw.githubusercontent.com/org/repo/main/registry.json');
});
