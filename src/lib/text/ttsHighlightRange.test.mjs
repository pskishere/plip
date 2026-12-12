import assert from 'node:assert/strict';
import test from 'node:test';
import { findTtsSentenceRange } from './ttsHighlightRange.ts';

test('highlights only the active sentence inside a multi-sentence translated paragraph', () => {
  const paragraph =
    'With this loud roar, a larch tree fell down. ' +
    'She picked up an axe and a short saw and began removing branches from the enormous tree. ' +
    'At every such moment, she felt as though she was preparing the remains of a giant.';
  const sentence = 'She picked up an axe and a short saw and began removing branches from the enormous tree.';
  const range = findTtsSentenceRange(paragraph, sentence, paragraph.indexOf(sentence));
  assert.deepEqual(range, {
    start: paragraph.indexOf(sentence),
    end: paragraph.indexOf(sentence) + sentence.length,
  });
  assert.equal(paragraph.slice(range.start, range.end), sentence);
});

test('uses startOffset to disambiguate repeated sentences within the same paragraph', () => {
  const paragraph = 'Yes, she thought. Everything changed after that night. Yes, she thought.';
  const sentence = 'Yes, she thought.';
  const secondOffset = paragraph.lastIndexOf(sentence);
  const range = findTtsSentenceRange(paragraph, sentence, secondOffset);
  assert.deepEqual(range, { start: secondOffset, end: secondOffset + sentence.length });
});

test('falls back to exact or prefix match when startOffset is missing or slightly shifted', () => {
  const paragraph = '  第一句中文译文。第二句中文译文比较长一些，用于测试偏移。';
  const sentence = '第二句中文译文比较长一些，用于测试偏移。';
  assert.deepEqual(findTtsSentenceRange(paragraph, sentence, null), {
    start: paragraph.indexOf(sentence),
    end: paragraph.indexOf(sentence) + sentence.length,
  });
  assert.deepEqual(findTtsSentenceRange(paragraph, sentence, paragraph.indexOf(sentence) - 1), {
    start: paragraph.indexOf(sentence),
    end: paragraph.indexOf(sentence) + sentence.length,
  });
});

test('highlights full paragraph only when sentence text is absent', () => {
  const paragraph = 'Single sentence paragraph.';
  assert.deepEqual(findTtsSentenceRange(paragraph, null), { start: 0, end: paragraph.length });
  assert.equal(findTtsSentenceRange('', 'anything'), null);
});
