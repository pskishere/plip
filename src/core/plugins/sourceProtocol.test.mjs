import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diffPluginPermissions,
  isSafeRelativeEntry,
  matchUrlPattern,
  normalizeSourceError,
  resolveCollectionProvider,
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

test('validateSourceManifest accepts valid manifests and rejects invalid fields or unsafe patterns', () => {
  assert.equal(validateSourceManifest(baseManifest).ok, true);
  assert.equal(
    validateSourceManifest({
      ...baseManifest,
      auth: {
        type: 'webview-cookies',
        loginUrl: 'https://accounts.google.com/ServiceLogin',
        cookieDomains: ['.youtube.com'],
        signedInCookies: ['SAPISID'],
      },
    }).ok,
    true,
  );
  assert.equal(
    validateSourceManifest({
      ...baseManifest,
      auth: {
        type: 'form',
        fields: [{ name: 'email', type: 'email', label: 'Email' }],
      },
    }).ok,
    true,
  );

  const invalidCases = [
    { ...baseManifest, id: '../bad' },
    { ...baseManifest, name: '   ' },
    { ...baseManifest, version: 'not-semver' },
    { ...baseManifest, platforms: ['windows95'] },
    { ...baseManifest, capabilities: ['shell-exec'] },
    { ...baseManifest, domains: [] },
    { ...baseManifest, domains: ['*'] },
    { ...baseManifest, assetDomains: ['localhost'] },
    { ...baseManifest, urlMatchPatterns: ['http://youtube.com/*'] },
    { ...baseManifest, entry: '../escape.js' },
    { ...baseManifest, auth: { type: 'webview-cookies', loginUrl: 'http://insecure.example/login', cookieDomains: ['.a.com'], signedInCookies: ['S'] } },
    { ...baseManifest, auth: { type: 'form', fields: [] } },
  ];
  for (const candidate of invalidCases) {
    assert.equal(validateSourceManifest(candidate).ok, false);
  }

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
});
