import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ensureLocaleLoaded,
  getLanguageOptions,
  getLocale,
  setLanguagePreference,
  translate,
} from '../../lib/i18n/index.ts';
import { resolveReaderThemes } from './hostSlots.ts';
import { createPluginContext } from './pluginContext.ts';
import {
  activateResourcePack,
  isAllowedResourcePackFilePath,
  isSafeCssColor,
  MAX_RESOURCE_LOCALE_MESSAGES,
  MAX_RESOURCE_PROMPT_TEMPLATES,
  MAX_RESOURCE_THEMES,
  parseResourceLanguagePack,
  parseResourcePromptTemplatePack,
  parseResourceThemePack,
  registerPromptTemplate,
  resolvePromptTemplates,
  usePromptTemplates,
  validateResourcePackFiles,
} from './resourcePack.ts';
import {
  isFeaturePluginManifest,
  isResourcePluginManifest,
  VALID_RESOURCE_CAPABILITIES,
  validatePluginManifest,
  validateSourceManifest,
} from './sourceProtocol.ts';

const SAFE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="4" fill="#d9c6a3"/></svg>';

function makeResourceManifest(overrides = {}) {
  return {
    id: 'example.sepia-study-pack',
    name: 'Sepia Study Pack',
    kind: 'resource',
    version: '1.0.0',
    minAppVersion: '1.0.2',
    platforms: ['desktop', 'android', 'ios', 'web'],
    capabilities: ['reader-theme', 'language-pack', 'prompt-templates'],
    domains: [],
    resources: {
      theme: 'theme.json',
      locale: 'locale.json',
      prompts: 'prompts.json',
    },
    icon: 'icon.svg',
    ...overrides,
  };
}

function makeValidThemePack(overrides = {}) {
  return {
    themes: [
      {
        id: 'warm-sepia',
        label: 'Warm Sepia',
        appearance: 'light',
        background: '#f4ecd8',
        surface: 'hsl(41, 48%, 88%)',
        text: '#3b2f21',
        mutedText: 'rgba(59, 47, 33, 0.72)',
        accent: 'oklch(0.55 0.14 55)',
        selectionBg: '#e2c79980',
      },
      {
        id: 'midnight-ink',
        label: 'Midnight Ink',
        appearance: 'dark',
        background: 'oklch(0.2 0.02 250)',
        surface: '#1d2433',
        text: '#e6ecf5',
        mutedText: 'hsla(215, 25%, 72%, 0.85)',
        selectionBg: '#355c',
      },
    ],
    ...overrides,
  };
}

function makeValidLocalePack(overrides = {}) {
  return {
    locale: 'ko',
    label: '한국어',
    fallbackLocale: 'en',
    messages: {
      '书架': '책장',
      '阅读': '읽기',
      '共 {count} 本书': ['count', '{count}권의 책', '{count}권의 책들'],
    },
    ...overrides,
  };
}

function makeValidPromptsPack(overrides = {}) {
  return {
    templates: [
      {
        id: 'chapter-synthesis',
        label: 'Chapter Synthesis',
        description: 'Distill key arguments and open questions from the current chapter.',
        prompt: 'Summarize the core argument of {{chapterTitle}} in 3 bullet points and list 2 critical questions.',
        surface: 'reader',
        tags: ['summary', 'study'],
      },
      {
        id: 'selection-etymology',
        label: 'Explain Term',
        prompt: 'Explain the term "{{selection}}" in context with a concise example.',
        surface: 'selection',
        tags: ['vocabulary'],
      },
      {
        id: 'agent-compare',
        label: 'Compare Books',
        prompt: 'Compare the central thesis of the active book with my recent highlights.',
        surface: 'agent',
      },
    ],
    ...overrides,
  };
}

function makeFullResourcePackFiles(overrides = {}) {
  return {
    'manifest.json': JSON.stringify(makeResourceManifest()),
    'theme.json': JSON.stringify(makeValidThemePack()),
    'locale.json': JSON.stringify(makeValidLocalePack()),
    'prompts.json': JSON.stringify(makeValidPromptsPack()),
    'icon.svg': SAFE_ICON_SVG,
    ...overrides,
  };
}

