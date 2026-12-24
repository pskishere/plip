import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultLocale,
  getLanguageOptions,
  isLanguagePreference,
  systemLocale,
} from './languages.ts';
import {
  ensureLocaleLoaded,
  getLocale,
  localizePluginLabel,
  registerLanguagePack,
  registerPluginTranslations,
  setLanguagePreference,
  translate,
  translatePlugin,
} from './index.ts';
import { english } from './en.ts';
import { japanese } from './ja.ts';
import { traditional } from './zhTW.ts';
import { NOTES_TRANSLATIONS } from '../../plugins/notes/i18nCatalog.ts';
import { AI_TRANSLATIONS } from '../../plugins/ai/i18n.ts';

test('Simplified Chinese is the default and existing preferences remain valid', () => {
  assert.equal(defaultLocale, 'zh-CN');
  for (const value of ['system', 'zh-CN', 'zh-TW', 'ja', 'en']) {
    assert.ok(isLanguagePreference(value));
  }
  assert.equal(isLanguagePreference(null), false);
  assert.equal(isLanguagePreference('fr'), false);
});

test('system language respects preference order and Chinese script', () => {
  for (const [languages, expected] of [
    [[], 'zh-CN'], [['de-DE'], 'zh-CN'], [['invalid tag', 'fr', 'zh-HK'], 'zh-TW'],
    [['zh-Hans-TW'], 'zh-CN'], [['zh-Hant-CN'], 'zh-TW'],
    [['ja-JP', 'en-US'], 'ja'], [['en-GB', 'ja'], 'en'],
  ]) {
    assert.equal(systemLocale(languages), expected);
  }
});

const parameters = (text) => [...new Set(text.match(/\{\w+\}/g))].sort();

function assertEnglishEntriesValid(catalog) {
  for (const [source, translated] of Object.entries(catalog)) {
    const expected = parameters(source);
    if (Array.isArray(translated)) {
      assert.equal(translated.length, 3, source);
      const [countParam, singular, plural] = translated;
      assert.ok(expected.includes(`{${countParam}}`), `${source} missing plural param ${countParam}`);
      assert.ok(singular.trim().length, source);
      assert.ok(plural.trim().length, source);
      assert.deepEqual(parameters(singular), expected, source);
      assert.deepEqual(parameters(plural), expected, source);
    } else {
      assert.ok(translated.trim().length, source);
      assert.deepEqual(parameters(translated), expected, source);
    }
  }
}

test('en includes valid strings and plural tuples with matching interpolation parameters', () => {
  assertEnglishEntriesValid(english);
});

for (const [locale, catalog] of Object.entries({ ja: japanese, 'zh-TW': traditional })) {
  test(`${locale} includes every message and its interpolation parameters`, () => {
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(english).sort());
    for (const [source, translated] of Object.entries(catalog)) {
      assert.ok(translated.trim().length, source);
      assert.deepEqual(parameters(translated), parameters(source), source);
    }
  });
}

for (const [pluginName, bundle] of Object.entries({
  'plip.notes': NOTES_TRANSLATIONS,
  'plip.ai': AI_TRANSLATIONS,
})) {
  test(`${pluginName} translation bundle has full en/ja/zh-TW parity and does not duplicate host keys`, () => {
    const enKeys = Object.keys(bundle.en).sort();
    assert.ok(enKeys.length > 0);
    assertEnglishEntriesValid(bundle.en);
    for (const locale of ['ja', 'zh-TW']) {
      const catalog = bundle[locale];
      assert.deepEqual(Object.keys(catalog).sort(), enKeys);
      for (const [source, translated] of Object.entries(catalog)) {
        assert.ok(typeof translated === 'string' && translated.trim().length > 0, `${pluginName}[${locale}] ${source}`);
        assert.deepEqual(parameters(translated), parameters(source), `${pluginName}[${locale}] ${source}`);
      }
    }
    const duplicatedInHost = enKeys.filter((key) => Object.hasOwn(english, key));
    assert.deepEqual(duplicatedInHost, [], `${pluginName} keys duplicated in host catalog`);
  });
}

