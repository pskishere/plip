import test from 'node:test';
import assert from 'node:assert/strict';
import { HostEventBus } from './hostEvents.ts';
import {
  clearHostCommandsForTest,
  clearReaderBlockDecoratorsForTest,
  clearReaderThemesForTest,
  clearReaderToolbarForTest,
  clearSettingsSectionsForTest,
  clearWorkspacePagesForTest,
  isSafeCssColorToken,
  readerThemeTokensToCssVars,
  registerReaderTheme,
  resolveHostCommands,
  resolveReaderBlockDecorators,
  resolveReaderThemeById,
  resolveReaderThemes,
  resolveReaderToolbarItems,
  resolveSettingsSections,
  resolveWorkspacePages,
} from './hostSlots.ts';
import {
  clearBookParsersForTest,
  resolveBookParser,
} from '../../lib/parsers/parserRegistry.ts';
import { bookFileType, getSupportedBookExtensions } from '../../lib/parsers/bookFormats.ts';
import {
  clearSelectionActionProvidersForTest,
  resolveRegisteredSelectionActions,
  resolveSelectionActions,
} from './selectionActions.ts';
import { createPluginContext, PLIP_PLUGIN_API_VERSION } from './pluginContext.ts';
import {
  ensureLocaleLoaded,
  getLanguageOptions,
  setLanguagePreference,
  translate,
} from '../../lib/i18n/index.ts';
import { parseBuiltinPluginPrefs } from './builtinPlugins.ts';
import { loadReaderDrawers } from '../../components/reader/readerDrawerSlot.ts';
import { loadAgentToolContributions } from './agentTools.ts';

const DummyIcon = () => null;

test('HostEventBus suppresses private book events by default and isolates throwing listeners', () => {
  const errors = [];
  const bus = new HostEventBus({ onError: (event, err) => errors.push({ event, err }) });
  const publicReceived = [];
  const privilegedReceived = [];

  bus.on('book:opened', () => {
    throw new Error('boom');
  });
  bus.on('book:opened', (payload) => publicReceived.push(payload.bookId));
  bus.on('book:opened', (payload) => privilegedReceived.push(payload.bookId), { allowPrivate: true });

  // Public book reaches both (despite throwing listener).
  bus.emit('book:opened', { bookId: 'pub-1', title: 'Public', format: 'epub', isPrivate: false });
  assert.deepEqual(publicReceived, ['pub-1']);
  assert.deepEqual(privilegedReceived, ['pub-1']);
  assert.equal(errors.length, 1);

  // Private book is suppressed for default subscribers, delivered only to allowPrivate: true.
  bus.emit('book:opened', { bookId: 'priv-1', title: 'Secret', format: 'epub', isPrivate: true });
  assert.deepEqual(publicReceived, ['pub-1']);
  assert.deepEqual(privilegedReceived, ['pub-1', 'priv-1']);

  // `once()` fires only once and unsubscribes automatically.
  let onceCount = 0;
  bus.once('book:closed', () => {
    onceCount += 1;
  });
  bus.emit('book:closed', { bookId: 'pub-1', isPrivate: false });
  bus.emit('book:closed', { bookId: 'pub-1', isPrivate: false });
  assert.equal(onceCount, 1);
});

