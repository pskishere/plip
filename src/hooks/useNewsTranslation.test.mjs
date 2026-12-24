import assert from 'node:assert/strict';
import test from 'node:test';
import { newsTranslationParts, newsTranslationsFromResult } from './useNewsTranslation.ts';

test('packs each headline and summary into one batch without colliding indices', () => {
  const parts = newsTranslationParts([
    { id: 'a', title: 'Fed holds rates', description: 'The central bank left rates unchanged.' },
    { id: 'b', title: 'No summary', description: '' },
    { id: 'c', title: '', description: 'Skipped because there is no headline.' },
  ]);

  assert.deepEqual(parts.map((part) => [part.index, part.id, part.field]), [
    [0, 'a', 'title'],
    [1, 'a', 'description'],
    [2, 'b', 'title'],
  ]);
  assert.deepEqual(parts.map((part) => part.text), [
    'Fed holds rates',
    'The central bank left rates unchanged.',
    'No summary',
  ]);
});

test('publishes a headline only when its translation came back', () => {
  const parts = newsTranslationParts([
    { id: 'a', title: 'Fed holds rates', description: 'Unchanged.' },
    { id: 'b', title: 'Chip launch', description: 'A new processor.' },
  ]);

  const translated = newsTranslationsFromResult(parts, {
    0: ' 美联储维持利率 ',
    2: '芯片发布',
    3: ' 一款新处理器 ',
  });

  assert.deepEqual(translated, {
    a: { title: '美联储维持利率', description: '' },
    b: { title: '芯片发布', description: '一款新处理器' },
  });
});
