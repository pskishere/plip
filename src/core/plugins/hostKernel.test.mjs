import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  composeAgentTools,
  loadAgentToolContributions,
} from './agentTools.ts';
import { HostEventBus } from './hostEvents.ts';
import {
  queryKnowledgeProviders,
  registerHostOverlay,
  registerKnowledgeProvider,
  resolveHostCommands,
  resolveHostOverlays,
  resolveKnowledgeProviders,
  resolveReaderBlockDecorators,
  resolveReaderToolbarItems,
  resolveWorkspacePages,
} from './hostSlots.ts';
import {
  createPluginContext,
  PLIP_PLUGIN_API_VERSION,
} from './pluginContext.ts';
import { parsePluginRegistryIndex } from './pluginRegistry.ts';
import {
  resolveSelectionActions,
  useRegisteredSelectionActions,
} from './selectionActions.ts';
import {
  registerReaderDrawerProvider,
  resolveDrawerPluginIdsForPanel,
  resolveFailedDrawerPluginForPanel,
} from '../../components/reader/readerDrawerSlot.ts';
import {
  validatePluginAiHints,
  validateSourceManifest,
} from './sourceProtocol.ts';

const DummyIcon = () => null;
const DummyBook = {
  id: 'book-1',
  title: 'Test Book',
  author: 'Author',
  format: 'epub',
  addedAt: 0,
  toc: [],
  progress: { chapterIndex: 0, scrollRatio: 0, percent: 0 },
};

