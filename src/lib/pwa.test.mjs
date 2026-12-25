import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  detectIosInstallable,
  detectStandaloneMode,
  INSTALL_DISMISS_TTL_MS,
  isInstallDismissedAt,
  resolveLaunchFiles,
} from './pwa.ts';

test('detectStandaloneMode detects display-mode standalone, minimal-ui, and iOS navigator.standalone', () => {
  assert.equal(detectStandaloneMode({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
  assert.equal(
    detectStandaloneMode({
      matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }),
      navigator: {},
    }),
    true,
  );
  assert.equal(
    detectStandaloneMode({
      matchMedia: (q) => ({ matches: q === '(display-mode: minimal-ui)' }),
      navigator: {},
    }),
    true,
  );
  assert.equal(
    detectStandaloneMode({
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: true },
    }),
    true,
  );
});

test('detectIosInstallable identifies iPhone/iPad Safari only when not already standalone', () => {
  const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
  const ipadDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
  const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
  assert.equal(detectIosInstallable(iphoneUa, 5, false), true);
  assert.equal(detectIosInstallable(iphoneUa, 5, true), false);
  assert.equal(detectIosInstallable(ipadDesktopUa, 5, false), true);
  assert.equal(detectIosInstallable(macUa, 0, false), false);
});

test('isInstallDismissedAt expires after the dismissal TTL and ignores malformed values', () => {
  const now = 1_700_000_000_000;
  assert.equal(isInstallDismissedAt(null, now), false);
  assert.equal(isInstallDismissedAt('not-a-number', now), false);
  assert.equal(isInstallDismissedAt('0', now), false);
  assert.equal(isInstallDismissedAt(String(now - 1000), now), true);
  assert.equal(isInstallDismissedAt(String(now - INSTALL_DISMISS_TTL_MS - 1), now), false);
});

test('resolveLaunchFiles extracts File instances and skips unreadable handles', async () => {
  const goodFile = new File(['hello'], 'book.epub', { type: 'application/epub+zip' });
  const files = await resolveLaunchFiles({
    files: [
      { kind: 'file', name: 'book.epub', getFile: async () => goodFile },
      { kind: 'file', name: 'broken.pdf', getFile: async () => { throw new Error('denied'); } },
      { kind: 'directory' },
    ],
  });
  assert.deepEqual(files, [goodFile]);
  assert.deepEqual(await resolveLaunchFiles(undefined), []);
});

test('all localized PWA webmanifests are valid JSON with matching core fields and file handlers', () => {
  const manifests = [
    ['../../public/manifest.webmanifest', 'zh-CN'],
    ['../../public/manifest.zh-TW.webmanifest', 'zh-TW'],
    ['../../public/manifest.en.webmanifest', 'en'],
    ['../../public/manifest.ja.webmanifest', 'ja'],
  ];
  for (const [relPath, expectedLang] of manifests) {
    const manifest = JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'));
    assert.equal(manifest.name, 'Plip');
    assert.equal(manifest.lang, expectedLang);
    assert.equal(manifest.id, './plip');
    assert.equal(manifest.start_url, './');
    assert.equal(manifest.scope, './');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
    assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'));
    assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length >= 2);
    assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);
    assert.ok(Array.isArray(manifest.file_handlers) && manifest.file_handlers.length === 1);
    const accept = manifest.file_handlers[0].accept;
    assert.ok(accept['application/epub+zip']?.includes('.epub'));
    assert.ok(accept['application/pdf']?.includes('.pdf'));
    assert.ok(accept['application/vnd.comicbook+zip']?.includes('.cbz'));
  }
});
