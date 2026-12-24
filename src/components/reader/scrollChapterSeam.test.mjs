import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCROLL_DEMOTE_RATIO,
  SCROLL_END_PROMOTE_RATIO,
  SCROLL_PROMOTE_RATIO,
  shouldDemoteToPreviousChapter,
  shouldPromoteToNextChapter,
} from './scrollChapterSeam.ts';

const HEIGHT = 800;

test('the scroll-end promote line stays above the demote line', () => {
  assert.ok(SCROLL_PROMOTE_RATIO < SCROLL_END_PROMOTE_RATIO);
  assert.ok(SCROLL_END_PROMOTE_RATIO < SCROLL_DEMOTE_RATIO);
});

test('a seam sitting in the lower half is not promoted just because scrolling stopped', () => {
  // 120px above the bottom used to count as "enough of the next chapter".
  // On this viewport that seam is still inside the demote band.
  assert.equal(shouldPromoteToNextChapter(HEIGHT - 120, HEIGHT, true), false);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * 0.64, HEIGHT, true), false);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * SCROLL_END_PROMOTE_RATIO, HEIGHT, true), true);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * SCROLL_END_PROMOTE_RATIO + 1, HEIGHT, true), false);
});

test('the forward line promotes before the scroll end, and the gap does not demote', () => {
  assert.equal(shouldPromoteToNextChapter(HEIGHT * SCROLL_PROMOTE_RATIO, HEIGHT, false), true);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * SCROLL_PROMOTE_RATIO + 1, HEIGHT, false), false);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * SCROLL_END_PROMOTE_RATIO, HEIGHT, true, false), false);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * SCROLL_DEMOTE_RATIO, HEIGHT, true, false), true);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * 0.9, HEIGHT, false, false), false);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * 0.1, HEIGHT, false, true), false);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * 0.1, HEIGHT, true, true, 8), false);
  assert.equal(shouldDemoteToPreviousChapter(HEIGHT * 0.1, HEIGHT, true, true, 400), true);
});

test('does not promote past a short chapter while the previous chapter is still visible', () => {
  assert.equal(shouldPromoteToNextChapter(HEIGHT * 0.2, HEIGHT, false, true), false);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * 0.2, HEIGHT, true, true), false);
  assert.equal(shouldPromoteToNextChapter(HEIGHT * 0.2, HEIGHT, false, false), true);
});