function readHookPromptTemplates(optionsOrPredicate, isPluginEnabled) {
  let captured = [];
  function Probe() {
    captured = [...usePromptTemplates(optionsOrPredicate, isPluginEnabled)];
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return captured;
}

test('validatePluginManifest and validateSourceManifest strictly enforce kind:resource invariants', () => {
  assert.deepEqual(
    [...VALID_RESOURCE_CAPABILITIES].sort(),
    ['language-pack', 'prompt-templates', 'reader-theme'],
  );

  // Valid full resource manifest (entry omitted).
  const fullManifest = makeResourceManifest();
  const fullRes = validatePluginManifest(fullManifest);
  assert.equal(fullRes.ok, true);
  if (fullRes.ok) {
    assert.equal(isResourcePluginManifest(fullRes.manifest), true);
    assert.equal(isFeaturePluginManifest(fullRes.manifest), false);
    assert.deepEqual(fullRes.manifest.domains, []);
    assert.deepEqual(fullRes.manifest.resources, {
      theme: 'theme.json',
      locale: 'locale.json',
      prompts: 'prompts.json',
    });
  }

  // Valid resource manifest with empty string entry and omitted domains.
  const emptyEntryManifest = makeResourceManifest({
    entry: '',
    capabilities: ['reader-theme', 'prompt-templates'],
    resources: { theme: 'themes/sepia.json', prompts: 'prompts.json' },
  });
  delete emptyEntryManifest.domains;
  const emptyEntryRes = validatePluginManifest(emptyEntryManifest);
  assert.equal(emptyEntryRes.ok, true);
  assert.equal(validateSourceManifest(emptyEntryManifest).ok, true);

  // Zero-JS invariant: non-empty entry MUST be rejected.
  const withJsEntry = validatePluginManifest(makeResourceManifest({ entry: 'index.js' }));
  assert.deepEqual(withJsEntry, { ok: false, error: 'invalid_entry' });
  const withSpaceEntry = validatePluginManifest(makeResourceManifest({ entry: ' ' }));
  assert.deepEqual(withSpaceEntry, { ok: false, error: 'invalid_entry' });

  // Zero-network invariant: non-empty domains / assetDomains / urlMatchPatterns / auth MUST be rejected.
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ domains: ['example.com'] })),
    { ok: false, error: 'invalid_domains' },
  );
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ assetDomains: ['cdn.example.com'] })),
    { ok: false, error: 'invalid_asset_domains' },
  );
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ urlMatchPatterns: ['https://example.com/*'] })),
    { ok: false, error: 'invalid_url_match_patterns' },
  );
  assert.deepEqual(
    validatePluginManifest(
      makeResourceManifest({
        auth: {
          type: 'form',
          fields: [{ name: 'email', type: 'email', label: 'Email' }],
        },
      }),
    ),
    { ok: false, error: 'invalid_auth' },
  );

  // Capabilities & matching resources enforcement.
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ capabilities: [] })),
    { ok: false, error: 'invalid_capabilities' },
  );
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ capabilities: ['book-search'] })),
    { ok: false, error: 'invalid_capabilities' },
  );
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ capabilities: ['reader-theme', 'notes-center'] })),
    { ok: false, error: 'invalid_capabilities' },
  );
  assert.deepEqual(
    validatePluginManifest(makeResourceManifest({ resources: undefined })),
    { ok: false, error: 'invalid_resources' },
  );
  assert.deepEqual(
    validatePluginManifest(
      makeResourceManifest({
        capabilities: ['reader-theme'],
        resources: { prompts: 'prompts.json' },
      }),
    ),
    { ok: false, error: 'invalid_resources' },
  );
  assert.deepEqual(
    validatePluginManifest(
      makeResourceManifest({
        capabilities: ['language-pack'],
        resources: { theme: 'theme.json' },
      }),
    ),
    { ok: false, error: 'invalid_resources' },
  );
  assert.deepEqual(
    validatePluginManifest(
      makeResourceManifest({
        capabilities: ['prompt-templates'],
        resources: { locale: 'locale.json' },
      }),
    ),
    { ok: false, error: 'invalid_resources' },
  );

  // Unsafe resource paths MUST be rejected.
  for (const badPath of ['../theme.json', '/etc/theme.json', 'theme.js', 'manifest.json', 'a\\b.json']) {
    assert.deepEqual(
      validatePluginManifest(
        makeResourceManifest({
          capabilities: ['reader-theme'],
          resources: { theme: badPath },
        }),
      ),
      { ok: false, error: 'invalid_resources' },
      `expected bad resource path "${badPath}" to be rejected`,
    );
  }

  // Unknown key in resources map MUST be rejected.
  assert.deepEqual(
    validatePluginManifest(
      makeResourceManifest({
        capabilities: ['reader-theme'],
        resources: { theme: 'theme.json', script: 'evil.json' },
      }),
    ),
    { ok: false, error: 'invalid_resources' },
  );

  // Source/feature manifests cannot declare resource capabilities or `resources`, and still require non-empty `entry`.
  assert.deepEqual(
    validatePluginManifest({
      id: 'example.bad-source',
      name: 'Bad Source',
      kind: 'source',
      version: '1.0.0',
      minAppVersion: '1.0.2',
      platforms: ['desktop'],
      capabilities: ['reader-theme'],
      domains: ['example.com'],
      entry: 'index.js',
    }),
    { ok: false, error: 'invalid_capabilities' },
  );
  assert.deepEqual(
    validatePluginManifest({
      id: 'example.missing-entry',
      name: 'Missing Entry',
      kind: 'feature',
      version: '1.0.0',
      minAppVersion: '1.0.2',
      platforms: ['desktop'],
      capabilities: ['notes-center'],
      domains: [],
    }),
    { ok: false, error: 'invalid_entry' },
  );
});

