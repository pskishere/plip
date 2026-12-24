import assert from 'node:assert/strict';
import test from 'node:test';
import {
  imagePagesOfChapter,
  outlineIsPageIndex,
  previousScanSpreadStart,
  scanChapterSpread,
} from './scannedPages.ts';

function pages(count, start = 1) {
  return Array.from({ length: count }, (_, index) => ({ page: start + index }));
}

function outline(titles, startPage = 1) {
  return titles.map((title, index) => ({ title, startPage: startPage + index }));
}

test('a bookmark on every page is not a chapter list', () => {
  const titles = ['封面', '书名', '版权', ...Array.from({ length: 20 }, (_, index) => String(index + 1))];
  assert.equal(outlineIsPageIndex(outline(titles), pages(titles.length)), true);
});

test('numbered chapters that span many pages stay chapters', () => {
  const sections = Array.from({ length: 12 }, (_, index) => ({
    title: String(index + 1),
    startPage: index * 20 + 1,
  }));
  assert.equal(outlineIsPageIndex(sections, pages(240)), false);
});

test('a short outline is kept even when each entry is one page', () => {
  assert.equal(outlineIsPageIndex(outline(['1', '2', '3', '4']), pages(4)), false);
});

function scanChapter(index, title, pdfPage) {
  return {
    id: `book:${index}`,
    bookId: 'book',
    index,
    title,
    level: 0,
    charCount: 120,
    blocks: [
      { type: 'heading', level: 1, text: title },
      { type: 'image', src: `page-${pdfPage}`, caption: `第 ${pdfPage} 页` },
    ],
    pdfPageStarts: [{ page: pdfPage, blockIndex: 0 }],
  };
}

test('a page-number heading is not a second copy of the picture', () => {
  const chapter = scanChapter(91, '89', 93);
  const images = imagePagesOfChapter(chapter);
  assert.equal(images.length, 1);
  assert.equal(images[0].blockIndex, 1);
  assert.equal(images[0].pdfPage, 93);
});

test('a chapter with prose is not a scanned page', () => {
  const chapter = scanChapter(1, '序', 3);
  chapter.blocks.push({ type: 'paragraph', text: '正文' });
  assert.equal(imagePagesOfChapter(chapter), null);
  assert.equal(scanChapterSpread([chapter], 0, 2), null);
});

test('facing scanned pages stay paired when turning', () => {
  const chapters = [
    {
      ...scanChapter(0, '封面', 1),
      blocks: [
        { type: 'heading', level: 1, text: '封面' },
        { type: 'image', src: 'a' },
        { type: 'image', src: 'b' },
      ],
    },
    scanChapter(1, '书名', 3),
    ...Array.from({ length: 6 }, (_, index) => scanChapter(index + 2, String(index + 1), index + 4)),
  ];

  const odd = scanChapterSpread(chapters, 5, 2);
  assert.deepEqual(odd.pages.map((page) => page.chapterIndex), [4, 5]);
  assert.equal(previousScanSpreadStart(chapters, odd, 2), 2);

  const even = scanChapterSpread(chapters, 2, 2);
  assert.deepEqual(even.pages.map((page) => page.pdfPage), [4, 5]);
  assert.equal(previousScanSpreadStart(chapters, even, 2), 1);

  const alone = scanChapterSpread(chapters, 1, 2);
  assert.deepEqual(alone.pages.map((page) => page.chapterIndex), [1]);
  assert.equal(previousScanSpreadStart(chapters, alone, 2), 0);
});

test('an unloaded facing page keeps its side of the spread', () => {
  const open = scanChapter(5, '89', 93);
  const pending = { ...scanChapter(4, '88', 92), blocks: [] };
  const spread = scanChapterSpread([pending, open], 1, 2);
  assert.equal(spread.start, 0);
  assert.equal(spread.count, 2);
  assert.equal(spread.pages[0], null);
  assert.equal(spread.pages[1].chapterIndex, 1);
});
