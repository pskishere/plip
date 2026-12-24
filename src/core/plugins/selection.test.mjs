import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSelectionSnapshot } from './selection.ts';

test('captureSelectionSnapshot returns an immutable normalized snapshot with a unique sessionId', () => {
  const a = captureSelectionSnapshot({
    bookId: 'book-1',
    isPrivate: true,
    chapterIndex: 2,
    blockIndex: 7,
    text: 'Selected passage',
    startOffset: -5,
    endOffset: 10,
    language: 'en',
    source: 'reflow',
  });
  const b = captureSelectionSnapshot({
    bookId: 'book-1',
    isPrivate: false,
    chapterIndex: 2,
    blockIndex: 7,
    text: 'Selected passage',
    startOffset: 15,
    endOffset: 4,
    source: 'pdf',
  });

  assert.ok(Object.isFrozen(a));
  assert.notEqual(a.sessionId, b.sessionId);
  assert.equal(a.startOffset, 0);
  assert.equal(a.endOffset, 10);
  assert.equal(a.isPrivate, true);
  assert.equal(a.language, 'en');
  assert.equal(b.startOffset, 15);
  assert.equal(b.endOffset, 15);
  assert.equal(b.source, 'pdf');
  assert.throws(() => {
    a.text = 'mutated';
  }, TypeError);
});