test('isSafeCssColor allows strict color formats and blocks CSS injection payloads', () => {
  const validColors = [
    '#fff',
    '#fff8',
    '#f4ecd8',
    '#f4ecd8cc',
    'rgb(244, 236, 216)',
    'rgba(59, 47, 33, 0.72)',
    'rgb(244 236 216)',
    'rgb(244 236 216 / 85%)',
    'rgba(100%, 95%, 85%, 1)',
    'hsl(40, 48%, 90%)',
    'hsla(40, 48%, 90%, 0.5)',
    'hsl(40deg 48% 90% / 50%)',
    'hsl(0.25turn 50% 40%)',
    'oklch(0.95 0.02 85)',
    'oklch(95% 0.03 85deg / 0.9)',
    'oklch(0.6 25% 180 / 80%)',
  ];
  for (const color of validColors) {
    assert.equal(isSafeCssColor(color), true, `expected valid CSS color: ${color}`);
  }

  const maliciousColors = [
    '',
    'red',
    'transparent',
    '#12',
    '#12345',
    '#1234567',
    '#gggggg',
    'rgb(300, 0, 0)',
    'rgb(0, 0, 0, 2)',
    'rgb(10, 20%, 30)',
    'url(https://evil.example/track.png)',
    'expression(alert(1))',
    'javascript:alert(1)',
    'red; background: url(https://evil.example/x.png)',
    '#f4ecd8; background: url(https://evil.example/x.png)',
    '#f4ecd8} body { display: none',
    '@import url(https://evil.example/evil.css)',
    '<script>alert(1)</script>',
    'var(--plip-paper)',
    'rgb(var(--x), 0, 0)',
    'oklch(1.5 0.1 80)',
    'oklch(0.5 0.9 80)',
    'hsl(40, 120%, 50%)',
    '/* comment */ #fff',
  ];
  for (const color of maliciousColors) {
    assert.equal(isSafeCssColor(color), false, `expected unsafe CSS color to be rejected: ${color}`);
  }
});

