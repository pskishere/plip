import assert from 'node:assert/strict';
import test from 'node:test';
import { readImageDimensions, rememberImageDimensions } from './imageDimensions.ts';

test('a measured picture keeps its box when the chapter remounts', () => {
  const src = 'plipasset://book/cover.jpg';
  assert.equal(readImageDimensions(src), undefined);
  rememberImageDimensions(src, 531, 767);
  assert.deepEqual(readImageDimensions(src), { width: 531, height: 767 });
  rememberImageDimensions(src, 0, 10);
  assert.deepEqual(readImageDimensions(src), { width: 531, height: 767 });
});
