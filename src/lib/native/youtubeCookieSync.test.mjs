import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  filterYoutubeCookieJar,
  installYoutubeCookieJar,
} from '../../../scripts/sync-plip-youtube-cookies.mjs';

test('filterYoutubeCookieJar keeps only YouTube/Google cookies and detects HttpOnly primary session cookies', () => {
  const sample = [
    '# Netscape HTTP Cookie File',
    '.example.com\tTRUE\t/\tTRUE\t2147483647\tSESSION\tignore-me',
    '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tsecret-sid',
    '.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tsecret-sapisid',
    '.google.com\tTRUE\t/\tTRUE\t2147483647\tNID\tgoogle-nid',
    '.youtube.com\tTRUE\t/tv\tTRUE\t2147483647\tLOGIN_INFO\twrong-path',
  ].join('\n');

  const result = filterYoutubeCookieJar(sample);
  assert.equal(result.signedIn, true);
  assert.equal(result.kept.length, 4);
  assert.equal(result.youtubeCount, 3);
  assert.deepEqual(result.primaryCookies, ['SAPISID', 'SID']);
  assert.ok(result.kept.every((line) => !line.includes('example.com')));
});

test('installYoutubeCookieJar rejects 3P-only jars without overwriting an existing valid jar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plip-yt-skill-test-'));
  const target = join(dir, 'youtube-cookies.txt');
  try {
    writeFileSync(target, '# existing valid jar\n', 'utf8');
    const stale3pOnly = [
      '# Netscape HTTP Cookie File',
      '.youtube.com\tTRUE\t/\tTRUE\t2147483647\t__Secure-3PSID\t3p-only',
      '.youtube.com\tTRUE\t/\tTRUE\t2147483647\tVISITOR_INFO1_LIVE\tvisitor',
    ].join('\n');

    assert.throws(() => installYoutubeCookieJar(stale3pOnly, target), /No primary YouTube session cookies/);
    assert.equal(readFileSync(target, 'utf8'), '# existing valid jar\n');

    const valid = [
      '# Netscape HTTP Cookie File',
      '.medium.com\tTRUE\t/\tTRUE\t2147483647\tsid\tdrop-other-site',
      '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\t__Secure-1PSID\tvalid-token',
    ].join('\n');

    const installed = installYoutubeCookieJar(valid, target, 'unit-test');
    assert.equal(installed.totalCookies, 1);
    assert.deepEqual(installed.primaryCookies, ['__Secure-1PSID']);

    const written = readFileSync(target, 'utf8');
    assert.match(written, /^# Netscape HTTP Cookie File\n# Imported by unit-test\n/);
    assert.ok(written.includes('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\t__Secure-1PSID\tvalid-token'));
    assert.ok(!written.includes('medium.com'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(target).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