test('resource schemas enforce bounds, CSS sanitization, built-in locale protection, and plain-text prompts', () => {
  // Theme pack: CSS injection rejected, count bounds 1..8 enforced.
  const injectedTheme = parseResourceThemePack({
    themes: [
      {
        id: 'evil',
        label: 'Evil',
        appearance: 'light',
        background: '#fff; background: url(https://evil.example)',
        text: '#000',
      },
    ],
  });
  assert.equal(injectedTheme.ok, false);

  const emptyThemes = parseResourceThemePack({ themes: [] });
  assert.equal(emptyThemes.ok, false);

  const tooManyThemes = parseResourceThemePack({
    themes: Array.from({ length: MAX_RESOURCE_THEMES + 1 }, (_, i) => ({
      id: `t-${i}`,
      label: `Theme ${i}`,
      appearance: 'light',
      background: '#ffffff',
      text: '#111111',
    })),
  });
  assert.equal(tooManyThemes.ok, false);

  const duplicateThemeIds = parseResourceThemePack({
    themes: [
      { id: 'dup', label: 'A', appearance: 'light', background: '#fff', text: '#000' },
      { id: 'dup', label: 'B', appearance: 'dark', background: '#000', text: '#fff' },
    ],
  });
  assert.equal(duplicateThemeIds.ok, false);

  // Language pack: built-in locales cannot be overridden (exact or case-folded).
  for (const builtin of ['zh-CN', 'zh-TW', 'en', 'ja', 'EN', 'zh-cn']) {
    const res = parseResourceLanguagePack(makeValidLocalePack({ locale: builtin }));
    assert.equal(res.ok, false, `expected built-in locale "${builtin}" to be rejected`);
  }

  // Language pack: invalid BCP-47 tag and >5000 entries rejected.
  assert.equal(
    parseResourceLanguagePack(makeValidLocalePack({ locale: '../evil' })).ok,
    false,
  );
  const oversizeMessages = {};
  for (let i = 0; i <= MAX_RESOURCE_LOCALE_MESSAGES; i += 1) {
    oversizeMessages[`key_${i}`] = `val_${i}`;
  }
  assert.equal(
    parseResourceLanguagePack(makeValidLocalePack({ messages: oversizeMessages })).ok,
    false,
  );
  assert.equal(
    parseResourceLanguagePack(
      makeValidLocalePack({
        messages: JSON.parse('{"__proto__":"polluted"}'),
      }),
    ).ok,
    false,
  );

  // Prompt templates: count bounds 1..50, unique IDs, and active markup rejection.
  assert.equal(parseResourcePromptTemplatePack({ templates: [] }).ok, false);
  assert.equal(
    parseResourcePromptTemplatePack({
      templates: Array.from({ length: MAX_RESOURCE_PROMPT_TEMPLATES + 1 }, (_, i) => ({
        id: `p-${i}`,
        label: `Prompt ${i}`,
        prompt: 'Explain this passage.',
      })),
    }).ok,
    false,
  );
  assert.equal(
    parseResourcePromptTemplatePack({
      templates: [
        {
          id: 'xss',
          label: 'Bad Prompt',
          prompt: 'Hello <script>alert(1)</script>',
        },
      ],
    }).ok,
    false,
  );
});

