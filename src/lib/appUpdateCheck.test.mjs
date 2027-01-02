import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLatestPlatformBuild,
  isReleaseNewer,
  parseUpdaterVersion,
  pickReleaseDownloadUrl,
  releaseDismissKey,
  summarizeReleaseNotes,
} from './appUpdateCheck.ts';

test('parseUpdaterVersion parses semver, prerelease, and Tauri build suffixes', () => {
  assert.deepEqual(parseUpdaterVersion('1.0.3+build.152'), {
    version: '1.0.3',
    build: '152',
    prerelease: null,
  });
  assert.deepEqual(parseUpdaterVersion('v1.2.0-beta.1'), {
    version: '1.2.0',
    build: null,
    prerelease: 'beta.1',
  });
  assert.deepEqual(parseUpdaterVersion('1.0.2'), {
    version: '1.0.2',
    build: null,
    prerelease: null,
  });
});

test('isReleaseNewer compares semver and same-version build numbers accurately', () => {
  assert.equal(isReleaseNewer('1.0.3', null, '1.0.2', 148), true);
  assert.equal(isReleaseNewer('1.0.2', 149, '1.0.2', 148), true);
  assert.equal(isReleaseNewer('1.0.2+build.150', null, '1.0.2', 148), true);
  assert.equal(isReleaseNewer('1.0.2', 148, '1.0.2', 148), false);
  assert.equal(isReleaseNewer('1.0.2', 147, '1.0.2', 148), false);
  assert.equal(isReleaseNewer('1.0.1', 999, '1.0.2', 148), false);
  assert.equal(isReleaseNewer('1.0.2', null, '1.0.2-beta.1', null), true);
  // Normalizes Android versionCode offset automatically
  assert.equal(isReleaseNewer('1.0.2', 1000150, '1.0.2', 148), true);
});

test('extractLatestPlatformBuild resolves highest build for desktop and android releases', () => {
  const release = {
    version: '1.0.3',
    platforms: {
      'darwin-aarch64': { build: 152 },
      'darwin-x86_64': { build: 151 },
      'windows-x86_64': { build: 153 },
    },
    android: { build: 1000154 },
    android_eink: { build: 1000155 },
  };
  assert.equal(extractLatestPlatformBuild(release, 'macos'), '152');
  assert.equal(extractLatestPlatformBuild(release, 'windows'), '153');
  assert.equal(extractLatestPlatformBuild(release, 'android'), '154');
  assert.equal(extractLatestPlatformBuild(release, 'android_eink'), '155');
  assert.equal(extractLatestPlatformBuild(release, 'ios'), null);
});

test('pickReleaseDownloadUrl prefers domestic mirror when route=cn and falls back safely', () => {
  const release = {
    version: '1.0.3',
    downloads: { macos: 'https://github.com/pskishere/plip/releases/download/v1.0.3/Plip.dmg' },
    downloads_cn: { macos: 'https://plip.ycheung.cn/downloads/Plip.dmg' },
  };
  assert.equal(pickReleaseDownloadUrl(release, 'macos', 'cn'), 'https://plip.ycheung.cn/downloads/Plip.dmg');
  assert.equal(
    pickReleaseDownloadUrl(release, 'macos', 'official'),
    'https://github.com/pskishere/plip/releases/download/v1.0.3/Plip.dmg',
  );
  assert.equal(pickReleaseDownloadUrl(release, 'ios', 'cn'), 'https://plip.ycheung.cn/');
});

test('summarizeReleaseNotes strips markdown decoration and releaseDismissKey stays stable', () => {
  assert.equal(
    summarizeReleaseNotes('## Highlights\n- Faster page curl\n- Better **keyboard** sync\n- Third line'),
    'Highlights · Faster page curl',
  );
  assert.equal(releaseDismissKey('1.0.3+build.152'), '1.0.3#152');
  assert.equal(releaseDismissKey('v1.0.3', 1000152), '1.0.3#152');
});