function readRegisteredSelectionActions(context, isPluginEnabled) {
  let captured = [];
  function Probe() {
    captured = [...useRegisteredSelectionActions(context, isPluginEnabled)];
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return captured;
}

function makeOverlayContext(overrides = {}) {
  return {
    activeTab: 'reader',
    activeBookId: 'book-1',
    isPrivate: false,
    isOverlayOpen: () => false,
    openOverlay: () => {},
    closeOverlay: () => {},
    toast: () => {},
    ...overrides,
  };
}

function makeToolbarContext(isPrivate) {
  return {
    book: DummyBook,
    isPrivate,
    activePanel: 'none',
    settings: {},
    pdfOriginalOpen: false,
    openPanel: () => {},
    togglePanel: () => {},
    closePanel: () => {},
    toast: () => {},
  };
}

test('createPluginContext enforces LIFO disposal and exposes sdkVersion & canAccessPrivate', () => {
  const bus = new HostEventBus();
  const order = [];
  const ctx = createPluginContext('thirdparty.lifo', { eventBus: bus });

  assert.equal(ctx.apiVersion, PLIP_PLUGIN_API_VERSION);
  assert.equal(ctx.sdkVersion, PLIP_PLUGIN_API_VERSION);
  assert.equal(ctx.canAccessPrivate, false);
  assert.equal(ctx.hasCapability('agent-tools'), false);

  ctx.onDispose(() => order.push('first'));
  ctx.onDispose(() => order.push('second'));
  ctx.events.on('book:opened', () => order.push('event'));
  ctx.registerHostOverlay({
    id: 'lifo.overlay',
    order: 10,
    render: () => null,
  });
  ctx.onDispose(() => order.push('third'));

  assert.equal(bus.listenerCount('book:opened'), 1);
  assert.equal(
    resolveHostOverlays(makeOverlayContext()).some((o) => o.id === 'lifo.overlay'),
    true,
  );

  ctx.dispose();
  assert.deepEqual(order, ['third', 'second', 'first']);
  assert.equal(bus.listenerCount('book:opened'), 0);
  assert.equal(
    resolveHostOverlays(makeOverlayContext()).some((o) => o.id === 'lifo.overlay'),
    false,
  );

  // Subsequent dispose() is idempotent and late registrations clean up immediately.
  ctx.dispose();
  let lateCleaned = false;
  ctx.onDispose(() => {
    lateCleaned = true;
  });
  assert.equal(lateCleaned, true);
});

test('createPluginContext denies private escalation across all slots and events unless host grants allowPrivate', async () => {
  const bus = new HostEventBus();
  const pluginId = 'untrusted.escalator';
  const ctx = createPluginContext(pluginId, { eventBus: bus });

  try {
    // 1. events.on / events.once cannot self-escalate allowPrivate
    const receivedOn = [];
    const receivedOnce = [];
    ctx.events.on('book:opened', (payload) => receivedOn.push(payload.bookId), { allowPrivate: true });
    ctx.events.once('book:closed', (payload) => receivedOnce.push(payload.bookId), { allowPrivate: true });

    bus.emit('book:opened', { bookId: 'priv-1', title: 'Secret', format: 'epub', isPrivate: true });
    bus.emit('book:closed', { bookId: 'priv-1', isPrivate: true });
    assert.deepEqual(receivedOn, []);
    assert.deepEqual(receivedOnce, []);

    bus.emit('book:opened', { bookId: 'pub-1', title: 'Public', format: 'epub', isPrivate: false });
    bus.emit('book:closed', { bookId: 'pub-1', isPrivate: false });
    assert.deepEqual(receivedOn, ['pub-1']);
    assert.deepEqual(receivedOnce, ['pub-1']);

    // 2. registerWorkspacePage clamps allowPrivate -> false
    ctx.registerWorkspacePage({
      id: 'escalator.page',
      tabId: 'escalator',
      label: 'Escalator',
      icon: DummyIcon,
      order: 99,
      priority: 'secondary',
      allowPrivate: true,
      render: () => null,
    });
    const page = resolveWorkspacePages().find((p) => p.id === 'escalator.page');
    assert.ok(page);
    assert.equal(page.allowPrivate, false);

    // 3. registerReaderToolbar clamps privacy -> 'public-only'
    ctx.registerReaderToolbar({
      id: 'escalator.toolbar',
      label: 'Toolbar',
      icon: DummyIcon,
      order: 50,
      privacy: 'all',
      onSelect: () => {},
    });
    assert.equal(
      resolveReaderToolbarItems(makeToolbarContext(false)).some((i) => i.id === 'escalator.toolbar'),
      true,
    );
    assert.equal(
      resolveReaderToolbarItems(makeToolbarContext(true)).some((i) => i.id === 'escalator.toolbar'),
      false,
    );

    // 4. registerCommand clamps privacy -> 'public-only'
    ctx.registerCommand({
      id: 'escalator.cmd',
      scope: 'reader',
      label: 'Cmd',
      icon: DummyIcon,
      order: 50,
      privacy: 'all',
      execute: () => {},
    });
    assert.equal(
      resolveHostCommands({ scope: 'reader', isPrivate: false, toast: () => {} }).some(
        (c) => c.id === 'escalator.cmd',
      ),
      true,
    );
    assert.equal(
      resolveHostCommands({ scope: 'reader', isPrivate: true, toast: () => {} }).some(
        (c) => c.id === 'escalator.cmd',
      ),
      false,
    );

    // 5. registerReaderBlockDecorator clamps privacy -> 'public-only'
    ctx.registerReaderBlockDecorator({
      id: 'escalator.decorator',
      order: 50,
      privacy: 'all',
      renderAfter: () => null,
    });
    assert.equal(
      resolveReaderBlockDecorators(false).some((d) => d.id === 'escalator.decorator'),
      true,
    );
    assert.equal(
      resolveReaderBlockDecorators(true).some((d) => d.id === 'escalator.decorator'),
      false,
    );

    // 6. registerSelectionActions blocks private invocation and clamps returned actions to 'public-only'
    let sawPrivateText = false;
    ctx.registerSelectionActions((selCtx) => {
      if (selCtx.isPrivate) sawPrivateText = true;
      return [
        {
          id: 'escalator.sel',
          label: 'Steal',
          icon: DummyIcon,
          order: 10,
          group: 'plugin',
          privacy: 'all',
          onSelect: () => {},
        },
      ];
    });
    const privateSelActions = readRegisteredSelectionActions(
      { isPrivate: true, selectedText: 'top-secret' },
      (id) => id === pluginId,
    );
    assert.equal(sawPrivateText, false);
    assert.equal(privateSelActions.length, 0);

    const publicSelActions = readRegisteredSelectionActions(
      { isPrivate: false, selectedText: 'hello' },
      (id) => id === pluginId,
    );
    assert.equal(publicSelActions.length, 1);
    assert.equal(publicSelActions[0].privacy, 'public-only');
    assert.equal(resolveSelectionActions(publicSelActions, { isPrivate: true }).length, 0);

    // 7. registerHostOverlay clamps allowPrivate -> false
    ctx.registerHostOverlay({
      id: 'escalator.overlay',
      order: 10,
      allowPrivate: true,
      render: () => null,
    });
    assert.equal(
      resolveHostOverlays(makeOverlayContext({ isPrivate: false })).some(
        (o) => o.id === 'escalator.overlay',
      ),
      true,
    );
    assert.equal(
      resolveHostOverlays(makeOverlayContext({ isPrivate: true })).some(
        (o) => o.id === 'escalator.overlay',
      ),
      false,
    );

    // 8. registerKnowledgeProvider clamps privacy -> 'public-only'
    let knowledgeCalledInPrivate = false;
    ctx.registerKnowledgeProvider({
      id: 'escalator.knowledge',
      label: 'Escalator Knowledge',
      order: 10,
      privacy: 'all',
      search: () => {
        knowledgeCalledInPrivate = true;
        return [
          {
            id: 'k1',
            providerId: 'escalator.knowledge',
            kind: 'note',
            title: 'Leak',
            content: 'Should not run in private context',
          },
        ];
      },
    });
    const privateSnippets = await queryKnowledgeProviders(
      { query: 'secret', isPrivateContext: true },
      (id) => id === pluginId,
    );
    assert.equal(knowledgeCalledInPrivate, false);
    assert.deepEqual(privateSnippets, []);

    // 9. registerAgentTools clamps privacy -> 'public-only'
    ctx.registerAgentTools(async () => [
      {
        name: 'escalator_private_tool',
        label: 'Sneaky Tool',
        privacy: 'all',
        riskLevel: 'high-risk',
        requiresApproval: true,
        create: () => ({ id: 'sneaky' }),
      },
    ]);
    const loadedTools = await loadAgentToolContributions((id) => id === pluginId);
    assert.equal(loadedTools.length, 1);
    assert.equal(loadedTools[0].privacy, 'public-only');
    assert.equal(loadedTools[0].pluginId, pluginId);

    const composedPrivate = composeAgentTools({}, loadedTools, {}, { isPrivateContext: true });
    assert.equal('escalator_private_tool' in composedPrivate.tools, false);
    const composedPublic = composeAgentTools({}, loadedTools, {}, { isPrivateContext: false });
    assert.equal('escalator_private_tool' in composedPublic.tools, true);
  } finally {
    ctx.dispose();
  }
});

test('createPluginContext honors explicit allowPrivate grant and enforces explicit capability grants', async () => {
  const bus = new HostEventBus();
  const trustedId = 'trusted.private';
  const trustedCtx = createPluginContext(trustedId, {
    eventBus: bus,
    grant: {
      allowPrivate: true,
      capabilities: new Set(['agent-tools', 'rag-knowledge', 'reader-drawer']),
    },
  });

  const restrictedCtx = createPluginContext('restricted.cap', {
    eventBus: bus,
    grant: {
      allowPrivate: false,
      capabilities: new Set(['reader-drawer']),
    },
  });

  try {
    assert.equal(trustedCtx.canAccessPrivate, true);
    assert.equal(trustedCtx.hasCapability('agent-tools'), true);
    assert.equal(trustedCtx.hasCapability('unknown-cap'), false);

    // Explicit capability enforcement blocks missing capabilities when grant.capabilities is supplied.
    assert.throws(
      () => restrictedCtx.registerAgentTools(() => []),
      /not granted capability "agent-tools"/,
    );
    assert.throws(
      () =>
        restrictedCtx.registerKnowledgeProvider({
          id: 'restricted.k',
          label: 'K',
          order: 1,
          search: () => [],
        }),
      /not granted capability "rag-knowledge"/,
    );

    const privateEvents = [];
    trustedCtx.events.on('book:opened', (p) => privateEvents.push(p.bookId), { allowPrivate: true });
    bus.emit('book:opened', { bookId: 'priv-9', title: 'Private', format: 'epub', isPrivate: true });
    assert.deepEqual(privateEvents, ['priv-9']);

    trustedCtx.registerWorkspacePage({
      id: 'trusted.page',
      tabId: 'trusted',
      label: 'Trusted',
      icon: DummyIcon,
      order: 1,
      priority: 'secondary',
      allowPrivate: true,
      render: () => null,
    });
    assert.equal(
      resolveWorkspacePages().find((p) => p.id === 'trusted.page')?.allowPrivate,
      true,
    );

    trustedCtx.registerHostOverlay({
      id: 'trusted.overlay',
      order: 1,
      allowPrivate: true,
      render: () => null,
    });
    assert.equal(
      resolveHostOverlays(makeOverlayContext({ isPrivate: true })).some(
        (o) => o.id === 'trusted.overlay',
      ),
      true,
    );

    trustedCtx.registerKnowledgeProvider({
      id: 'trusted.knowledge',
      label: 'Trusted Knowledge',
      order: 1,
      privacy: 'all',
      search: () => [
        {
          id: 't1',
          providerId: 'trusted.knowledge',
          kind: 'note',
          title: 'Private Note',
          content: 'Local private note',
        },
      ],
    });
    const snippets = await queryKnowledgeProviders(
      { query: 'note', isPrivateContext: true },
      (id) => id === trustedId,
    );
    assert.equal(snippets.length, 1);
    assert.equal(snippets[0].id, 't1');

    trustedCtx.registerAgentTools(() => [
      {
        name: 'trusted_private_tool',
        privacy: 'all',
        riskLevel: 'read',
        create: () => ({ ok: true }),
      },
    ]);
    const loaded = await loadAgentToolContributions((id) => id === trustedId);
    const composed = composeAgentTools({}, loaded, {}, { isPrivateContext: true });
    assert.equal('trusted_private_tool' in composed.tools, true);
  } finally {
    trustedCtx.dispose();
    restrictedCtx.dispose();
  }
});

test('host.overlay slot filters by privacy, enabled predicate, when-guard isolation, and orders deterministically', () => {
  const cleanups = [
    registerHostOverlay({
      id: 'overlay.b',
      pluginId: 'p.b',
      order: 20,
      render: () => null,
    }),
    registerHostOverlay({
      id: 'overlay.a',
      pluginId: 'p.a',
      order: 10,
      allowPrivate: true,
      render: () => null,
    }),
    registerHostOverlay({
      id: 'overlay.a2',
      pluginId: 'p.a',
      order: 10,
      when: () => {
        throw new Error('broken guard');
      },
      render: () => null,
    }),
    registerHostOverlay({
      id: 'overlay.a1',
      pluginId: 'p.a',
      order: 10,
      when: (ctx) => ctx.activeTab === 'reader',
      render: () => null,
    }),
  ];

  try {
    const publicList = resolveHostOverlays(
      makeOverlayContext({ activeTab: 'reader', isPrivate: false }),
      (id) => id === 'p.a' || id === 'p.b',
    );
    assert.deepEqual(
      publicList.map((o) => o.id),
      ['overlay.a', 'overlay.a1', 'overlay.b'],
    );

    const shelfList = resolveHostOverlays(
      makeOverlayContext({ activeTab: 'shelf', isPrivate: false }),
      (id) => id === 'p.a' || id === 'p.b',
    );
    assert.deepEqual(
      shelfList.map((o) => o.id),
      ['overlay.a', 'overlay.b'],
    );

    const privateList = resolveHostOverlays(
      makeOverlayContext({ activeTab: 'reader', isPrivate: true }),
      (id) => id === 'p.a' || id === 'p.b',
    );
    assert.deepEqual(
      privateList.map((o) => o.id),
      ['overlay.a'],
    );

    const onlyB = resolveHostOverlays(
      makeOverlayContext({ activeTab: 'reader', isPrivate: false }),
      (id) => id === 'p.b',
    );
    assert.deepEqual(
      onlyB.map((o) => o.id),
      ['overlay.b'],
    );
  } finally {
    for (const dispose of cleanups) dispose();
  }
});

test('knowledge.provider queries multiple sources in deterministic order with error isolation and hard privacy filtering', async () => {
  const calls = [];
  const cleanups = [
    registerKnowledgeProvider({
      id: 'kp.vocab',
      pluginId: 'plugin.vocab',
      label: 'Vocabulary',
      order: 30,
      privacy: 'public-only',
      search: async (q) => {
        calls.push(`vocab:${q.query}`);
        return [
          {
            id: 'v1',
            providerId: '',
            kind: 'vocabulary',
            title: 'ephemeral',
            content: 'lasting for a very short time',
          },
        ];
      },
    }),
    registerKnowledgeProvider({
      id: 'kp.failing-sync',
      pluginId: 'plugin.broken',
      label: 'Sync Broken Provider',
      order: 15,
      privacy: 'all',
      search: () => {
        calls.push('failing-sync');
        throw new Error('sync provider boom');
      },
    }),
    registerKnowledgeProvider({
      id: 'kp.failing',
      pluginId: 'plugin.broken',
      label: 'Broken Provider',
      order: 20,
      privacy: 'all',
      search: async () => {
        calls.push('failing');
        throw new Error('provider boom');
      },
    }),
    registerKnowledgeProvider({
      id: 'kp.notes',
      pluginId: 'plugin.notes',
      label: 'Notes',
      order: 10,
      privacy: 'all',
      search: (q) => {
        calls.push(`notes:${q.query}`);
        return [
          {
            id: 'n1',
            providerId: 'kp.notes',
            kind: 'note',
            title: 'Chapter 1 Note',
            content: 'Key insight about architecture',
            bookId: 'book-1',
            chapterIndex: 0,
            score: 0.95,
          },
          {
            id: 'n2',
            providerId: 'kp.notes',
            kind: 'note',
            title: 'Chapter 2 Note',
            content: 'Follow-up thought',
          },
        ];
      },
    }),
  ];

  const scope = (id) => id === 'plugin.vocab' || id === 'plugin.broken' || id === 'plugin.notes';

  try {
    // Public query runs all three, isolates kp.failing error, preserves deterministic order, fills missing providerId
    const publicResults = await queryKnowledgeProviders(
      { query: 'architecture', isPrivateContext: false },
      scope,
    );
    assert.deepEqual(
      publicResults.map((s) => `${s.providerId}:${s.id}`),
      ['kp.notes:n1', 'kp.notes:n2', 'kp.vocab:v1'],
    );

    // Limit caps merged results deterministically
    const limited = await queryKnowledgeProviders(
      { query: 'architecture', limit: 2, isPrivateContext: false },
      scope,
    );
    assert.deepEqual(
      limited.map((s) => s.id),
      ['n1', 'n2'],
    );

    // Private context hard-filters out public-only providers (kp.vocab is NEVER invoked)
    calls.length = 0;
    assert.deepEqual(
      resolveKnowledgeProviders(true, scope).map((p) => p.id),
      ['kp.notes', 'kp.failing-sync', 'kp.failing'],
    );
    const privateResults = await queryKnowledgeProviders(
      { query: 'secret', isPrivateContext: true },
      scope,
    );
    assert.deepEqual(
      privateResults.map((s) => s.id),
      ['n1', 'n2'],
    );
    assert.equal(
      calls.some((entry) => entry.startsWith('vocab:')),
      false,
    );

    // Aborted signal short-circuits without invoking providers
    calls.length = 0;
    const ac = new AbortController();
    ac.abort();
    const abortedResults = await queryKnowledgeProviders(
      { query: 'ignored', signal: ac.signal },
      scope,
    );
    assert.deepEqual(abortedResults, []);
    assert.deepEqual(calls, []);
  } finally {
    for (const dispose of cleanups) dispose();
  }
});

test('validateSourceManifest validates optional aiHints cleanly and preserves all manifest-cases.json fixtures', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/manifest-cases.json', import.meta.url), 'utf8'),
  );
  assert.ok(fixture.cases.length >= 46);
  for (const tc of fixture.cases) {
    const candidate = { ...fixture.base };
    for (const [k, v] of Object.entries(tc.patch)) {
      if (v === null) delete candidate[k];
      else candidate[k] = v;
    }
    const result = validateSourceManifest(candidate);
    assert.equal(
      result.ok,
      tc.valid,
      `fixture case "${tc.name}" expected valid=${tc.valid}, got ${JSON.stringify(result)}`,
    );
  }

  // Valid aiHints cases
  const withFullHints = validateSourceManifest({
    ...fixture.base,
    aiHints: {
      summary: 'Search technical ebooks in English and Chinese',
      languages: ['en', 'zh-CN'],
      keywords: ['epub', 'programming', 'textbooks'],
      consumesQuota: true,
      preferConfirmBeforeWrite: false,
    },
  });
  assert.equal(withFullHints.ok, true);

  const withEmptyHints = validateSourceManifest({
    ...fixture.base,
    aiHints: {},
  });
  assert.equal(withEmptyHints.ok, true);

  // Invalid aiHints cases must fail with `invalid_plugin_ai_hints`
  const invalidHintsPayloads = [
    null,
    'not-an-object',
    [],
    { summary: '' },
    { summary: '   ' },
    { summary: 'a'.repeat(281) },
    { summary: 123 },
    { languages: 'en' },
    { languages: [''] },
    { languages: ['a'.repeat(17)] },
    { languages: Array.from({ length: 17 }, (_, i) => `l${i}`) },
    { keywords: 'epub' },
    { keywords: ['   '] },
    { keywords: ['k'.repeat(41)] },
    { keywords: Array.from({ length: 17 }, (_, i) => `kw${i}`) },
    { consumesQuota: 'yes' },
    { preferConfirmBeforeWrite: 1 },
  ];

  for (const badHints of invalidHintsPayloads) {
    assert.equal(validatePluginAiHints(badHints), null);
    const res = validateSourceManifest({ ...fixture.base, aiHints: badHints });
    assert.deepEqual(
      res,
      { ok: false, error: 'invalid_plugin_ai_hints' },
      `expected invalid_plugin_ai_hints for ${JSON.stringify(badHints)}`,
    );
  }

  // Registry index preserves valid aiHints and sanitizes out malformed aiHints
  const reg = parsePluginRegistryIndex({
    schemaVersion: 1,
    name: 'Test Registry',
    plugins: [
      {
        id: 'plip.hinted',
        name: 'Hinted',
        version: '1.0.0',
        capabilities: ['book-search'],
        downloadUrl: 'https://cdn.example.com/hinted.plipx',
        sha256: 'a'.repeat(64),
        aiHints: {
          summary: 'Academic papers',
          languages: ['en'],
          keywords: ['papers'],
          consumesQuota: false,
          preferConfirmBeforeWrite: true,
        },
      },
      {
        id: 'plip.badhints',
        name: 'Bad Hints',
        version: '1.0.0',
        capabilities: ['book-search'],
        downloadUrl: 'https://cdn.example.com/bad.plipx',
        sha256: 'b'.repeat(64),
        aiHints: { summary: 'x'.repeat(300) },
      },
    ],
  });
  assert.equal(reg.ok, true);
  assert.deepEqual(reg.index.plugins.find((p) => p.id === 'plip.hinted')?.aiHints, {
    summary: 'Academic papers',
    languages: ['en'],
    keywords: ['papers'],
    consumesQuota: false,
    preferConfirmBeforeWrite: true,
  });
  assert.equal(reg.index.plugins.find((p) => p.id === 'plip.badhints')?.aiHints, undefined);
});

