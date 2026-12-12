import test from 'node:test';
import assert from 'node:assert/strict';
import { cueChapters, clock } from './transcriptChapters.ts';

const cue = (start, end, text) => ({ start, end, text });

test('a single cue becomes one chapter', () => {
  const chapters = cueChapters('book-1', [cue(0, 5, 'hello')]);
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].id, 'book-1:0');
  assert.equal(chapters[0].bookId, 'book-1');
  assert.equal(chapters[0].index, 0);
  assert.equal(chapters[0].blocks.length, 1);
  assert.equal(chapters[0].blocks[0].text, 'hello');
});

test('the chapter title carries the clock times', () => {
  const chapters = cueChapters('book-1', [cue(65, 75, 'a'), cue(75, 80, 'b')]);
  assert.match(chapters[0].title, /^1 · 1:05 – 1:20$/);
});

test('long transcripts are split into sections', () => {
  const cues = [];
  for (let index = 0; index < 40; index += 1) {
    const start = index * 60;
    cues.push(cue(start, start + 30, `line ${index}`));
  }
  const chapters = cueChapters('book-1', cues);
  assert.ok(chapters.length > 1, 'the transcript should be split');
  // Every cue ends up in exactly one chapter.
  const blocks = chapters.flatMap((chapter) => chapter.blocks);
  assert.equal(blocks.length, 40);
  assert.equal(blocks[0].text, 'line 0');
  assert.equal(blocks[39].text, 'line 39');
});

test('the chapters are numbered in order', () => {
  const cues = [];
  for (let index = 0; index < 40; index += 1) {
    const start = index * 60;
    cues.push(cue(start, start + 30, `line ${index}`));
  }
  const chapters = cueChapters('book-1', cues);
  chapters.forEach((chapter, index) => assert.equal(chapter.index, index));
});

test('an empty transcript makes no chapters', () => {
  assert.deepEqual(cueChapters('book-1', []), []);
});

test('the clock counts hours when it has to', () => {
  assert.equal(clock(65), '1:05');
  assert.equal(clock(3725), '1:02:05');
  assert.equal(clock(-4), '0:00');
});
