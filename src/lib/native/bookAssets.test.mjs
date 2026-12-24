import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBookAssetUrl } from './bookAssets.ts';

test('local book assets get a fresh URL after downloading on macOS and Windows', () => {
  const stored = 'plipasset://book_abc/image.jpg';
  const previousWindow = globalThis.window;
  try {
    for (const origin of ['plipasset://localhost', 'http://plipasset.localhost']) {
      globalThis.window = {
        __TAURI_INTERNALS__: {
          convertFileSrc: (path, protocol) => {
            assert.equal(protocol, 'plipasset');
            return `${origin}/${encodeURIComponent(path)}`;
          },
        },
      };
      const resolved = `${origin}/book_abc%2Fimage.jpg`;
      assert.equal(resolveBookAssetUrl(stored), resolved);
      assert.equal(resolveBookAssetUrl(stored, 42), `${resolved}?v=42`);
      assert.equal(resolveBookAssetUrl(`${resolved}?v=42`), `${resolved}?v=42`);
      assert.equal(resolveBookAssetUrl(`${resolved}?v=42`, 43), `${resolved}?v=43`);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('refreshing book assets leaves other image URLs unchanged', () => {
  for (const source of [
    'https://example.com/image.jpg?v=original',
    'https://plipasset.localhost.example.com/image.jpg',
    'data:image/png;base64,abc',
    'blob:https://example.com/example',
    'plipcomic://localhost/book_abc%2F0?extension=jpg',
  ]) {
    assert.equal(resolveBookAssetUrl(source, 42), source);
  }
});
