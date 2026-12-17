import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestStudyLanguage } from './selectionLanguage.ts';

test('uses the selected script when it differs from the book language', () => {
  assert.equal(suggestStudyLanguage('you get books', 'zh-CN'), 'en');
  assert.equal(suggestStudyLanguage('図書館で本を借りました。', 'en'), 'ja');
  assert.equal(suggestStudyLanguage('도서관에서 책을 읽었습니다.', 'en'), 'ko');
  assert.equal(suggestStudyLanguage('上下文工程', 'en'), 'zh-CN');
});

test('uses a compatible language hint for ambiguous selections', () => {
  assert.equal(suggestStudyLanguage('Bonjour à toutes et à tous!', 'fr-CA'), 'fr');
  assert.equal(suggestStudyLanguage('這是一段文字', 'zh-Hant-TW'), 'zh-TW');
  assert.equal(suggestStudyLanguage('図書館', 'ja'), 'ja');
});

test('survives non-string language metadata (comics store an array)', () => {
  assert.equal(suggestStudyLanguage('上下文工程', ['zh']), 'zh-CN');
  assert.equal(suggestStudyLanguage('上下文工程', undefined), 'zh-CN');
  assert.equal(suggestStudyLanguage('上下文工程', null), 'zh-CN');
});
