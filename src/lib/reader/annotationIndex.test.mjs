import assert from 'node:assert/strict';
import test from 'node:test';
import {
  annotationBlockKey,
  buildBookAnnotationIndex,
  EMPTY_CHAPTER_ANNOTATIONS,
} from './annotationIndex.ts';

function makeAnnotation(id, chapterIndex, blockIndex, extra = {}) {
  return {
    id,
    bookId: 'book-1',
    chapterIndex,
    blockIndex,
    startOffset: 0,
    endOffset: 5,
    quote: `quote-${id}`,
    color: 'yellow',
    style: 'highlight',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

test('annotationBlockKey distinguishes source blocks from translated blocks without collision', () => {
  assert.equal(annotationBlockKey(0), 0);
  assert.equal(annotationBlockKey(12), 12);
  assert.equal(annotationBlockKey(0, 'en'), 'en:0');
  assert.equal(annotationBlockKey(0, 'ja'), 'ja:0');
  assert.notEqual(annotationBlockKey(0), annotationBlockKey(0, 'en'));
  assert.notEqual(annotationBlockKey(0, 'en'), annotationBlockKey(0, 'ja'));
});

test('buildBookAnnotationIndex returns and reuses an empty map when disabled or empty', () => {
  assert.equal(EMPTY_CHAPTER_ANNOTATIONS.size, 0);

  const empty1 = buildBookAnnotationIndex([], true);
  assert.equal(empty1.size, 0);

  const empty2 = buildBookAnnotationIndex([], true, empty1);
  assert.equal(empty2, empty1);

  const sample = [makeAnnotation('a1', 0, 1)];
  const disabled1 = buildBookAnnotationIndex(sample, false);
  assert.equal(disabled1.size, 0);

  const disabled2 = buildBookAnnotationIndex(sample, false, disabled1);
  assert.equal(disabled2, disabled1);
});

test('buildBookAnnotationIndex groups multi-chapter source and translated annotations in order', () => {
  const a1 = makeAnnotation('a1', 0, 2);
  const a2 = makeAnnotation('a2', 0, 2, { startOffset: 10, endOffset: 15 });
  const a3 = makeAnnotation('a3', 0, 2, { translationLanguage: 'en' });
  const a4 = makeAnnotation('a4', 1, 0);
  const a5 = makeAnnotation('a5', 2, 5, { translationLanguage: 'ja' });

  const index = buildBookAnnotationIndex([a1, a2, a3, a4, a5], true);

  assert.equal(index.size, 3);
  assert.deepEqual(index.get(0)?.get(annotationBlockKey(2)), [a1, a2]);
  assert.deepEqual(index.get(0)?.get(annotationBlockKey(2, 'en')), [a3]);
  assert.deepEqual(index.get(1)?.get(annotationBlockKey(0)), [a4]);
  assert.deepEqual(index.get(2)?.get(annotationBlockKey(5, 'ja')), [a5]);
});

test('buildBookAnnotationIndex preserves references for untouched chapters and blocks', () => {
  const ch0b1 = makeAnnotation('a1', 0, 1);
  const ch0b2 = makeAnnotation('a2', 0, 2);
  const ch1b0 = makeAnnotation('a3', 1, 0);
  const ch1b3 = makeAnnotation('a4', 1, 3);
  const ch1b3En = makeAnnotation('a5', 1, 3, { translationLanguage: 'en' });

  const prev = buildBookAnnotationIndex([ch0b1, ch0b2, ch1b0, ch1b3, ch1b3En], true);

  // Rebuilding with a fresh outer array containing identical annotation objects
  // must return the exact same outer index map reference.
  const identical = buildBookAnnotationIndex([ch0b1, ch0b2, ch1b0, ch1b3, ch1b3En], true, prev);
  assert.equal(identical, prev);

  // Adding one highlight to chapter 1 block 3 must keep chapter 0's map and
  // chapter 1's untouched block arrays referentially identical.
  const ch1b3Second = makeAnnotation('a6', 1, 3, { startOffset: 8, endOffset: 12 });
  const afterAdd = buildBookAnnotationIndex(
    [ch0b1, ch0b2, ch1b0, ch1b3, ch1b3En, ch1b3Second],
    true,
    prev,
  );

  assert.notEqual(afterAdd, prev);
  assert.equal(afterAdd.get(0), prev.get(0));
  assert.notEqual(afterAdd.get(1), prev.get(1));
  assert.equal(afterAdd.get(1)?.get(annotationBlockKey(0)), prev.get(1)?.get(annotationBlockKey(0)));
  assert.equal(
    afterAdd.get(1)?.get(annotationBlockKey(3, 'en')),
    prev.get(1)?.get(annotationBlockKey(3, 'en')),
  );
  assert.notEqual(afterAdd.get(1)?.get(annotationBlockKey(3)), prev.get(1)?.get(annotationBlockKey(3)));
  assert.deepEqual(afterAdd.get(1)?.get(annotationBlockKey(3)), [ch1b3, ch1b3Second]);

  // Editing a single annotation (replacing object reference) invalidates only its block and chapter.
  const ch0b2Edited = { ...ch0b2, note: 'updated thought', updatedAt: 2 };
  const afterEdit = buildBookAnnotationIndex(
    [ch0b1, ch0b2Edited, ch1b0, ch1b3, ch1b3En, ch1b3Second],
    true,
    afterAdd,
  );

  assert.equal(afterEdit.get(1), afterAdd.get(1));
  assert.notEqual(afterEdit.get(0), afterAdd.get(0));
  assert.equal(afterEdit.get(0)?.get(annotationBlockKey(1)), afterAdd.get(0)?.get(annotationBlockKey(1)));
  assert.notEqual(afterEdit.get(0)?.get(annotationBlockKey(2)), afterAdd.get(0)?.get(annotationBlockKey(2)));
  assert.deepEqual(afterEdit.get(0)?.get(annotationBlockKey(2)), [ch0b2Edited]);
});

test('buildBookAnnotationIndex handles removals cleanly while preserving untouched chapters', () => {
  const ch0b1 = makeAnnotation('a1', 0, 1);
  const ch1b0 = makeAnnotation('a2', 1, 0);
  const ch1b1 = makeAnnotation('a3', 1, 1);

  const prev = buildBookAnnotationIndex([ch0b1, ch1b0, ch1b1], true);

  // Remove one block from chapter 1: chapter 0 stays identical, chapter 1 block 0 stays identical.
  const afterBlockRemove = buildBookAnnotationIndex([ch0b1, ch1b0], true, prev);
  assert.equal(afterBlockRemove.get(0), prev.get(0));
  assert.notEqual(afterBlockRemove.get(1), prev.get(1));
  assert.equal(afterBlockRemove.get(1)?.get(annotationBlockKey(0)), prev.get(1)?.get(annotationBlockKey(0)));
  assert.equal(afterBlockRemove.get(1)?.get(annotationBlockKey(1)), undefined);

  // Remove the last annotation in chapter 1: chapter 1 disappears, chapter 0 still reused.
  const afterChapterRemove = buildBookAnnotationIndex([ch0b1], true, afterBlockRemove);
  assert.equal(afterChapterRemove.size, 1);
  assert.equal(afterChapterRemove.get(0), afterBlockRemove.get(0));
  assert.equal(afterChapterRemove.get(1), undefined);
});
