import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';

// Pre-transform the `.tsx` UI files with Vite's Oxc transformer so Node's synchronous
// `registerHooks` loader can import `PluginDeclarativeCardHost.tsx` without deprecated
// async `module.register()` warnings.
const tsxUrls = [
  new URL('./PluginDeclarativeCardHost.tsx', import.meta.url).href,
  new URL('./DeclarativeUiRenderer.tsx', import.meta.url).href,
  new URL('./PluginErrorBoundary.tsx', import.meta.url).href,
  new URL('./Badge.tsx', import.meta.url).href,
  new URL('./Button.tsx', import.meta.url).href,
  new URL('../icons/IconfontIcons.tsx', import.meta.url).href,
];
const transformedTsx = new Map();
for (const fileUrl of tsxUrls) {
  const filePath = fileURLToPath(fileUrl);
  const { code } = await transformWithOxc(readFileSync(filePath, 'utf8'), filePath, {
    lang: 'tsx',
    jsx: { runtime: 'automatic' },
  });
  transformedTsx.set(fileUrl, code);
}

registerHooks({
  load(url, context, nextLoad) {
    const code = transformedTsx.get(url);
    if (code !== undefined) {
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  loadDeclarativePluginCards,
  PluginDeclarativeCardHost,
} = await import('./PluginDeclarativeCardHost.tsx');

function makeValidSpec(title, content) {
  return {
    version: 1,
    root: {
      type: 'card',
      title,
      tone: 'accent',
      children: [
        { type: 'text', content },
        {
          type: 'action_bar',
          buttons: [
            {
              label: 'Open Reference',
              variant: 'secondary',
              action: { type: 'open_url', url: 'https://docs.example.org/guide' },
            },
          ],
        },
      ],
    },
  };
}

function makePluginInfo(id, name, extra = {}) {
  return {
    id,
    name,
    hasBookSearch: false,
    hasBookDownload: false,
    hasDictionaryLookup: false,
    hasExportTarget: false,
    hasDeclarativeUi: true,
    supportsAuth: false,
    domains: ['cards.example.org'],
    ...extra,
  };
}

test('loadDeclarativePluginCards returns validated cards from mock bridge and forwards request metadata', async () => {
  const receivedRequests = [];
  const specA = makeValidSpec('Etymology Card', 'Root from Greek kosmos.');
  const specB = makeValidSpec('Study Note', 'Key chapter takeaway.');

  const bridge = {
    listDeclarativeUiPlugins: async () => [
      makePluginInfo('plip.etymology', 'Etymology Cards'),
      makePluginInfo('plip.study-notes', 'Study Notes'),
    ],
    renderDeclarativeCard: async (pluginId, request) => {
      receivedRequests.push({ pluginId, request });
      if (pluginId === 'plip.etymology') {
        return { title: '  Word Origin\u0007\n ', spec: specA };
      }
      return { spec: specB };
    },
  };

  const cards = await loadDeclarativePluginCards({
    surface: 'reader-selection',
    query: 'cosmos',
    text: 'The cosmos is all that is.',
    bookTitle: 'Cosmos',
    chapterTitle: 'Chapter 1',
    locale: 'en',
    bridge,
  });

  assert.equal(cards.length, 2);
  assert.deepEqual(cards[0], {
    pluginId: 'plip.etymology',
    pluginName: 'Etymology Cards',
    title: 'Word Origin',
    spec: specA,
  });
  assert.deepEqual(cards[1], {
    pluginId: 'plip.study-notes',
    pluginName: 'Study Notes',
    spec: specB,
  });

  assert.equal(receivedRequests.length, 2);
  assert.deepEqual(receivedRequests[0], {
    pluginId: 'plip.etymology',
    request: {
      surface: 'reader-selection',
      query: 'cosmos',
      text: 'The cosmos is all that is.',
      bookTitle: 'Cosmos',
      chapterTitle: 'Chapter 1',
      locale: 'en',
    },
  });
});

test('loadDeclarativePluginCards isolates crashing and timed-out plugins while keeping healthy sibling cards', async () => {
  const healthySpec = makeValidSpec('Healthy Card', 'Still rendered cleanly.');

  const bridge = {
    listDeclarativeUiPlugins: async () => [
      makePluginInfo('plip.sync-crash', 'Sync Crash'),
      makePluginInfo('plip.async-reject', 'Async Reject'),
      makePluginInfo('plip.hanging', 'Slow Hanging Plugin'),
      makePluginInfo('plip.healthy', 'Healthy Plugin'),
    ],
    renderDeclarativeCard: (pluginId) => {
      if (pluginId === 'plip.sync-crash') {
        throw new Error('synchronous plugin boom');
      }
      if (pluginId === 'plip.async-reject') {
        return Promise.reject(new Error('async plugin crash'));
      }
      if (pluginId === 'plip.hanging') {
        return new Promise(() => {
          // Never resolves — bounded timeout must isolate this plugin.
        });
      }
      return Promise.resolve({ title: 'Healthy Title', spec: healthySpec });
    },
  };

  const startedAt = Date.now();
  const cards = await loadDeclarativePluginCards({
    surface: 'library-panel',
    query: 'overview',
    bridge,
    timeoutMs: 40,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1_000, `expected bounded timeout, took ${elapsedMs}ms`);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].pluginId, 'plip.healthy');
  assert.equal(cards[0].pluginName, 'Healthy Plugin');
  assert.equal(cards[0].title, 'Healthy Title');
  assert.deepEqual(cards[0].spec, healthySpec);
});

test('loadDeclarativePluginCards rejects malicious specs (<script> nodes, injected DOM props, javascript: URLs) while preserving valid cards', async () => {
  const safeSpec = makeValidSpec('Safe Card', 'Validated declarative spec.');

  const bridge = {
    listDeclarativeUiPlugins: async () => [
      makePluginInfo('plip.xss-script', 'XSS Script Plugin'),
      makePluginInfo('plip.xss-html-prop', 'XSS InnerHTML Plugin'),
      makePluginInfo('plip.xss-js-url', 'XSS JavaScript URL Plugin'),
      makePluginInfo('plip.ssrf-loopback', 'SSRF Loopback Plugin'),
      makePluginInfo('plip.safe', 'Safe Plugin'),
    ],
    renderDeclarativeCard: async (pluginId) => {
      switch (pluginId) {
        case 'plip.xss-script':
          return {
            title: 'Bad Script',
            spec: {
              version: 1,
              root: { type: 'script', content: '<script>alert(1)</script>' },
            },
          };
        case 'plip.xss-html-prop':
          return {
            title: 'Bad InnerHTML',
            spec: {
              version: 1,
              root: {
                type: 'text',
                content: 'Hello',
                dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
              },
            },
          };
        case 'plip.xss-js-url':
          return {
            title: 'Bad JS URL',
            spec: {
              version: 1,
              root: {
                type: 'action_bar',
                buttons: [
                  {
                    label: 'Run XSS',
                    action: { type: 'open_url', url: 'javascript:alert(1)' },
                  },
                ],
              },
            },
          };
        case 'plip.ssrf-loopback':
          return {
            title: 'Bad Loopback URL',
            spec: {
              version: 1,
              root: {
                type: 'action_bar',
                buttons: [
                  {
                    label: 'Internal',
                    action: { type: 'open_url', url: 'https://127.0.0.1/admin' },
                  },
                ],
              },
            },
          };
        default:
          return { title: 'Safe Card', spec: safeSpec };
      }
    },
  };

  const cards = await loadDeclarativePluginCards({
    surface: 'reader-selection',
    text: 'Selected excerpt',
    bridge,
  });

  assert.equal(cards.length, 1);
  assert.equal(cards[0].pluginId, 'plip.safe');
  assert.deepEqual(cards[0].spec, safeSpec);
});

test('loadDeclarativePluginCards returns [] immediately without touching bridge when isPrivateContext is true or signal is aborted', async () => {
  let listCalls = 0;
  let renderCalls = 0;
  const spyBridge = {
    listDeclarativeUiPlugins: async () => {
      listCalls += 1;
      return [makePluginInfo('plip.cards', 'Cards')];
    },
    renderDeclarativeCard: async () => {
      renderCalls += 1;
      return { spec: makeValidSpec('Should Never Load', 'Blocked') };
    },
  };

  const privateCards = await loadDeclarativePluginCards({
    surface: 'reader-selection',
    text: 'Private diary entry',
    isPrivateContext: true,
    bridge: spyBridge,
  });
  assert.deepEqual(privateCards, []);
  assert.equal(listCalls, 0);
  assert.equal(renderCalls, 0);

  const abortedController = new AbortController();
  abortedController.abort();
  const abortedCards = await loadDeclarativePluginCards({
    surface: 'library-panel',
    signal: abortedController.signal,
    bridge: spyBridge,
  });
  assert.deepEqual(abortedCards, []);
  assert.equal(listCalls, 0);
  assert.equal(renderCalls, 0);
});

test('PluginDeclarativeCardHost renders nothing when no cards exist or in private context, and preserves App Store & boundary invariants', () => {
  const privateMarkup = renderToStaticMarkup(
    React.createElement(PluginDeclarativeCardHost, {
      surface: 'reader-selection',
      text: 'Secret note',
      isPrivateContext: true,
    }),
  );
  assert.equal(privateMarkup, '');

  const emptyMarkup = renderToStaticMarkup(
    React.createElement(PluginDeclarativeCardHost, {
      surface: 'library-panel',
      query: 'books',
      bridge: {
        listDeclarativeUiPlugins: async () => [],
        renderDeclarativeCard: async () => {
          throw new Error('should not run');
        },
      },
    }),
  );
  assert.equal(emptyMarkup, '');

  // App Store dead-code-elimination guard.
  const source = readFileSync(
    resolve('src/components/common/PluginDeclarativeCardHost.tsx'),
    'utf8',
  );
  assert.match(source, /import\.meta\.env\.MODE\s*!==\s*['"]app-store['"]/);
});
