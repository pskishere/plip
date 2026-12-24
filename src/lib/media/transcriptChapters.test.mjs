import test from 'node:test';
import assert from 'node:assert/strict';
import { cueChapters, isPlaceholderSubtitleChapters } from './transcriptChapters.ts';

const cue = (start, end, text) => ({ start, end, text });

test('builds a single chapter with clock range and handles empty transcripts', () => {
  assert.deepEqual(cueChapters('book-1', []), []);

  const chapters = cueChapters('book-1', [cue(65, 75, 'hello'), cue(75, 80, 'world')]);
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].id, 'book-1:0');
  assert.equal(chapters[0].bookId, 'book-1');
  assert.equal(chapters[0].index, 0);
  assert.match(chapters[0].title, /^1 · 1:05 – 1:20$/);
  assert.deepEqual(chapters[0].blocks.map((b) => b.text), ['hello', 'world']);
});

test('splits long transcripts into sequentially indexed sections preserving every cue', () => {
  const cues = Array.from({ length: 40 }, (_, index) => cue(index * 60, index * 60 + 30, `line ${index}`));
  const chapters = cueChapters('book-1', cues);
  assert.ok(chapters.length > 1, 'the transcript should be split');
  chapters.forEach((chapter, index) => assert.equal(chapter.index, index));
  const blocks = chapters.flatMap((chapter) => chapter.blocks);
  assert.equal(blocks.length, 40);
  assert.equal(blocks[0].text, 'line 0');
  assert.equal(blocks[39].text, 'line 39');
});

test('isPlaceholderSubtitleChapters detects placeholder vs real subtitle chapters', () => {
  const makeChapter = (blocks) => ({
    id: 'vid:0',
    bookId: 'vid',
    index: 0,
    title: '视频',
    level: 0,
    charCount: 10,
    blocks,
  });
  assert.equal(isPlaceholderSubtitleChapters([]), true);
  assert.equal(
    isPlaceholderSubtitleChapters([
      makeChapter([{ type: 'paragraph', text: 'anything', cueStart: 0, cueEnd: 10, isPlaceholder: true }]),
    ]),
    true,
  );
  assert.equal(
    isPlaceholderSubtitleChapters([
      makeChapter([{ type: 'paragraph', text: '该视频暂无字幕文本，可直接播放。', cueStart: 0, cueEnd: 10 }]),
    ]),
    true,
  );
  assert.equal(
    isPlaceholderSubtitleChapters([
      makeChapter([{ type: 'paragraph', text: '该媒体暂无字幕文本，可直接播放。', cueStart: 0, cueEnd: 10 }]),
    ]),
    true,
  );
  assert.equal(
    isPlaceholderSubtitleChapters([
      makeChapter([{ type: 'paragraph', text: '大家好，欢迎来到今天的节目。', cueStart: 0, cueEnd: 3.5 }]),
    ]),
    false,
  );
});