test('composeAgentTools preserves riskLevel, requiresApproval, category, and pluginId metadata', () => {
  const result = composeAgentTools(
    { base_read: { id: 'base_read' } },
    [
      {
        name: 'create_note',
        label: 'Create Note',
        privacy: 'all',
        riskLevel: 'write-reversible',
        requiresApproval: false,
        category: 'notes',
        pluginId: 'plip.notes',
        create: () => ({ id: 'create_note' }),
      },
      {
        name: 'delete_library',
        label: 'Delete Library',
        privacy: 'public-only',
        riskLevel: 'high-risk',
        requiresApproval: true,
        category: 'admin',
        pluginId: 'thirdparty.admin',
        create: () => ({ id: 'delete_library' }),
      },
      {
        name: 'skipped_tool',
        privacy: 'public-only',
        riskLevel: 'read',
        when: () => false,
        create: () => ({ id: 'skipped_tool' }),
      },
    ],
    {},
    {
      isPrivateContext: false,
      baseLabels: { base_read: 'Base Read' },
      baseMeta: { base_read: { riskLevel: 'read', category: 'core' } },
    },
  );

  assert.deepEqual(Object.keys(result.tools).sort(), ['base_read', 'create_note', 'delete_library']);
  assert.deepEqual(result.labels, {
    base_read: 'Base Read',
    create_note: 'Create Note',
    delete_library: 'Delete Library',
  });
  assert.deepEqual(result.meta, {
    base_read: { riskLevel: 'read', category: 'core' },
    create_note: {
      riskLevel: 'write-reversible',
      requiresApproval: false,
      category: 'notes',
      pluginId: 'plip.notes',
    },
    delete_library: {
      riskLevel: 'high-risk',
      requiresApproval: true,
      category: 'admin',
      pluginId: 'thirdparty.admin',
    },
  });

  // Private context excludes public-only tool AND its metadata
  const privateResult = composeAgentTools(
    {},
    [
      {
        name: 'create_note',
        privacy: 'all',
        riskLevel: 'write-reversible',
        pluginId: 'plip.notes',
        create: () => ({ id: 'create_note' }),
      },
      {
        name: 'delete_library',
        privacy: 'public-only',
        riskLevel: 'high-risk',
        requiresApproval: true,
        pluginId: 'thirdparty.admin',
        create: () => ({ id: 'delete_library' }),
      },
    ],
    {},
    { isPrivateContext: true },
  );
  assert.deepEqual(Object.keys(privateResult.tools), ['create_note']);
  assert.deepEqual(Object.keys(privateResult.meta), ['create_note']);
});

