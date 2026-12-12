import assert from 'node:assert/strict';
import test from 'node:test';
import { comicImagesInChapter, isComicPageLabel } from './comicPageLayout.ts';

test('accepts common comic page labels including Page-N, filenames, and CJK labels', () => {
  const accepted = [
    ['Page-1', 'paragraph', '第 1 章', '龙珠(第5部29-35卷)'],
    ['Page-6', 'paragraph', '第 6 章', '龙珠(第5部29-35卷)'],
    ['Page-1266', 'paragraph', '第 1266 章', '龙珠(第5部29-35卷)'],
    ['page_001', 'paragraph', '第 1 章', 'Demo'],
    ['P.12', 'paragraph', '第 12 章', 'Demo'],
    ['p001a', 'paragraph', '第 1 章', 'Demo'],
    ['0008', 'paragraph', '第 8 章', '火影忍者'],
    ['63- (19)', 'paragraph', '第 19 章', '火影忍者'],
    ['1 / 180', 'paragraph', '第 1 章', 'Demo'],
    ['Vol.29 Ch.1 - Page 6', 'paragraph', '第 6 章', 'Demo'],
    ['index_split_004', 'paragraph', '第 4 章', 'Demo'],
    ['cover', 'paragraph', '总封面', '火影忍者'],
    ['cover.jpg', 'paragraph', '封面', 'Demo'],
    ['db29_001.jpg', 'paragraph', '第 1 章', '龙珠'],
    ['版权页', 'paragraph', '版权页', '龙珠'],
    ['卷一目录', 'paragraph', '第 5 章', '火影忍者'],
    ['第6页', 'paragraph', '第 6 章', 'Demo'],
    ['第 1 话', 'paragraph', '第 1 章', 'Demo'],
    ['卷二十九 悟空落败！', 'paragraph', '卷二十九 悟空落败！', '龙珠'],
    ['火影忍者', 'paragraph', '第 1 章', '火影忍者（第1部）'],
  ];

  for (const [text, kind, chapterTitle, bookTitle] of accepted) {
    assert.equal(
      isComicPageLabel(text, kind, chapterTitle, bookTitle),
      true,
      `expected "${text}" to be treated as a comic page label`,
    );
  }
});

test('rejects real prose paragraphs and captions', () => {
  const rejected = [
    ['A real paragraph.', 'paragraph', 'Part 2', 'Demo (Volume 1)'],
    ['Page 6 shows the map.', 'paragraph', '第 6 章', 'Demo'],
    ['Chapter 1: Into the Wild', 'paragraph', 'Chapter 2', 'Demo'],
    ['Figure 1: Architecture', 'paragraph', 'Intro', 'Demo'],
    ['这是一段真正的正文内容。', 'paragraph', '第 1 章', 'Demo'],
    ['Hello world', 'paragraph', 'Intro', 'Demo'],
  ];

  for (const [text, kind, chapterTitle, bookTitle] of rejected) {
    assert.equal(
      isComicPageLabel(text, kind, chapterTitle, bookTitle),
      false,
      `expected "${text}" to be rejected as prose`,
    );
  }
});

test('extracts comic image block positions from chapters with Page-N labels', () => {
  const image = { type: 'image', src: 'data:image/jpeg;base64,abc' };
  const chapter = {
    title: '第 6 章',
    blocks: [{ type: 'paragraph', text: 'Page-6' }, image],
  };
  assert.deepEqual(comicImagesInChapter(chapter, '龙珠(第5部29-35卷)'), [1]);

  const proseChapter = {
    title: '第 6 章',
    blocks: [image, { type: 'paragraph', text: 'A real paragraph.' }],
  };
  assert.equal(comicImagesInChapter(proseChapter, '龙珠(第5部29-35卷)'), undefined);

  const scannedPdfChapter = {
    title: '7',
    blocks: [
      { type: 'heading', level: 1, text: '7' },
      { type: 'image', src: 'data:image/jpeg;base64,abc', alt: '第 28 页', caption: '第 28 页' },
    ],
  };
  assert.deepEqual(comicImagesInChapter(scannedPdfChapter, '炁体源流 上'), [1]);
});
