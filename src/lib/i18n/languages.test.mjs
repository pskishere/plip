import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultLocale, isLanguagePreference, systemLocale } from './languages.ts';
import { english } from './en.ts';
import { japanese } from './ja.ts';
import { traditional } from './zhTW.ts';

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

const parameters = text => [...new Set(text.match(/\{\w+\}/g))].sort();

test('en includes valid strings and plural tuples with matching interpolation parameters', () => {
  for (const [source, translated] of Object.entries(english)) {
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