test('registerLanguagePack extends host languages, falls back cleanly, protects built-ins, and disposes', async () => {
  for (const builtin of ['zh-CN', 'zh-TW', 'en', 'ja']) {
    assert.throws(
      () => registerLanguagePack({ locale: builtin, label: 'Override', load: () => ({}) }),
      /cannot be overridden/,
    );
  }
  assert.throws(
    () => registerLanguagePack({ locale: 'invalid tag!', label: 'Bad', load: () => ({}) }),
    /Invalid locale tag/,
  );

  const dispose = registerLanguagePack({
    locale: 'ko',
    label: '한국어',
    fallbackLocale: 'en',
    load: async () => ({
      '设置': '설정',
      '我的': '내 서재',
    }),
  });

  try {
    assert.ok(getLanguageOptions().some((opt) => opt.value === 'ko' && opt.label === '한국어'));
    assert.equal(isLanguagePreference('ko'), true);
    assert.equal(systemLocale(['ko-KR', 'en-US']), 'ko');

    setLanguagePreference('ko');
    await ensureLocaleLoaded('ko');
    assert.equal(getLocale(), 'ko');
    assert.equal(translate('设置'), '설정');
    // Unprovided key falls back safely to fallbackLocale ('en').
    assert.equal(translate('取消'), 'Cancel');
  } finally {
    dispose();
    setLanguagePreference('zh-CN');
  }

  assert.equal(getLanguageOptions().some((opt) => opt.value === 'ko'), false);
  assert.equal(isLanguagePreference('ko'), false);
  assert.equal(getLocale(), 'zh-CN');
});

test('registerPluginTranslations isolates plugin namespaces, falls back to host, and cleans up on dispose', async () => {
  const dispose = registerPluginTranslations('vendor.flashcards', {
    en: {
      '词卡复习': 'Flashcard Review',
      '共 {count} 张词卡': ['count', '{count} card', '{count} cards'],
      // Even if a plugin defines a key that exists in host, it must NEVER overwrite host translate().
      '取消': 'Dismiss Card',
    },
    ja: {
      '词卡复习': 'フラッシュカード復習',
    },
  });

  try {
    setLanguagePreference('en');
    await ensureLocaleLoaded('en');

    assert.equal(translatePlugin('vendor.flashcards', '词卡复习'), 'Flashcard Review');
    assert.equal(translatePlugin('vendor.flashcards', '共 {count} 张词卡', { count: 1 }), '1 card');
    assert.equal(translatePlugin('vendor.flashcards', '共 {count} 张词卡', { count: 5 }), '5 cards');
    assert.equal(localizePluginLabel('vendor.flashcards', '词卡复习'), 'Flashcard Review');

    // Plugin namespace override stays scoped to that plugin; host and other plugins stay untouched.
    assert.equal(translatePlugin('vendor.flashcards', '取消'), 'Dismiss Card');
    assert.equal(translate('取消'), 'Cancel');
    assert.equal(translatePlugin('vendor.other', '取消'), 'Cancel');

    // Shared UI string not in plugin bundle falls back seamlessly to host catalog.
    assert.equal(translatePlugin('vendor.flashcards', '保存'), 'Save');

    // Switching to ja resolves plugin ja entry.
    setLanguagePreference('ja');
    await ensureLocaleLoaded('ja');
    assert.equal(translatePlugin('vendor.flashcards', '词卡复习'), 'フラッシュカード復習');

    // Disposing removes plugin translations cleanly.
    dispose();
    assert.equal(translatePlugin('vendor.flashcards', '词卡复习'), '词卡复习');
    setLanguagePreference('en');
    await ensureLocaleLoaded('en');
    assert.equal(translatePlugin('vendor.flashcards', '取消'), 'Cancel');
  } finally {
    dispose();
    setLanguagePreference('zh-CN');
  }
});