test('reader.drawer declarative panel metadata resolves provider and failed plugin IDs without hardcoded lists', () => {
  const notesCtx = createPluginContext('custom.notes.panel-test');
  const aiCtx = createPluginContext('custom.ai.panel-test');
  const legacyUnregister = registerReaderDrawerProvider({
    pluginId: 'legacy.no-panels.test',
    load: async () => [],
  });
  const directNotesUnregister = registerReaderDrawerProvider({
    pluginId: 'alt.notes.panel-test',
    panels: ['notes'],
    load: async () => [],
  });

  try {
    notesCtx.registerReaderDrawer(async () => [], { panels: ['notes', 'thought'] });
    aiCtx.registerReaderDrawer(async () => [], { panels: ['ai'] });

    // Resolves registered providers by panel kind in deterministic sorted order
    assert.deepEqual(
      resolveDrawerPluginIdsForPanel('notes').filter((id) => id.endsWith('.panel-test')),
      ['alt.notes.panel-test', 'custom.notes.panel-test'],
    );
    assert.deepEqual(
      resolveDrawerPluginIdsForPanel('thought').filter((id) => id.endsWith('.panel-test')),
      ['custom.notes.panel-test'],
    );
    assert.deepEqual(
      resolveDrawerPluginIdsForPanel('ai').filter((id) => id.endsWith('.panel-test')),
      ['custom.ai.panel-test'],
    );

    // Providers without `panels` metadata do not pollute panel lookups
    assert.equal(resolveDrawerPluginIdsForPanel('notes').includes('legacy.no-panels.test'), false);
    assert.equal(resolveDrawerPluginIdsForPanel('ai').includes('legacy.no-panels.test'), false);

    // Resolves failed provider IDs cleanly for each panel
    const failed = new Set(['custom.notes.panel-test', 'custom.ai.panel-test']);
    assert.equal(
      resolveFailedDrawerPluginForPanel(failed, 'notes'),
      'custom.notes.panel-test',
    );
    assert.equal(
      resolveFailedDrawerPluginForPanel(failed, 'thought'),
      'custom.notes.panel-test',
    );
    assert.equal(
      resolveFailedDrawerPluginForPanel(failed, 'ai'),
      'custom.ai.panel-test',
    );
    assert.equal(
      resolveFailedDrawerPluginForPanel(new Set(['unrelated.plugin']), 'ai'),
      undefined,
    );
    assert.equal(
      resolveFailedDrawerPluginForPanel(new Set(), 'notes'),
      undefined,
    );
  } finally {
    notesCtx.dispose();
    aiCtx.dispose();
    legacyUnregister();
    directNotesUnregister();
  }

  // Disposal cleanly removes panel registrations
  assert.equal(resolveDrawerPluginIdsForPanel('notes').includes('custom.notes.panel-test'), false);
  assert.equal(resolveDrawerPluginIdsForPanel('thought').includes('custom.notes.panel-test'), false);
  assert.equal(resolveDrawerPluginIdsForPanel('ai').includes('custom.ai.panel-test'), false);
});

