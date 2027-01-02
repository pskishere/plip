import assert from 'node:assert/strict';
import test from 'node:test';
import {
  embedTextsLocally,
  getLocalEmbedStatus,
  isLocalEmbedSupported,
  normalizeLocalEmbedModelName,
  shutdownLocalEmbed,
} from './localEmbed.ts';
import { mockRuntime } from './testRuntimeMock.mjs';

test('isLocalEmbedSupported returns false on Web/iOS/Android and true on desktop Tauri', (t) => {
  mockRuntime(t, {
    windowValue: undefined,
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });
  assert.equal(isLocalEmbedSupported(), false);

  Object.defineProperty(globalThis, 'window', {
    value: {},
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalEmbedSupported(), false);

  Object.defineProperty(globalThis, 'window', {
    value: { __TAURI_INTERNALS__: {} },
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalEmbedSupported(), true);

  for (const desktopNav of [
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 0 },
    { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', maxTouchPoints: 0 },
  ]) {
    Object.defineProperty(globalThis, 'navigator', {
      value: desktopNav,
      configurable: true,
      writable: true,
    });
    assert.equal(isLocalEmbedSupported(), true);
  }

  for (const mobileNav of [
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5 },
  ]) {
    Object.defineProperty(globalThis, 'navigator', {
      value: mobileNav,
      configurable: true,
      writable: true,
    });
    assert.equal(isLocalEmbedSupported(), false, `expected unsupported for UA ${mobileNav.userAgent}`);
  }
});

test('fallback status outside Tauri and on mobile returns unsupported stub without invoking IPC', async (t) => {
  mockRuntime(t, {
    windowValue: undefined,
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });

  const webStatus = await getLocalEmbedStatus();
  assert.equal(webStatus.supported, false);
  assert.equal(webStatus.ready, false);
  assert.equal(webStatus.runtimeReady, false);
  assert.equal(webStatus.modelReady, false);
  assert.equal(webStatus.running, false);
  assert.deepEqual(webStatus.availableModels, []);

  await assert.doesNotReject(shutdownLocalEmbed());
  await assert.rejects(embedTextsLocally(['hello world']), /local_embed_unsupported/);

  let invoked = false;
  Object.defineProperty(globalThis, 'window', {
    value: {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          invoked = true;
          throw new Error('should not be called on mobile');
        },
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
    configurable: true,
    writable: true,
  });

  const iosStatus = await getLocalEmbedStatus();
  assert.equal(iosStatus.supported, false);
  await assert.doesNotReject(shutdownLocalEmbed());
  await assert.rejects(embedTextsLocally(['hello iOS']), /local_embed_unsupported/);
  assert.equal(invoked, false);
});

test('empty-batch fast path returns immediately without invoking Tauri IPC', async (t) => {
  let invoked = false;
  mockRuntime(t, {
    windowValue: {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          invoked = true;
          throw new Error('IPC should not run for empty batch');
        },
      },
    },
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });

  const resDefault = await embedTextsLocally([]);
  assert.deepEqual(resDefault, { modelName: '', dimensions: 0, embeddings: [] });

  const resNamed = await embedTextsLocally([], { modelName: '  bge-m3-Q4_K_M.gguf  ' });
  assert.deepEqual(resNamed, { modelName: 'bge-m3-Q4_K_M.gguf', dimensions: 0, embeddings: [] });
  assert.equal(invoked, false);
});

test('model selection validation rejects path traversal and non-gguf names before IPC', async (t) => {
  let invoked = false;
  mockRuntime(t, {
    windowValue: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => {
          invoked = true;
          return {
            cmd,
            args,
            modelName: args?.modelName ?? 'bge-m3.gguf',
            dimensions: 2,
            embeddings: [[0.6, 0.8]],
          };
        },
      },
    },
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });

  assert.equal(normalizeLocalEmbedModelName(undefined), null);
  assert.equal(normalizeLocalEmbedModelName(null), null);
  assert.equal(normalizeLocalEmbedModelName('   '), null);
  assert.equal(normalizeLocalEmbedModelName(' bge-m3.gguf '), 'bge-m3.gguf');
  assert.equal(
    normalizeLocalEmbedModelName('nomic-embed-text-v1.5.Q4_K_M.GGUF'),
    'nomic-embed-text-v1.5.Q4_K_M.GGUF',
  );

  for (const badModel of [
    '../bge-m3.gguf',
    '..\\bge-m3.gguf',
    'nested/bge-m3.gguf',
    'nested\\bge-m3.gguf',
    'C:bge-m3.gguf',
    'bge..m3.gguf',
    '.gguf',
    '.hidden.gguf',
    'model.bin',
    'bge-m3.gguf.part',
    'bge-m3.part.gguf',
    'bge-m3.tmp.gguf',
    'bad\0.gguf',
  ]) {
    assert.throws(
      () => normalizeLocalEmbedModelName(badModel),
      /local_embed_invalid_model_name/,
      `expected rejection for ${badModel}`,
    );
    await assert.rejects(
      embedTextsLocally(['hello'], { modelName: badModel }),
      /local_embed_invalid_model_name/,
    );
    await assert.rejects(
      embedTextsLocally([], { modelName: badModel }),
      /local_embed_invalid_model_name/,
    );
  }
  assert.equal(invoked, false);

  // Valid desktop call forwards trimmed modelName and default normalize: true
  const response = await embedTextsLocally(['hello'], { modelName: '  bge-m3.gguf  ' });
  assert.equal(invoked, true);
  assert.equal(response.modelName, 'bge-m3.gguf');
  assert.equal(response.dimensions, 2);
  assert.deepEqual(response.embeddings, [[0.6, 0.8]]);
});
