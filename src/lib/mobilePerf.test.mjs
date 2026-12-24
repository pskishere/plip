import assert from 'node:assert/strict';
import test from 'node:test';
import { selectChaptersToEvict, upsertWithLruLimit } from './mobilePerf.ts';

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
  assert.deepEqual(selectChaptersToEvict(new Set([0, 1, 2, 3, 4, 5]), 5, { maxLoaded: 7 }), []);
});

test('upsertWithLruLimit evicts oldest entries and protects pinnedKey', () => {
  let cache = {};
  cache = upsertWithLruLimit(cache, 'k0', 0, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k1', 1, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k2', 2, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k3', 3, 3, 'k0');
  assert.deepEqual(Object.keys(cache), ['k0', 'k2', 'k3']);

  cache = upsertWithLruLimit(cache, 'k2', 22, 3, 'k0');
  cache = upsertWithLruLimit(cache, 'k4', 4, 3, 'k0');
  assert.deepEqual(Object.keys(cache), ['k0', 'k2', 'k4']);
  assert.equal(cache.k2, 22);
});