test('PlipPluginContext registers all host slots + events and auto-disposes cleanly in LIFO order', async () => {
  clearSettingsSectionsForTest();
  clearWorkspacePagesForTest();
  clearReaderToolbarForTest();
  clearHostCommandsForTest();
  clearSelectionActionProvidersForTest();

  const bus = new HostEventBus();
  const cleanupOrder = [];
  const ctx = createPluginContext('vendor.vocab', { eventBus: bus });
  assert.equal(ctx.apiVersion, PLIP_PLUGIN_API_VERSION);

  let eventHits = 0;
  ctx.events.on('reading:progress', () => {
    eventHits += 1;
  });
  ctx.onDispose(() => cleanupOrder.push('first'));
  ctx.onDispose(() => cleanupOrder.push('second'));

  ctx.registerSettingsSection({
    id: 'vocab.settings',
    page: 'library',
    order: 20,
    render: () => null,
  });
  ctx.registerWorkspacePage({
    id: 'vocab.page',
    tabId: 'plugin:vendor.vocab',
    label: 'Vocab',
    icon: DummyIcon,
    order: 35,
    priority: 'secondary',
    render: () => null,
  });
  ctx.registerReaderToolbar({
    id: 'vocab.toolbar',
    label: 'Vocab',
    icon: DummyIcon,
    order: 50,
    placement: 'dock',
    panelId: 'plugin:vocab',
    onSelect: () => {},
  });
  ctx.registerSelectionActions((selCtx) => [
    {
      id: 'vocab.add',
      label: 'Save word',
      icon: DummyIcon,
      order: 60,
      group: 'plugin',
      onSelect: () => {
        selCtx.closeToolbar?.();
      },
    },
  ]);
  ctx.registerCommand({
    id: 'vocab.open',
    scope: 'reader',
    shortcut: 'v',
    label: 'Open Vocab',
    icon: DummyIcon,
    order: 40,
    execute: () => {},
  });
  ctx.registerReaderDrawer(async () => [
    { id: 'vocab.drawer', layer: 'panel', render: () => null },
  ]);
  ctx.registerAgentTools(async () => [
    { id: 'vocab.lookup', create: () => ({}) },
  ]);

  // Verify active resolution across every slot.
  assert.equal(
    resolveSettingsSections({ page: 'library', books: [], annotations: [], isExternalFeatureMode: false }).length,
    1,
  );
  assert.equal(
    resolveSettingsSections({ page: 'ai', books: [], annotations: [], isExternalFeatureMode: false }).length,
    0,
  );
  assert.equal(resolveWorkspacePages().length, 1);

  const mockBook = { id: 'b1', title: 'Book', isPrivate: false };
  const toolbarCtx = {
    book: mockBook,
    isPrivate: false,
    activePanel: 'none',
    settings: {},
    pdfOriginalOpen: false,
    openPanel: () => {},
    togglePanel: () => {},
    closePanel: () => {},
    toast: () => {},
  };
  assert.equal(resolveReaderToolbarItems(toolbarCtx, undefined, 'dock').length, 1);
  assert.equal(resolveReaderToolbarItems(toolbarCtx, undefined, 'mobile').length, 0);
  // Private book suppresses default public-only toolbar items, commands, and selection actions.
  assert.equal(resolveReaderToolbarItems({ ...toolbarCtx, isPrivate: true }, undefined, 'dock').length, 0);
  assert.equal(resolveHostCommands({ scope: 'reader', isPrivate: false, toast: () => {} }).length, 1);
  assert.equal(resolveHostCommands({ scope: 'reader', isPrivate: true, toast: () => {} }).length, 0);

  const pubActions = resolveSelectionActions(
    resolveRegisteredSelectionActions({ isPrivate: false }),
    { isPrivate: false },
  );
  assert.equal(pubActions.length, 1);
  const privActions = resolveSelectionActions(
    resolveRegisteredSelectionActions({ isPrivate: true }),
    { isPrivate: true },
  );
  assert.equal(privActions.length, 0);

  const drawers = await loadReaderDrawers({ isPluginEnabled: (id) => id === 'vendor.vocab' });
  assert.ok(drawers.some((d) => d.id === 'vocab.drawer'));
  const tools = await loadAgentToolContributions((id) => id === 'vendor.vocab');
  assert.ok(tools.some((t) => t.id === 'vocab.lookup'));

  // Event fires for public progress, skipped for private progress.
  bus.emit('reading:progress', { bookId: 'b1', chapterIndex: 0, progress: 10, isPrivate: false });
  bus.emit('reading:progress', { bookId: 'b2', chapterIndex: 0, progress: 20, isPrivate: true });
  assert.equal(eventHits, 1);

  // Disabling via predicate hides slots cleanly before dispose.
  assert.equal(
    resolveWorkspacePages((id) => id !== 'vendor.vocab').length,
    0,
  );

  // Disposing context tears down EVERY slot and event subscription in LIFO order.
  ctx.dispose();
  assert.deepEqual(cleanupOrder, ['second', 'first']);
  assert.equal(resolveSettingsSections({ page: 'library', books: [], annotations: [], isExternalFeatureMode: false }).length, 0);
  assert.equal(resolveWorkspacePages().length, 0);
  assert.equal(resolveReaderToolbarItems(toolbarCtx, undefined, 'dock').length, 0);
  assert.equal(resolveHostCommands({ scope: 'reader', isPrivate: false, toast: () => {} }).length, 0);
  assert.equal(resolveRegisteredSelectionActions({ isPrivate: false }).length, 0);
  assert.equal(bus.listenerCount(), 0);
  const drawersAfter = await loadReaderDrawers({ isPluginEnabled: (id) => id === 'vendor.vocab' });
  assert.ok(!drawersAfter.some((d) => d.id === 'vocab.drawer'));
});

test('parseBuiltinPluginPrefs preserves dynamic plugin keys alongside notes and ai', () => {
  const parsed = parseBuiltinPluginPrefs({ notes: false, ai: true, vocab: true, invalid: 'yes' });
  assert.equal(parsed.notes, false);
  assert.equal(parsed.ai, true);
  assert.equal(parsed.vocab, true);
  assert.equal('invalid' in parsed, false);
});

