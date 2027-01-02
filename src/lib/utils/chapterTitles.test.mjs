import test from 'node:test';
import assert from 'node:assert/strict';

import {
  inferChapterHeadingFromBlocks,
  isFilePathOrFilenameTitle,
  needsTocTitleRepair,
  repairTocFromChapters,
  resolveParsedChapterTitles,
  sanitizeBookTitle,
  sanitizeTocDisplayTitle,
} from './chapterTitles.ts';

const CONVERTER_PATH =
  '/input/import-1/Build a Large Language Model (From Scratch) 从零开始构建大型语言模型 (Sebastian Raschka) (Z-Library).pdf';

test('isFilePathOrFilenameTitle catches converter container paths and filenames without false positives', () => {
  assert.equal(isFilePathOrFilenameTitle(CONVERTER_PATH), true);
  assert.equal(isFilePathOrFilenameTitle('C:\\Users\\demo\\book.pdf'), true);
  assert.equal(isFilePathOrFilenameTitle('index_split_004.html'), true);
  assert.equal(isFilePathOrFilenameTitle('index_split_004'), true);
  assert.equal(isFilePathOrFilenameTitle('Book Title.epub'), true);
  assert.equal(isFilePathOrFilenameTitle('unknown'), true);

  // Legitimate chapter titles must not be flagged.
  assert.equal(isFilePathOrFilenameTitle('Chapter 1: Understanding Large Language Models'), false);
  assert.equal(isFilePathOrFilenameTitle('第 3 章 注意力机制'), false);
  assert.equal(isFilePathOrFilenameTitle('1.2 Tokenizing text'), false);
  assert.equal(isFilePathOrFilenameTitle('Break'), false);
  assert.equal(isFilePathOrFilenameTitle('HTTP/2 & WebSockets'), false);
});

test('resolveParsedChapterTitles strips converter paths, break artifacts, and repeated <title> tags', () => {
  const bookTitle = sanitizeBookTitle(CONVERTER_PATH, 'Build a Large Language Model (From Scratch)');
  assert.equal(bookTitle, 'Build a Large Language Model (From Scratch)');

  const resolved = resolveParsedChapterTitles(
    [
      {
        index: 0,
        tocTitle: 'break',
        htmlTitle: CONVERTER_PATH,
        blocks: [{ type: 'paragraph', text: 'Preface' }, { type: 'paragraph', text: 'Welcome to this book.' }],
      },
      {
        index: 1,
        htmlTitle: CONVERTER_PATH,
        blocks: [
          { type: 'paragraph', text: 'Chapter 1' },
          { type: 'paragraph', text: 'Understanding large language models' },
          { type: 'paragraph', text: 'Large language models have reshaped natural language processing.' },
        ],
      },
      {
        index: 2,
        htmlTitle: CONVERTER_PATH,
        blocks: [
          { type: 'paragraph', text: '1.1 What is an LLM?' },
          { type: 'paragraph', text: 'An LLM is a neural network designed to understand and generate text.' },
        ],
      },
      {
        index: 3,
        htmlTitle: CONVERTER_PATH,
        blocks: [
          { type: 'paragraph', text: 'In the previous section, we saw how tokenization works in practice.' },
        ],
      },
      {
        index: 4,
        htmlTitle: bookTitle,
        blocks: [
          { type: 'paragraph', text: '2 Working with text data' },
          { type: 'paragraph', text: 'This chapter covers preparing text for LLM training.' },
        ],
      },
      {
        index: 5,
        tocTitle: 'Appendix A: Introduction to PyTorch',
        htmlTitle: CONVERTER_PATH,
        blocks: [{ type: 'paragraph', text: 'PyTorch basics.' }],
      },
    ],
    bookTitle,
  );

  assert.deepEqual(resolved, [
    'Preface',
    'Chapter 1 Understanding large language models',
    '1.1 What is an LLM?',
    '第 4 章',
    '2 Working with text data',
    'Appendix A: Introduction to PyTorch',
  ]);
});

test('needsTocTitleRepair and repairTocFromChapters fix already-imported books cleanly', () => {
  const dirtyToc = [
    { index: 0, title: 'break', level: 0, charCount: 123 },
    { index: 1, title: CONVERTER_PATH, level: 0, charCount: 316 },
    { index: 2, title: CONVERTER_PATH, level: 0, charCount: 5100 },
    { index: 3, title: CONVERTER_PATH, level: 0, charCount: 2300 },
    { index: 4, title: 'Appendix A', level: 0, charCount: 900 },
  ];
  assert.equal(needsTocTitleRepair(dirtyToc), true);
  assert.equal(sanitizeTocDisplayTitle(CONVERTER_PATH, 1), '第 2 章');
  assert.equal(sanitizeTocDisplayTitle('Appendix A', 4), 'Appendix A');

  const chapters = [
    {
      id: 'b:0', bookId: 'b', index: 0, title: 'break', level: 0, charCount: 123,
      blocks: [{ type: 'paragraph', text: 'About this book' }],
    },
    {
      id: 'b:1', bookId: 'b', index: 1, title: CONVERTER_PATH, level: 0, charCount: 316,
      blocks: [{ type: 'paragraph', text: '第 1 章 理解大语言模型' }],
    },
    {
      id: 'b:2', bookId: 'b', index: 2, title: CONVERTER_PATH, level: 0, charCount: 5100,
      blocks: [{ type: 'paragraph', text: 'Continuing from the previous figure, we now evaluate perplexity.' }],
    },
    {
      id: 'b:3', bookId: 'b', index: 3, title: CONVERTER_PATH, level: 0, charCount: 2300,
      blocks: [{ type: 'heading', level: 1, text: '3 Coding attention mechanisms' }],
    },
    {
      id: 'b:4', bookId: 'b', index: 4, title: 'Appendix A', level: 0, charCount: 900,
      blocks: [{ type: 'paragraph', text: 'Intro to PyTorch.' }],
    },
  ];

  const { toc, changed } = repairTocFromChapters(dirtyToc, chapters, 'Build a Large Language Model');
  assert.equal(changed, true);
  assert.deepEqual(
    toc.map((item) => item.title),
    [
      'About this book',
      '第 1 章 理解大语言模型',
      '第 3 章',
      '3 Coding attention mechanisms',
      'Appendix A',
    ],
  );
  assert.equal(needsTocTitleRepair(toc), false);
});

test('inferChapterHeadingFromBlocks skips page numbers and book-title running headers', () => {
  const heading = inferChapterHeadingFromBlocks(
    [
      { type: 'paragraph', text: '42' },
      { type: 'paragraph', text: 'Build a Large Language Model' },
      { type: 'paragraph', text: 'Chapter 2' },
      { type: 'paragraph', text: 'Working with text data' },
    ],
    'Build a Large Language Model',
  );
  assert.equal(heading, 'Chapter 2 Working with text data');
});
