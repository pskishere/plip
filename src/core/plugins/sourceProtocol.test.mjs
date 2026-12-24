import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSafeRelativeEntry,
  matchUrlPattern,
  normalizeSourceError,
  resolveCollectionProvider,
  resolvePluginText,
  validateSourceManifest,
} from './sourceProtocol.ts';

test('validateSourceManifest accepts valid Zlib and YouTube manifests and rejects unsafe entries', () => {
  const ok = validateSourceManifest({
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
  });
  assert.equal(ok.ok, true);

  assert.equal(validateSourceManifest({
    id: '../bad',
    name: 'Bad',
    version: '1.0.0',
    minAppVersion: '1.0.0',
    platforms: ['desktop'],
    capabilities: ['book-search'],
    domains: ['example.com'],
    entry: 'index.js',
  }).ok, false);

  assert.equal(isSafeRelativeEntry('../secret.js'), false);
  assert.equal(isSafeRelativeEntry('/etc/passwd'), false);
  assert.equal(isSafeRelativeEntry('dist/index.js'), true);
});

test('matchUrlPattern matches safe https patterns and rejects credentials or evil suffixes', () => {
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://www.youtube.com/watch?v=abc'), true);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://evilyoutube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'http://www.youtube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://*.youtube.com/*', 'https://user:pass@www.youtube.com/watch?v=abc'), false);
  assert.equal(matchUrlPattern('https://youtu.be/*', 'https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(matchUrlPattern('https://example.com/a/*/b', 'https://example.com/a/123/b'), true);
  assert.equal(matchUrlPattern('https://example.com/a/*/b', 'https://example.com/a/123/c'), false);
});

test('resolvePluginText falls back locale -> en -> raw key', () => {
  const locales = {
    'zh-CN': { title: '书源' },
    en: { title: 'Book Source', onlyEn: 'English Only' },
  };
  assert.equal(resolvePluginText('title', 'zh-CN', locales), '书源');
  assert.equal(resolvePluginText('title', 'ja', locales), 'Book Source');
  assert.equal(resolvePluginText('onlyEn', 'zh-CN', locales), 'English Only');
  assert.equal(resolvePluginText('raw_key', 'ja', locales), 'raw_key');
});

test('normalizeSourceError maps unknown errors to unavailable', () => {
  assert.equal(normalizeSourceError('rate_limited'), 'rate_limited');
  assert.equal(normalizeSourceError(new Error('timeout')), 'timeout');
  assert.equal(normalizeSourceError('something_else'), 'unavailable');
});

test('resolveCollectionProvider matches collections without hardcoded UI checks', () => {
  const providers = [{
    id: 'youtube',
    label: 'YouTube',
    badgeIcon: 'yt',
    matchCollection: (col) => col.source === 'youtube-playlist' || col.source === 'youtube-channel',
    canonicalId: () => 'col_yt',
  }];
  assert.equal(resolveCollectionProvider({ source: 'youtube-playlist' }, providers)?.id, 'youtube');
  assert.equal(resolveCollectionProvider({ source: 'manual' }, providers), null);
});