test('validateResourcePackFiles enforces zero-script archive hygiene and rejects executable files & malicious SVGs', () => {
  const valid = validateResourcePackFiles(makeFullResourcePackFiles());
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.manifest.id, 'example.sepia-study-pack');
    assert.equal(valid.themes.length, 2);
    assert.equal(valid.locale?.locale, 'ko');
    assert.equal(valid.prompts.length, 3);
  }

  // Binary Uint8Array file contents are also supported (e.g. from unzipSync).
  const enc = new TextEncoder();
  const binaryFiles = Object.fromEntries(
    Object.entries(makeFullResourcePackFiles()).map(([k, v]) => [k, enc.encode(v)]),
  );
  assert.equal(validateResourcePackFiles(binaryFiles).ok, true);

  // Every executable/script/code extension MUST be rejected with `resource_pack_forbidden_file`.
  const forbiddenFiles = [
    'index.js',
    'helper.mjs',
    'shim.cjs',
    'mod.ts',
    'ui.tsx',
    'card.jsx',
    'payload.wasm',
    'frame.html',
    'page.htm',
    'override.css',
    'install.sh',
    'run.bat',
    'dropper.exe',
    'native.dll',
    'lib.dylib',
    'lib.so',
  ];
  for (const filename of forbiddenFiles) {
    assert.equal(isAllowedResourcePackFilePath(filename), false, `expected ${filename} disallowed`);
    const res = validateResourcePackFiles(makeFullResourcePackFiles({ [filename]: 'evil()' }));
    assert.equal(res.ok, false, `expected ${filename} to fail pack validation`);
    if (!res.ok) {
      assert.equal(res.error, 'resource_pack_forbidden_file');
      assert.equal(res.path, filename);
    }
  }

  // Malicious SVG icons (<script>, onload=, javascript:, <foreignObject>) MUST be rejected.
  const evilSvgs = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>xss</div></foreignObject></svg>',
  ];
  for (const badSvg of evilSvgs) {
    const asIcon = validateResourcePackFiles(makeFullResourcePackFiles({ 'icon.svg': badSvg }));
    assert.equal(asIcon.ok, false);
    if (!asIcon.ok) assert.equal(asIcon.error, 'invalid_icon');

    const asExtraSvg = validateResourcePackFiles(makeFullResourcePackFiles({ 'xss.svg': badSvg }));
    assert.equal(asExtraSvg.ok, false);
    if (!asExtraSvg.ok) assert.equal(asExtraSvg.error, 'invalid_icon');
  }

  // Missing declared resource file is rejected.
  const missingTheme = makeFullResourcePackFiles();
  delete missingTheme['theme.json'];
  const missingRes = validateResourcePackFiles(missingTheme);
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.equal(missingRes.error, 'missing_resource_file');
    assert.equal(missingRes.path, 'theme.json');
  }

  // Path traversal and reserved trust record paths are rejected.
  const traversal = validateResourcePackFiles(makeFullResourcePackFiles({ '../escape.json': '{}' }));
  assert.equal(traversal.ok, false);
  if (!traversal.ok) assert.equal(traversal.error, 'invalid_plugin_path');

  const forgedTrust = validateResourcePackFiles(
    makeFullResourcePackFiles({ '.plip-trust.json': '{}' }),
  );
  assert.equal(forgedTrust.ok, false);
  if (!forgedTrust.ok) assert.equal(forgedTrust.error, 'invalid_plugin_path');
});

