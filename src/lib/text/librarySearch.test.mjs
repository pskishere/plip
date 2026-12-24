import assert from 'node:assert/strict';
import test from 'node:test';
import { findSearchMatch, findSearchRanges, foldSearchText, searchBookText } from './librarySearch.ts';

test('matches punctuation literally and ignores case in accented and Greek text', () => {
  const text = 'Vale "ÉCHO" \\ _% et ΟΣ';
  assert.deepEqual(findSearchMatch(text, foldSearchText('"écho" \\ _%')), {
    textOffset: text.indexOf('"ÉCHO"'), snippet: text,
  });
  assert.equal(findSearchMatch(text, foldSearchText('οσ'))?.snippet, text);
  assert.equal(findSearchMatch(text, foldSearchText('"écho" %_')), undefined);
});

test('keeps emoji whole and maps snippet boundaries through expanding lowercase characters', () => {
  const text = `${'😀'.repeat(10)}${'İ'.repeat(30)}"ÉCHO"${'🙂'.repeat(60)}`;
  assert.deepEqual(findSearchMatch(text, foldSearchText('"écho"')), {
    textOffset: 50,
    snippet: `…${'İ'.repeat(24)}"ÉCHO"${'🙂'.repeat(48)}…`,
  });
});

test('returns the original UTF-16 offsets for every occurrence in a paragraph', () => {
  const text = '😀İ 前段 ΟΣ，再一次 ος。';
  const ranges = [...findSearchRanges(text, foldSearchText('οσ'))];
  assert.deepEqual(ranges, [
    { start: text.indexOf('ΟΣ'), end: text.indexOf('ΟΣ') + 2 },
    { start: text.indexOf('ος'), end: text.indexOf('ος') + 2 },
  ]);
  assert.deepEqual(ranges.map(({ start, end }) => text.slice(start, end)), ['ΟΣ', 'ος']);
});

test('limits book results by occurrence and keeps chapter, paragraph, and text positions', () => {
  const text = 'İ😀 "ÉCHO"，再来 "écho"。';
  const firstChapter = { index: 2, title: 'First', blocks: [
    { type: 'image', src: '"écho"' },
    { type: 'paragraph', text },
  ] };
  const secondChapter = { index: 4, title: 'Second', blocks: [{ type: 'paragraph', text: '"ÉCHO"' }] };
  const result = searchBookText([firstChapter, secondChapter], ' "écho" ', 2);
  assert.deepEqual(
    result.map(hit => [hit.chapterIndex, hit.blockIndex, hit.textOffset, hit.match]),
    [[2, 1, text.indexOf('"ÉCHO"'), '"ÉCHO"'], [2, 1, text.indexOf('"écho"'), '"écho"']],
  );
  assert.deepEqual(searchBookText([firstChapter], '  ', 120), []);
});
