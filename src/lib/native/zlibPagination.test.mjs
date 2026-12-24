import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveZlibPagination, zlibPageWindow } from './zlibPagination.ts';

test('the catalogue naming the next page means there is one', () => {
  const page = resolveZlibPagination(
    { current: 3, total_pages: 50, next: 4, before: 2, total_items: 493 },
    3,
    10,
  );
  assert.equal(page.page, 3);
  assert.equal(page.total_pages, 50);
  assert.equal(page.has_more, true);
  assert.equal(page.next_page, 4);
  assert.equal(page.prev_page, 2);
  assert.equal(page.total_items, 493);
});

test('a first page reports no previous page', () => {
  // The catalogue writes `false` rather than `null` for "no such page".
  const page = resolveZlibPagination({ current: 1, total_pages: 50, next: 2, before: false }, 1, 10);
  assert.equal(page.prev_page, null);
  assert.equal(page.next_page, 2);
  assert.equal(page.has_more, true);
});

test('the last page reports no further page', () => {
  const page = resolveZlibPagination({ current: 50, total_pages: 50, next: null, before: 49 }, 50, 10);
  assert.equal(page.has_more, false);
});

test('a catalogue without page counts keeps the pager alive', () => {
  const full = resolveZlibPagination({ current: 1 }, 1, 10);
  assert.equal(full.has_more, true);
  assert.equal(full.total_pages, 1);

  const partial = resolveZlibPagination({ current: 2 }, 2, 3);
  assert.equal(partial.has_more, false);
});

test('the total never falls below the current page', () => {
  const page = resolveZlibPagination({ current: 7, total_pages: 2 }, 7, 10);
  assert.equal(page.total_pages, 7);
});

test('the page window shows the current page and its neighbours', () => {
  assert.deepEqual(zlibPageWindow(5, 50, true), [1, 4, 5, 6, 50]);
});

test('the page window offers the next page when the total is unknown', () => {
  assert.deepEqual(zlibPageWindow(1, 1, true), [1, 2]);
});

test('the page window stays small on the first page', () => {
  assert.deepEqual(zlibPageWindow(1, 3, true), [1, 2, 3]);
});