test('activateResourcePack registers themes, language pack, and prompt templates with clean LIFO disposal', async () => {
  const prevLocale = getLocale();
  const activated = activateResourcePack(makeFullResourcePackFiles(), { orderOffset: 20 });

  try {
    assert.equal(activated.pluginId, 'example.sepia-study-pack');
    assert.equal(activated.themes.length, 2);
    assert.equal(activated.locales.length, 1);
    assert.equal(activated.prompts.length, 3);

    // 1. Reader themes registered & normalized cleanly for host theme tokens (including hsl/oklch/#rgba).
    const themes = resolveReaderThemes((id) => id === 'example.sepia-study-pack');
    assert.deepEqual(
      themes.map((t) => ({ id: t.id, label: t.label, base: t.base })),
      [
        { id: 'example.sepia-study-pack:warm-sepia', label: 'Warm Sepia', base: 'light' },
        { id: 'example.sepia-study-pack:midnight-ink', label: 'Midnight Ink', base: 'dark' },
      ],
    );
    assert.equal(themes[0].tokens.paper, '#f4ecd8');
    assert.equal(themes[0].tokens.ink, '#3b2f21');
    assert.ok(themes[0].tokens.surface && themes[0].tokens.surface.startsWith('#'));
    assert.ok(themes[1].tokens.paper.startsWith('#'));
    assert.ok(themes[1].tokens.quoteBg && themes[1].tokens.quoteBg.startsWith('rgba('));

    // 2. Language pack registered, loadable, and translates host strings with fallback.
    assert.equal(
      getLanguageOptions().some((opt) => opt.value === 'ko' && opt.label === '한국어'),
      true,
    );
    await ensureLocaleLoaded('ko');
    setLanguagePreference('ko');
    assert.equal(getLocale(), 'ko');
    assert.equal(translate('书架'), '책장');

    // 3. Prompt templates registered, ordered, filterable by surface & enabled predicate, and readable via hook.
    const allPrompts = resolvePromptTemplates((id) => id === 'example.sepia-study-pack');
    assert.deepEqual(
      allPrompts.map((p) => ({ id: p.id, surface: p.surface })),
      [
        { id: 'example.sepia-study-pack:chapter-synthesis', surface: 'reader' },
        { id: 'example.sepia-study-pack:selection-etymology', surface: 'selection' },
        { id: 'example.sepia-study-pack:agent-compare', surface: 'agent' },
      ],
    );
    const readerOnly = resolvePromptTemplates({
      surface: 'reader',
      isPluginEnabled: (id) => id === 'example.sepia-study-pack',
    });
    assert.deepEqual(
      readerOnly.map((p) => p.id),
      ['example.sepia-study-pack:chapter-synthesis'],
    );
    const hookPrompts = readHookPromptTemplates('selection', (id) => id === 'example.sepia-study-pack');
    assert.deepEqual(
      hookPrompts.map((p) => p.id),
      ['example.sepia-study-pack:selection-etymology'],
    );

    // Disabled plugin predicate hides all contributions immediately.
    assert.deepEqual(resolvePromptTemplates(() => false), []);
  } finally {
    activated.dispose();
    if (getLocale() !== prevLocale) {
      setLanguagePreference(prevLocale);
    }
  }

  // After disposal, all themes, language pack options, and prompt templates are cleanly removed.
  assert.equal(
    resolveReaderThemes((id) => id === 'example.sepia-study-pack').length,
    0,
  );
  assert.equal(
    getLanguageOptions().some((opt) => opt.value === 'ko'),
    false,
  );
  assert.equal(
    resolvePromptTemplates((id) => id === 'example.sepia-study-pack').length,
    0,
  );
  // Idempotent second dispose does not throw.
  activated.dispose();
});

test('activateResourcePack respects provided PlipPluginContext LIFO disposal and capability gating', () => {
  const disposeOrder = [];
  const ctx = createPluginContext('example.sepia-study-pack', {
    grant: {
      allowPrivate: false,
      capabilities: new Set(['reader-theme', 'prompt-templates']),
    },
  });

  ctx.onDispose(() => disposeOrder.push('before-pack'));

  // Manifest declares only reader-theme + prompt-templates (not language-pack), even though locale.json is present.
  const files = makeFullResourcePackFiles({
    'manifest.json': JSON.stringify(
      makeResourceManifest({
        capabilities: ['reader-theme', 'prompt-templates'],
      }),
    ),
  });
  const activated = activateResourcePack(files, { ctx });
  const manualPromptCleanup = ctx.onDispose(
    registerPromptTemplate({
      id: 'example.sepia-study-pack:after-pack',
      pluginId: 'example.sepia-study-pack',
      label: 'After',
      prompt: 'Follow-up prompt',
      surface: 'agent',
      order: 999,
    }),
  );
  assert.equal(typeof manualPromptCleanup, 'function');
  ctx.onDispose(() => disposeOrder.push('after-pack'));

  assert.equal(activated.themes.length, 2);
  assert.equal(activated.locales.length, 0);
  assert.equal(activated.prompts.length, 3);
  assert.equal(getLanguageOptions().some((opt) => opt.value === 'ko'), false);

  // Disposing parent ctx cleanly tears down everything in LIFO order.
  ctx.dispose();
  assert.deepEqual(disposeOrder, ['after-pack', 'before-pack']);
  assert.equal(resolveReaderThemes((id) => id === 'example.sepia-study-pack').length, 0);
  assert.equal(resolvePromptTemplates((id) => id === 'example.sepia-study-pack').length, 0);
});