test('reader.theme validates CSS color tokens strictly and disposes cleanly with context', () => {
  clearReaderThemesForTest();
  assert.equal(isSafeCssColorToken('#f5f1e8'), true);
  assert.equal(isSafeCssColorToken('rgba(20, 40, 60, 0.15)'), true);
  assert.equal(isSafeCssColorToken('url(javascript:alert(1))'), false);
  assert.equal(isSafeCssColorToken('#fff; background: red'), false);

  assert.throws(() => {
    registerReaderTheme({
      id: 'bad.theme',
      pluginId: 'vendor.bad',
      label: 'Bad',
      base: 'light',
      order: 1,
      tokens: { paper: 'expression(alert(1))', ink: '#111111' },
    });
  }, /valid hex or rgb/);

  const ctx = createPluginContext('vendor.themes');
  ctx.registerReaderTheme({
    id: 'themes.forest',
    label: '护眼绿',
    base: 'light',
    order: 10,
    tokens: {
      paper: '#e9f3ea',
      ink: '#1f3324',
      inkSoft: '#496350',
      border: 'rgba(31, 51, 36, 0.12)',
    },
  });

  assert.equal(resolveReaderThemes().length, 1);
  const found = resolveReaderThemeById('themes.forest');
  assert.ok(found);
  const vars = readerThemeTokensToCssVars(found.tokens);
  assert.equal(vars['--plip-paper'], '#e9f3ea');
  assert.equal(vars['--plip-ink'], '#1f3324');
  assert.equal(vars['--plip-border'], 'rgba(31, 51, 36, 0.12)');
  assert.equal(resolveReaderThemeById('themes.forest', () => false), null);

  ctx.dispose();
  assert.equal(resolveReaderThemes().length, 0);
});

test('reader.block.decorator suppresses private books by default and disposes cleanly', () => {
  clearReaderBlockDecoratorsForTest();
  const ctx = createPluginContext('vendor.vocab');
  ctx.registerReaderBlockDecorator({
    id: 'vocab.underline',
    order: 10,
    renderAfter: () => null,
  });
  ctx.registerReaderBlockDecorator({
    id: 'vocab.local',
    order: 20,
    privacy: 'all',
    renderAfter: () => null,
  });

  assert.equal(resolveReaderBlockDecorators(false).length, 2);
  assert.equal(resolveReaderBlockDecorators(true).length, 1);
  assert.equal(resolveReaderBlockDecorators(true)[0].id, 'vocab.local');

  ctx.dispose();
  assert.equal(resolveReaderBlockDecorators(false).length, 0);
});

test('book parser registry supports priority overrides, sniffers, dynamic extensions, and disposal', async () => {
  clearBookParsersForTest();
  const ctx = createPluginContext('vendor.formats');

  // Register a low-priority default `.org` parser and a higher-priority sniffer override.
  ctx.registerBookParser({
    id: 'org.basic',
    extensions: ['.org'],
    format: 'md',
    priority: 1,
    parse: async () => ({ meta: { id: 'basic' }, chapters: [] }),
  });
  ctx.registerBookParser({
    id: 'org.special',
    extensions: ['org'],
    format: 'md',
    priority: 10,
    canParse: async (file) => (await file.text()).startsWith('#+SPECIAL'),
    parse: async () => ({ meta: { id: 'special' }, chapters: [] }),
  });

  assert.ok(getSupportedBookExtensions().includes('.org'));
  assert.deepEqual(bookFileType('notes.ORG'), { extension: 'org', format: 'md' });

  const regularFile = new File(['* Regular heading'], 'notes.org');
  const specialFile = new File(['#+SPECIAL\n* Special'], 'notes.org');
  const resolvedRegular = await resolveBookParser(regularFile);
  const resolvedSpecial = await resolveBookParser(specialFile);
  assert.equal(resolvedRegular?.parser.id, 'org.basic');
  assert.equal(resolvedSpecial?.parser.id, 'org.special');

  ctx.dispose();
  assert.equal(await resolveBookParser(regularFile), null);
});

test('PlipPluginContext registers plugin i18n bundles and language packs and disposes both cleanly', async () => {
  const ctx = createPluginContext('vendor.i18n-demo');
  ctx.registerTranslations({
    en: { '自定义词条': 'Custom Phrase' },
  });
  ctx.registerLanguagePack({
    locale: 'fr',
    label: 'Français',
    fallbackLocale: 'en',
    load: () => ({ '设置': 'Paramètres' }),
  });

  try {
    setLanguagePreference('en');
    await ensureLocaleLoaded('en');
    assert.equal(ctx.t('自定义词条'), 'Custom Phrase');
    assert.equal(ctx.t('保存'), 'Save');

    assert.ok(getLanguageOptions().some((opt) => opt.value === 'fr'));
    setLanguagePreference('fr');
    await ensureLocaleLoaded('fr');
    assert.equal(translate('设置'), 'Paramètres');
    // Plugin phrase falls back to English when current locale is a custom pack with fallbackLocale 'en'.
    assert.equal(ctx.t('自定义词条'), 'Custom Phrase');

    ctx.dispose();
    assert.equal(getLanguageOptions().some((opt) => opt.value === 'fr'), false);
    setLanguagePreference('en');
    await ensureLocaleLoaded('en');
    assert.equal(ctx.t('自定义词条'), '自定义词条');
  } finally {
    ctx.dispose();
    setLanguagePreference('zh-CN');
  }
});
