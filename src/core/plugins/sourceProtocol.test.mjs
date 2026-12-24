import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diffPluginPermissions,
  matchUrlPattern,
  normalizeSourceError,
  resolvePluginDisplayName,
  resolvePluginText,
  validateSourceManifest,
} from './sourceProtocol.ts';

const baseManifest = {
  id: 'plip.zlib',
  name: 'Zlib Source',
  version: '1.0.0',
  minAppVersion: '1.1.0',
  platforms: ['desktop', 'android', 'ios'],
  capabilities: ['book-search', 'book-download'],
  domains: ['z-library.sk', '1lib.sk'],
  assetDomains: ['*.cdn-zlib.sk'],
  urlMatchPatterns: ['https://*.youtube.com/watch*'],
  entry: 'index.js',
};

test('matchUrlPattern matches safe https patterns and rejects credentials or evil suffixes', () => {
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://www.youtube.com/watch?v=abc'), true);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://evilyoutube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'http://www.youtube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://user:pass@www.youtube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://youtu.be/*', 'https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(matchUrlPattern('https://example.com/a/*/b', 'https://example.com/a/123/b'), true);
  assert.equal(matchUrlPattern('https://example.com/a/*/b', 'https://example.com/a/123/c'), false);
});

test('resolvePluginText and resolvePluginDisplayName support base-language fallback', () => {
  const locales = {
    'zh-CN': { name: '书源插件', title: '书源' },
    en: { name: 'Book Plugin', title: 'Book Source', onlyEn: 'English Only' },
  };
  assert.equal(resolvePluginText('title', 'zh-CN', locales), '书源');
  assert.equal(resolvePluginText('title', 'zh-TW', locales), '书源');
  assert.equal(resolvePluginText('title', 'en-US', locales), 'Book Source');
  assert.equal(resolvePluginText('title', 'ja', locales), 'Book Source');
  assert.equal(resolvePluginText('onlyEn', 'zh-CN', locales), 'English Only');
  assert.equal(resolvePluginText('raw_key', 'ja', locales), 'raw_key');

  assert.equal(resolvePluginDisplayName({ name: 'Fallback', locales }, 'zh-CN'), '书源插件');
  assert.equal(resolvePluginDisplayName({ name: 'Fallback', locales }, 'zh-TW'), '书源插件');
  assert.equal(resolvePluginDisplayName({ name: 'Fallback', locales }, 'en-US'), 'Book Plugin');
  assert.equal(resolvePluginDisplayName({ name: 'Fallback', locales: { zh: { name: '通用中文' } } }, 'zh-TW'), '通用中文');
  assert.equal(resolvePluginDisplayName({ name: 'Fallback' }, 'zh-TW'), 'Fallback');
  assert.equal(resolvePluginDisplayName({ name: 'Fallback', locales: { 'zh-CN': { title: 'Only Title' } } }, 'zh-CN'), 'Fallback');
});

test('normalizeSourceError maps unknown errors to unavailable', () => {
  assert.equal(normalizeSourceError('rate_limited'), 'rate_limited');
  assert.equal(normalizeSourceError(new Error('plugin_hung')), 'timeout');
  assert.equal(normalizeSourceError(new Error('timeout')), 'timeout');
  assert.equal(normalizeSourceError('something_else'), 'unavailable');
});

test('diffPluginPermissions detects unchanged updates vs permission escalations', () => {
  const samePerms = diffPluginPermissions(baseManifest, { ...baseManifest, version: '1.0.1' });
  assert.equal(samePerms.hasEscalation, false);
  assert.deepEqual(samePerms.addedDomains, []);
  assert.deepEqual(samePerms.addedCapabilities, []);
  assert.equal(samePerms.authChanged, false);

  const escalated = diffPluginPermissions(baseManifest, {
    ...baseManifest,
    version: '1.1.0',
    capabilities: [...baseManifest.capabilities, 'media-resolve'],
    domains: [...baseManifest.domains, 'new-mirror.example.com'],
    assetDomains: [...baseManifest.assetDomains, '*.img.example.com'],
    urlMatchPatterns: [...baseManifest.urlMatchPatterns, 'https://youtu.be/*'],
    auth: {
      type: 'form',
      fields: [{ name: 'email', type: 'email', label: 'Email' }],
    },
  });
  assert.equal(escalated.hasEscalation, true);
  assert.deepEqual(escalated.addedCapabilities, ['media-resolve']);
  assert.deepEqual(escalated.addedDomains, ['new-mirror.example.com']);
  assert.deepEqual(escalated.addedAssetDomains, ['*.img.example.com']);
  assert.deepEqual(escalated.addedUrlMatchPatterns, ['https://youtu.be/*']);
  assert.equal(escalated.authChanged, true);

  // Malformed auth payloads must never throw in diffPluginPermissions.
  const malformedPrev = { ...baseManifest, auth: { type: 'form', fields: null } };
  const malformedNext = {
    ...baseManifest,
    auth: { type: 'webview-cookies', loginUrl: undefined, cookieDomains: null, signedInCookies: 'bad' },
  };
  const malformedDiff = diffPluginPermissions(malformedPrev, malformedNext);
  assert.equal(malformedDiff.authChanged, true);
  assert.equal(malformedDiff.hasEscalation, true);
});

test('TS manifest validator agrees with the Rust installer on every shared fixture case', async () => {
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/manifest-cases.json', import.meta.url), 'utf8'));
  const mismatches = [];
  for (const { name, patch, valid } of fixture.cases) {
    const manifest = { ...fixture.base };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete manifest[key];
      else manifest[key] = value;
    }
    const result = validateSourceManifest(manifest);
    if (result.ok !== valid) mismatches.push(`${name}: expected ${valid ? 'valid' : 'invalid'}, got ${result.ok ? 'valid' : result.error}`);
  }
  assert.deepEqual(mismatches, []);
});
