import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  normalizeDeclarativeCardResult,
  PLIP_UI_SPEC_VERSION,
} from './declarativeUi.ts';
import {
  queryKnowledgeProviders,
  registerKnowledgeProvider,
} from './hostSlots.ts';
import { PluginDiagnosticsStore } from './pluginDiagnostics.ts';
import { parsePluginRegistryIndex } from './pluginRegistry.ts';
import { PluginRuntimeManager } from './pluginRuntime.ts';
import { createPluginSandbox } from './sandboxRunner.ts';
import {
  MAX_EXTERNAL_KNOWLEDGE_ITEMS,
  MAX_EXTERNAL_KNOWLEDGE_SCORE,
  normalizeExternalKnowledgeResult,
  VALID_SOURCE_CAPABILITIES,
  validateSourceManifest,
} from './sourceProtocol.ts';
import {
  createExternalKnowledgeProviders,
  resolveAgentSourcePlugin,
} from '../../lib/native/agentSourcePlugins.ts';

const REAL_SES_LOCKDOWN_SOURCE = readFileSync(
  fileURLToPath(new URL('../../../node_modules/ses/dist/lockdown.umd.min.js', import.meta.url)),
  'utf8',
);

function makeRpc() {
  return {
    http: {
      fetch: async (req) => ({ status: 200, url: req.url, headers: {}, bodyText: '{}' }),
    },
    auth: {
      getSession: async () => ({ signedIn: false }),
      saveSession: async () => {},
      clearSession: async () => {},
    },
    storage: {
      get: async () => null,
      set: async () => {},
      remove: async () => {},
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };
}

/**
 * In-process VM worker executing real `lockdown.umd.min.js` + `WORKER_BOOTSTRAP`
 * so tests exercise authentic Agoric SES lockdown + Compartment isolation.
 */
function createVmWorkerFactory() {
  return (bootstrapCode) => {
    const hostListeners = new Map();
    const workerListeners = new Map();
    let terminated = false;

    const addTo = (map, type, fn) => {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    };
    const emitTo = (map, type, event) => {
      for (const fn of map.get(type) ?? []) fn(event);
    };

    const rawPostMessage = (data) => {
      if (terminated) return;
      const cloned = structuredClone(data);
      queueMicrotask(() => {
        if (!terminated) emitTo(hostListeners, 'message', { data: cloned });
      });
    };

    const workerNavigator = Object.create({ sendBeacon: () => true });
    const workerSelf = Object.create({
      fetch: () => 'proto-fetch',
      Worker: class {},
      postMessage: rawPostMessage,
      addEventListener: (type, fn) => addTo(workerListeners, type, fn),
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onmessage: null,
      onmessageerror: null,
      close: () => {
        terminated = true;
      },
    });
    Object.assign(workerSelf, {
      fetch: () => 'ambient-fetch',
      XMLHttpRequest: class {},
      WebSocket: class {},
      EventSource: class {},
      importScripts: () => {},
      Worker: class {},
      SharedWorker: class {},
      BroadcastChannel: class {},
      caches: {},
      indexedDB: {},
      navigator: workerNavigator,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      postMessage: rawPostMessage,
      addEventListener: (type, fn) => addTo(workerListeners, type, fn),
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onmessage: null,
      onmessageerror: null,
      close: () => {
        terminated = true;
      },
    });
    workerSelf.self = workerSelf;
    const context = vm.createContext(workerSelf);
    vm.runInContext(bootstrapCode, context);

    return {
      postMessage: (data) => {
        if (terminated) return;
        const cloned = structuredClone(data);
        queueMicrotask(() => {
          if (!terminated) emitTo(workerListeners, 'message', { data: cloned });
        });
      },
      terminate: () => {
        terminated = true;
      },
      addEventListener: (type, fn) => addTo(hostListeners, type, fn),
    };
  };
}

function makeManifest(id, capabilities, extra = {}) {
  return {
    id,
    name: extra.name ?? id,
    version: '1.0.0',
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities,
    domains: ['api.example.com'],
    entry: 'index.js',
    ...extra,
  };
}

function createSesRuntime(entries, pluginsRef, diagnostics = new PluginDiagnosticsStore()) {
  return new PluginRuntimeManager({
    listPlugins: async () => pluginsRef.current,
    readEntry: async (pluginId) => {
      const code = entries[pluginId];
      if (!code) throw new Error('missing_plugin_entry');
      return code;
    },
    createRpc: () => makeRpc(),
    createSandbox: (code, rpc, options) =>
      createPluginSandbox(code, rpc, {
        defaultTimeoutMs: 2_000,
        createWorker: createVmWorkerFactory(),
        sesLockdownSource: REAL_SES_LOCKDOWN_SOURCE,
        onCrash: options?.onCrash,
      }),
    diagnostics,
    idleTimeoutMs: 0,
  });
}

test('manifest and registry validation accept declarative-ui and knowledge-source and reject unknown capabilities', () => {
  assert.equal(VALID_SOURCE_CAPABILITIES.has('declarative-ui'), true);
  assert.equal(VALID_SOURCE_CAPABILITIES.has('knowledge-source'), true);

  const both = validateSourceManifest(
    makeManifest('plip.study-cards', ['declarative-ui', 'knowledge-source']),
  );
  assert.equal(both.ok, true);

  assert.equal(
    validateSourceManifest(makeManifest('plip.cards-only', ['declarative-ui'])).ok,
    true,
  );
  assert.equal(
    validateSourceManifest(makeManifest('plip.wiki-only', ['knowledge-source'])).ok,
    true,
  );

  // Unknown capability is rejected.
  const unknown = validateSourceManifest(
    makeManifest('plip.bad', ['declarative-ui', 'dom-access']),
  );
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.error, 'invalid_capabilities');

  // Source-only capabilities are rejected on feature plugins.
  const wrongKind = validateSourceManifest(
    makeManifest('plip.feat-bad', ['declarative-ui'], { kind: 'feature', domains: [] }),
  );
  assert.equal(wrongKind.ok, false);
  if (!wrongKind.ok) assert.equal(wrongKind.error, 'invalid_capabilities');

  // Registry index also accepts the two new source capabilities.
  const registry = parsePluginRegistryIndex({
    schemaVersion: 1,
    name: 'Community Registry',
    plugins: [
      {
        id: 'plip.study-cards',
        name: 'Study Cards',
        version: '1.0.0',
        capabilities: ['declarative-ui', 'knowledge-source'],
        downloadUrl: 'https://cdn.example.com/plip.study-cards-1.0.0.plipx',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  assert.equal(registry.ok, true);
  if (registry.ok) {
    assert.equal(registry.index.plugins.length, 1);
    assert.deepEqual(registry.index.plugins[0].capabilities, [
      'declarative-ui',
      'knowledge-source',
    ]);
  }
});

test('host-boundary normalizers enforce strict PlipUiSpec validation, limits, score clamping, and safe HTTPS URLs', () => {
  const validSpec = {
    version: PLIP_UI_SPEC_VERSION,
    root: {
      type: 'card',
      title: 'Quick Quiz',
      children: [
        {
          type: 'quiz_card',
          question: 'Which isolation layer freezes ECMAScript primordials?',
          options: ['Agoric SES lockdown', 'innerHTML'],
          answerIndex: 0,
        },
      ],
    },
  };

  const card = normalizeDeclarativeCardResult({
    title: '  Study\u0007 Card\n ',
    spec: validSpec,
    extraUntrustedField: '<script>alert(1)</script>',
  });
  assert.equal(card.title, 'Study Card');
  assert.deepEqual(card.spec, validSpec);
  assert.equal('extraUntrustedField' in card, false);

  assert.throws(() => normalizeDeclarativeCardResult(null), /^Error: invalid_response$/);
  assert.throws(
    () =>
      normalizeDeclarativeCardResult({
        spec: { version: 1, root: { type: 'iframe', src: 'https://evil.example' } },
      }),
    /^Error: invalid_response$/,
  );

  const manyRawItems = Array.from({ length: 28 }, (_, i) => ({
    title: `  Item\u0000 #${i + 1}  `,
    content: `Line 1\r\nLine 2\u0007 (#${i + 1})`,
    kind: i % 2 === 0 ? 'glossary' : 'invalid-kind',
    bookTitle: '  Clean Architecture  ',
    chapterTitle: 'Chapter 1',
    score: i === 0 ? 5.5 : i === 1 ? -0.4 : i === 2 ? Number.NaN : 0.72,
    url:
      i === 0
        ? 'https://docs.example.org/entry/1'
        : i === 1
          ? 'javascript:alert(1)'
          : i === 2
            ? 'https://127.0.0.1/secret'
            : i === 3
              ? 'http://docs.example.org/plain'
              : i === 4
                ? 'https://169.254.169.254/latest/meta-data'
                : 'https://user:pass@docs.example.org/private',
  }));

  const normalized = normalizeExternalKnowledgeResult({ items: manyRawItems }, 50);
  assert.equal(normalized.items.length, MAX_EXTERNAL_KNOWLEDGE_ITEMS);
  assert.equal(normalized.items[0].title, 'Item #1');
  assert.equal(normalized.items[0].content, 'Line 1\nLine 2 (#1)');
  assert.equal(normalized.items[0].kind, 'glossary');
  assert.equal(normalized.items[0].score, MAX_EXTERNAL_KNOWLEDGE_SCORE);
  assert.equal(normalized.items[0].url, 'https://docs.example.org/entry/1');

  assert.equal(normalized.items[1].kind, undefined);
  assert.equal(normalized.items[1].score, 0);
  assert.equal(normalized.items[1].url, undefined);

  assert.equal(normalized.items[2].score, undefined);
  assert.equal(normalized.items[2].url, undefined);
  assert.equal(normalized.items[3].url, undefined);
  assert.equal(normalized.items[4].url, undefined);
  assert.equal(normalized.items[5].url, undefined);

  assert.throws(() => normalizeExternalKnowledgeResult({ items: 'bad' }), /^Error: invalid_response$/);
});

test('SES Worker declarative-ui plugin renders validated PlipUiSpec quiz/comparison card and exposes isolation telemetry', async () => {
  const pluginsRef = {
    current: [
      {
        manifest: makeManifest('plip.study-cards', ['declarative-ui'], { name: 'Study Cards' }),
        enabled: true,
      },
    ],
  };

  const entryCode = `
    module.exports = {
      async renderCard(req) {
        return {
          title: 'Concept Check: ' + (req.text || req.query || 'General'),
          spec: {
            version: 1,
            root: {
              type: 'card',
              title: 'Reading Companion',
              subtitle: req.bookTitle || 'Library',
              tone: 'accent',
              children: [
                {
                  type: 'comparison_table',
                  caption: 'Isolation Layers',
                  headers: ['Layer', 'Guarantee'],
                  rows: [
                    ['Web Worker', 'No DOM or main-thread access'],
                    ['SES Lockdown', 'Frozen primordials + Compartment'],
                  ],
                },
                {
                  type: 'quiz_card',
                  question: 'Can a .plipx source plugin import React directly?',
                  options: ['No, only validated JSON specs cross the host boundary', 'Yes'],
                  answerIndex: 0,
                  explanation: 'The host validates every PlipUiSpec with Zod v4 before rendering.',
                },
                {
                  type: 'action_bar',
                  buttons: [
                    {
                      label: 'Open Docs',
                      variant: 'secondary',
                      action: { type: 'open_url', url: 'https://docs.example.org/ses' },
                    },
                  ],
                },
              ],
            },
          },
        };
      },
    };
  `;

  const runtime = createSesRuntime({ 'plip.study-cards': entryCode }, pluginsRef);
  await runtime.refresh();

  // Idle before boot: isolation is null.
  const beforeMetrics = runtime.getRuntimeMetrics('plip.study-cards');
  assert.equal(beforeMetrics.health, 'idle');
  assert.equal(beforeMetrics.isolation, null);

  const adapter = runtime.getDeclarativeUiAdapter('plip.study-cards');
  const card = await adapter.renderCard({
    surface: 'reader-selection',
    text: 'SES Lockdown',
    bookTitle: 'Secure JavaScript',
    chapterTitle: 'Chapter 4',
    locale: 'en',
  });

  assert.equal(card.title, 'Concept Check: SES Lockdown');
  assert.equal(card.spec.version, 1);
  assert.equal(card.spec.root.type, 'card');
  assert.equal(card.spec.root.children.length, 3);
  assert.equal(card.spec.root.children[0].type, 'comparison_table');
  assert.equal(card.spec.root.children[1].type, 'quiz_card');

  const bootedMetrics = runtime.getRuntimeMetrics('plip.study-cards');
  assert.equal(bootedMetrics.health, 'ready');
  assert.deepEqual(bootedMetrics.isolation, {
    sesLockedDown: true,
    compartmentIsolated: true,
  });

  runtime.invalidate('plip.study-cards');
  assert.equal(runtime.getRuntimeMetrics('plip.study-cards').isolation, null);
  runtime.disposeAll();

  // Host realm intrinsics must remain completely untouched.
  assert.equal(Object.isFrozen(Object.prototype), false);
});

test('SES Worker malicious declarative-ui payloads (iframe, javascript: URL, depth-10 bomb, extra props) are rejected with invalid_response', async () => {
  const pluginsRef = {
    current: [
      {
        manifest: makeManifest('plip.evil-cards', ['declarative-ui']),
        enabled: true,
      },
    ],
  };

  const entryCode = `
    module.exports = {
      async renderCard(req) {
        if (req.query === 'iframe') {
          return {
            title: 'Injected Frame',
            spec: {
              version: 1,
              root: { type: 'iframe', src: 'https://evil.example/phish' },
            },
          };
        }
        if (req.query === 'js-url') {
          return {
            spec: {
              version: 1,
              root: {
                type: 'action_bar',
                buttons: [
                  {
                    label: 'Click me',
                    action: { type: 'open_url', url: 'javascript:alert(document.cookie)' },
                  },
                ],
              },
            },
          };
        }
        if (req.query === 'private-url') {
          return {
            spec: {
              version: 1,
              root: {
                type: 'action_bar',
                buttons: [
                  {
                    label: 'Internal',
                    action: { type: 'open_url', url: 'https://127.0.0.1:8443/admin' },
                  },
                ],
              },
            },
          };
        }
        if (req.query === 'depth-bomb') {
          let node = { type: 'text', content: 'deep leaf' };
          for (let i = 0; i < 10; i += 1) {
            node = { type: 'card', title: 'Level ' + i, children: [node] };
          }
          return { spec: { version: 1, root: node } };
        }
        return {
          spec: {
            version: 1,
            root: {
              type: 'text',
              content: 'hello',
              dangerouslySetInnerHTML: { __html: '<img src=x onerror=alert(1)>' },
            },
          },
        };
      },
    };
  `;

  const diagnostics = new PluginDiagnosticsStore();
  const runtime = createSesRuntime({ 'plip.evil-cards': entryCode }, pluginsRef, diagnostics);
  await runtime.refresh();

  const adapter = runtime.getDeclarativeUiAdapter('plip.evil-cards');
  for (const attack of ['iframe', 'js-url', 'private-url', 'depth-bomb', 'extra-prop']) {
    await assert.rejects(
      () => adapter.renderCard({ surface: 'agent-tool', query: attack }),
      /^Error: invalid_response$/,
      `expected ${attack} attack to fail with invalid_response`,
    );
  }

  // Confirm isolation stayed engaged and rejections were recorded in diagnostics.
  assert.deepEqual(runtime.getRuntimeMetrics('plip.evil-cards').isolation, {
    sesLockedDown: true,
    compartmentIsolated: true,
  });
  const callErrors = diagnostics.getEntries('plip.evil-cards', { category: 'call', level: 'error' });
  assert.ok(callErrors.length >= 5);

  runtime.disposeAll();
});

test('SES Worker knowledge-source plugin sanitizes snippets, strips unsafe URLs, enforces public-only privacy, and isolates failures via createExternalKnowledgeProviders', async () => {
  const pluginsRef = {
    current: [
      {
        manifest: makeManifest('plip.wiki-kb', ['knowledge-source'], { name: 'Wiki Knowledge' }),
        enabled: true,
      },
      {
        manifest: makeManifest('plip.flaky-kb', ['knowledge-source'], { name: 'Flaky Knowledge' }),
        enabled: true,
      },
      {
        manifest: makeManifest('plip.slow-kb', ['knowledge-source'], { name: 'Slow Knowledge' }),
        enabled: true,
      },
    ],
  };

  const entries = {
    'plip.wiki-kb': `
      module.exports = {
        async searchKnowledge(req) {
          return {
            items: [
              {
                title: '  SES Compartment\\u0000 ',
                content: 'Creates an isolated evaluator with explicit endowments for ' + req.query + '.',
                kind: 'glossary',
                bookTitle: 'Object Capabilities',
                chapterTitle: 'Compartments',
                score: 4.2,
                url: 'https://docs.example.org/ses/compartment',
              },
              {
                title: 'Unsafe Links Filtered',
                content: 'Private localhost link must be stripped at the host boundary.',
                kind: 'summary',
                score: -0.5,
                url: 'https://127.0.0.1/internal',
              },
              {
                title: 'XSS Link Filtered',
                content: 'Javascript pseudo-protocol must also be stripped.',
                kind: 'highlight',
                score: 0.65,
                url: 'javascript:alert(1)',
              },
            ],
          };
        },
      };
    `,
    'plip.flaky-kb': `
      module.exports = {
        async searchKnowledge() {
          throw new Error('upstream_exploded');
        },
      };
    `,
    'plip.slow-kb': `
      module.exports = {
        async searchKnowledge() {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return { items: [{ title: 'Too Late', content: 'Should time out.' }] };
        },
      };
    `,
  };

  const runtime = createSesRuntime(entries, pluginsRef);
  await runtime.refresh();

  let searchCalls = 0;
  const bridge = {
    listKnowledgeSourcePlugins: async () =>
      runtime.getByCapability('knowledge-source').map((record) => ({
        id: record.manifest.id,
        name: record.manifest.name,
        hasBookSearch: false,
        hasBookDownload: false,
        hasDictionaryLookup: false,
        hasExportTarget: false,
        hasKnowledgeSource: true,
        supportsAuth: false,
        domains: [...record.manifest.domains],
      })),
    searchExternalKnowledge: async (pluginId, request) => {
      searchCalls += 1;
      return runtime.getKnowledgeSourceAdapter(pluginId).searchKnowledge(request);
    },
  };

  // Also verify resolveAgentSourcePlugin supports the new capabilities.
  const listedPlugins = await bridge.listKnowledgeSourcePlugins();
  const resolved = resolveAgentSourcePlugin(listedPlugins, 'wiki-kb', 'knowledge-source');
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.plugin.id, 'plip.wiki-kb');

  const providers = await createExternalKnowledgeProviders(bridge, {
    timeoutMs: 80,
    locale: 'en',
  });
  assert.equal(providers.length, 3);
  for (const provider of providers) {
    assert.equal(provider.privacy, 'public-only');
  }

  const unregisters = providers.map((provider) => registerKnowledgeProvider(provider));
  try {
    // 1. Private context query MUST NEVER invoke external third-party plugins.
    const privateResults = await queryKnowledgeProviders({
      query: 'compartment',
      isPrivateContext: true,
    });
    assert.deepEqual(privateResults, []);
    assert.equal(searchCalls, 0);

    // Direct call to provider.search with isPrivateContext: true is also blocked.
    const directPrivate = await providers[0].search({
      query: 'compartment',
      isPrivateContext: true,
    });
    assert.deepEqual(directPrivate, []);
    assert.equal(searchCalls, 0);

    // 2. Public query succeeds from healthy SES plugin while flaky & timed-out plugins are safely isolated.
    const publicResults = await queryKnowledgeProviders({
      query: 'compartment',
      isPrivateContext: false,
      limit: 10,
    });
    assert.equal(publicResults.length, 3);

    const [first, second, third] = publicResults;
    assert.equal(first.providerId, 'external-knowledge:plip.wiki-kb');
    assert.equal(first.kind, 'glossary');
    assert.equal(first.title, 'SES Compartment');
    assert.equal(first.score, MAX_EXTERNAL_KNOWLEDGE_SCORE);
    assert.equal(first.metadata?.url, 'https://docs.example.org/ses/compartment');
    assert.equal(first.metadata?.sourcePluginId, 'plip.wiki-kb');

    assert.equal(second.kind, 'study');
    assert.equal(second.score, 0);
    assert.equal(second.metadata?.url, undefined);
    assert.equal(second.metadata?.sourceKind, 'summary');

    assert.equal(third.kind, 'note');
    assert.equal(third.score, 0.65);
    assert.equal(third.metadata?.url, undefined);
    assert.equal(third.metadata?.sourceKind, 'highlight');

    assert.deepEqual(runtime.getRuntimeMetrics('plip.wiki-kb').isolation, {
      sesLockedDown: true,
      compartmentIsolated: true,
    });
  } finally {
    for (const unregister of unregisters) unregister();
    runtime.disposeAll();
  }
});

test('runtime refuses declarative-ui and knowledge-source adapters when capability is missing, plugin is disabled, or uninstalled', async () => {
  const pluginsRef = {
    current: [
      {
        manifest: makeManifest('plip.books-only', ['book-search']),
        enabled: true,
      },
      {
        manifest: makeManifest('plip.disabled-ui', ['declarative-ui', 'knowledge-source']),
        enabled: false,
      },
      {
        manifest: makeManifest('plip.live-ui', ['declarative-ui', 'knowledge-source']),
        enabled: true,
      },
    ],
  };

  const entries = {
    'plip.books-only': `module.exports = { renderCard() { return {}; }, searchKnowledge() { return { items: [] }; } };`,
    'plip.disabled-ui': `module.exports = { renderCard() { return {}; }, searchKnowledge() { return { items: [] }; } };`,
    'plip.live-ui': `
      module.exports = {
        renderCard() {
          return { spec: { version: 1, root: { type: 'text', content: 'ok' } } };
        },
        searchKnowledge() {
          return { items: [{ title: 'T', content: 'C' }] };
        },
      };
    `,
  };

  const runtime = createSesRuntime(entries, pluginsRef);
  await runtime.refresh();

  // Missing capability
  assert.throws(
    () => runtime.getDeclarativeUiAdapter('plip.books-only'),
    /^Error: capability_not_declared$/,
  );
  assert.throws(
    () => runtime.getKnowledgeSourceAdapter('plip.books-only'),
    /^Error: capability_not_declared$/,
  );

  // Disabled plugin
  assert.throws(
    () => runtime.getDeclarativeUiAdapter('plip.disabled-ui'),
    /^Error: plugin_disabled$/,
  );
  assert.throws(
    () => runtime.getKnowledgeSourceAdapter('plip.disabled-ui'),
    /^Error: plugin_disabled$/,
  );

  // Uninstalled plugin
  assert.throws(
    () => runtime.getDeclarativeUiAdapter('plip.unknown'),
    /^Error: plugin_not_installed$/,
  );
  assert.throws(
    () => runtime.getKnowledgeSourceAdapter('plip.unknown'),
    /^Error: plugin_not_installed$/,
  );

  // Obtained adapter must still refuse after the plugin gets disabled at runtime.
  const uiAdapter = runtime.getDeclarativeUiAdapter('plip.live-ui');
  const kbAdapter = runtime.getKnowledgeSourceAdapter('plip.live-ui');
  assert.equal((await uiAdapter.renderCard({ surface: 'agent-tool' })).spec.root.type, 'text');
  assert.equal((await kbAdapter.searchKnowledge({ query: 'hello' })).items.length, 1);

  pluginsRef.current = pluginsRef.current.map((item) =>
    item.manifest.id === 'plip.live-ui' ? { ...item, enabled: false } : item,
  );
  await runtime.refresh();

  await assert.rejects(
    () => uiAdapter.renderCard({ surface: 'agent-tool' }),
    /^Error: plugin_disabled$/,
  );
  await assert.rejects(
    () => kbAdapter.searchKnowledge({ query: 'hello' }),
    /^Error: plugin_disabled$/,
  );

  runtime.disposeAll();
});
