import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import {
  inspectWebPluginArchive,
  isPluginDomainMatch,
  isPluginHttpsUrlAllowed,
  webFetchPluginRegistry,
} from './webPluginHost.ts';

test('isPluginDomainMatch and isPluginHttpsUrlAllowed match exact and wildcard HTTPS hosts only', () => {
  assert.equal(isPluginDomainMatch('z-library.sk', 'z-library.sk'), true);
  assert.equal(isPluginDomainMatch('covers.cdn-zlib.sk', '*.cdn-zlib.sk'), true);
  assert.equal(isPluginDomainMatch('cdn-zlib.sk', '*.cdn-zlib.sk'), false);
  assert.equal(isPluginDomainMatch('evilcdn-zlib.sk', '*.cdn-zlib.sk'), false);

  assert.equal(isPluginHttpsUrlAllowed('https://z-library.sk/eapi/book/search', ['z-library.sk']), true);
  assert.equal(isPluginHttpsUrlAllowed('http://z-library.sk/eapi/book/search', ['z-library.sk']), false);
  assert.equal(isPluginHttpsUrlAllowed('https://z-library.sk:8443/eapi/book/search', ['z-library.sk']), false);
  assert.equal(isPluginHttpsUrlAllowed('https://evil.example/eapi/book/search', ['z-library.sk']), false);
});

test('inspectWebPluginArchive accepts the real packed plip.zlib .plipx package and rejects non-web or tampered packages', async () => {
  const pkgPath = new URL('../../../packages/plugins/plip.zlib-1.0.2.plipx', import.meta.url);
  const bytes = new Uint8Array(readFileSync(pkgPath));

  const inspected = await inspectWebPluginArchive(bytes);
  assert.equal(inspected.manifest.id, 'plip.zlib');
  assert.equal(inspected.manifest.version, '1.0.2');
  assert.equal(inspected.manifest.platforms.includes('web'), true);
  assert.ok(inspected.iconDataUrl?.startsWith('data:image/svg+xml;base64,'));
  assert.ok(inspected.entryCode.includes('MIRROR_SITES'));

  // Rejects mismatched SHA-256
  await assert.rejects(
    inspectWebPluginArchive(bytes, '0'.repeat(64)),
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
    inspectWebPluginArchive(desktopOnly),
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
    inspectWebPluginArchive(forbidden),
    /plugin_forbidden_syntax/,
  );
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
