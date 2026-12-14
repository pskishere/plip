import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolvePdfPixelDensity,
  selectChaptersToEvict,
  toChapterStub,
  upsertWithLruLimit,
} from './mobilePerf.ts';

test('selectChaptersToEvict keeps reading window and pinned audio chapter', () => {
  const loaded = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const evicted = selectChaptersToEvict(loaded, 8, {
    keepBefore: 2,
    keepAfter: 3,
    maxLoaded: 7,
    pinnedIndices: [1],
  });
  // Keep 6..11 and pinned 1 -> evict 0, 2, 3, 4, 5 sorted furthest-first.
  assert.deepEqual(evicted, [0, 2, 3, 4, 5]);
});

test('selectChaptersToEvict does nothing when under maxLoaded threshold', () => {
  const loaded = new Set([0, 1, 2, 3, 4, 5]);
  assert.deepEqual(selectChaptersToEvict(loaded, 5, { maxLoaded: 7 }), []);
});

test('toChapterStub drops blocks while preserving metadata', () => {
  const chapter = {
    index: 3,
    title: 'Chapter 4',
    blocks: [{ type: 'paragraph', text: 'hello' }],
    charCount: 5,
  };
  const stub = toChapterStub(chapter);
  assert.equal(stub.index, 3);
  assert.equal(stub.title, 'Chapter 4');
  assert.equal(stub.charCount, 5);
  assert.deepEqual(stub.blocks, []);
  // Already-empty chapter returns same reference.
  assert.equal(toChapterStub(stub), stub);
});

test('upsertWithLruLimit evicts oldest entries and protects pinnedKey', () => {
  let cache = {};
  cache = upsertWithLruLimit(cache, 'k0', 0, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k1', 1, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k2', 2, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k3', 3, 3, 'k0');
  // k0 is pinned, so k1 (oldest unpinned) is evicted instead.
  assert.deepEqual(Object.keys(cache), ['k0', 'k2', 'k3']);

  // Touching k2 moves it to the most-recent position.
  cache = upsertWithLruLimit(cache, 'k2', 22, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k4', 4, 3, 'k0');
  assert.deepEqual(Object.keys(cache), ['k0', 'k2', 'k4']);
  assert.equal(cache.k2, 22);
});

test('resolvePdfPixelDensity caps mobile at 1.75x and desktop at 2x', () => {
  assert.equal(resolvePdfPixelDensity(3, true), 1.75);
  assert.equal(resolvePdfPixelDensity(2, true), 1.75);
  assert.equal(resolvePdfPixelDensity(1.5, true), 1.5);
  assert.equal(resolvePdfPixelDensity(3, false), 2);
  assert.equal(resolvePdfPixelDensity(0, true), 1);
});