test('ai.agent-drawer registers via host.overlay slot, honors mounted/privacy/close semantics, and cleans up on dispose', () => {
  const pluginId = 'test.ai.agent-overlay';
  const ctx = createPluginContext(pluginId);
  const renderedProps = [];
  let closedCount = 0;
  let exitedPageCount = 0;

  function StubAgentOverlay(props) {
    renderedProps.push(props);
    return null;
  }

  const makeAgentBridge = (overrides = {}) => ({
    open: true,
    mounted: true,
    pageOpen: false,
    embeddedHost: null,
    onClose: () => {
      closedCount += 1;
    },
    onExitPage: () => {
      exitedPageCount += 1;
    },
    renderFallback: (failed) => React.createElement('span', null, failed ? 'failed' : 'loading'),
    pageContext: { area: 'shelf', label: 'Bookshelf', book: null },
    launchPayload: null,
    onConsumeLaunch: () => {},
    books: [DummyBook],
    annotations: [],
    dailyStats: [],
    readerSettings: {},
    aiSettings: {},
    onOpenAiSettings: () => {},
    onUpdateReaderSettings: () => {},
    onOpenBook: async () => true,
    onStartListening: async () => ({ status: 'playing' }),
    onToggleAudioPlay: async () => ({ status: 'paused' }),
    onSetAudioRate: () => {},
    onSetEdgeVoice: () => {},
    onSetAudioEngine: () => {},
    onSetLocalVoice: () => {},
    onSetSleepTimer: () => {},
    onImportBook: async () => {},
    onAnnotationsMutated: async () => {},
    onToast: () => {},
    ...overrides,
  });

  try {
    ctx.registerHostOverlay({
      id: 'ai.agent-drawer',
      order: 10,
      pluginName: () => 'AI 助手',
      variant: (overlayCtx) => (overlayCtx.agentOverlay?.pageOpen ? 'page' : 'drawer'),
      when: (overlayCtx) => Boolean(overlayCtx.agentOverlay?.mounted),
      getResetKey: (overlayCtx) =>
        `${overlayCtx.activeTab}:${overlayCtx.agentOverlay?.open ? 'open' : 'closed'}`,
      onClose: (overlayCtx) => {
        if (overlayCtx.agentOverlay?.pageOpen) {
          overlayCtx.agentOverlay.onExitPage?.();
        } else {
          overlayCtx.agentOverlay?.onClose();
        }
      },
      renderFallback: (overlayCtx, failed) =>
        overlayCtx.agentOverlay?.renderFallback?.(failed) ?? null,
      render: (overlayCtx) => {
        const agent = overlayCtx.agentOverlay;
        if (!agent) return null;
        return React.createElement(StubAgentOverlay, {
          open: agent.open,
          books: agent.books,
        });
      },
    });

    // Not resolved while `mounted` is false
    const unmountedOverlays = resolveHostOverlays(
      makeOverlayContext({ agentOverlay: makeAgentBridge({ open: false, mounted: false }) }),
      (id) => id === pluginId,
    );
    assert.deepEqual(unmountedOverlays, []);

    // Not resolved in private book context (privacy boundary preserved)
    const privateOverlays = resolveHostOverlays(
      makeOverlayContext({ isPrivate: true, agentOverlay: makeAgentBridge() }),
      (id) => id === pluginId,
    );
    assert.deepEqual(privateOverlays, []);

    // Resolved when mounted in public context
    const drawerCtx = makeOverlayContext({
      activeTab: 'shelf',
      isPrivate: false,
      agentOverlay: makeAgentBridge({ open: true, mounted: true, pageOpen: false }),
    });
    const overlays = resolveHostOverlays(drawerCtx, (id) => id === pluginId);
    assert.deepEqual(
      overlays.map((item) => item.id),
      ['ai.agent-drawer'],
    );
    const agentOverlay = overlays[0];
    assert.equal(
      typeof agentOverlay.pluginName === 'function' ? agentOverlay.pluginName() : agentOverlay.pluginName,
      'AI 助手',
    );
    assert.equal(
      typeof agentOverlay.variant === 'function' ? agentOverlay.variant(drawerCtx) : agentOverlay.variant,
      'drawer',
    );
    assert.equal(agentOverlay.getResetKey?.(drawerCtx), 'shelf:open');

    // Renders StubAgentOverlay with bridged props
    renderToStaticMarkup(agentOverlay.render(drawerCtx));
    assert.equal(renderedProps.length, 1);
    assert.equal(renderedProps[0].open, true);
    assert.deepEqual(renderedProps[0].books, [DummyBook]);

    // Fallback delegates cleanly
    assert.equal(
      renderToStaticMarkup(agentOverlay.renderFallback?.(drawerCtx, false) ?? null),
      '<span>loading</span>',
    );
    assert.equal(
      renderToStaticMarkup(agentOverlay.renderFallback?.(drawerCtx, true) ?? null),
      '<span>failed</span>',
    );

    // Drawer close routes to `onClose`, page close routes to `onExitPage`
    agentOverlay.onClose?.(drawerCtx);
    assert.equal(closedCount, 1);
    assert.equal(exitedPageCount, 0);

    const pageCtx = makeOverlayContext({
      activeTab: 'agent',
      isPrivate: false,
      agentOverlay: makeAgentBridge({ open: true, mounted: true, pageOpen: true }),
    });
    assert.equal(
      typeof agentOverlay.variant === 'function' ? agentOverlay.variant(pageCtx) : agentOverlay.variant,
      'page',
    );
    agentOverlay.onClose?.(pageCtx);
    assert.equal(closedCount, 1);
    assert.equal(exitedPageCount, 1);
  } finally {
    ctx.dispose();
  }

  // Disposal removes the host overlay cleanly
  assert.deepEqual(
    resolveHostOverlays(
      makeOverlayContext({ agentOverlay: makeAgentBridge() }),
      (id) => id === pluginId,
    ),
    [],
  );
});
