import test from 'node:test';
import assert from 'node:assert/strict';
import { composeAgentTools } from '../../core/plugins/agentTools.ts';
import { createNotesAgentToolContributions } from './agentTools.ts';

test('Notes plugin contributes search_my_notes and create_reading_note via composeAgentTools and respects privacy', async () => {
  const saved = [];
  const actions = [];
  let mutated = 0;
  const visibleBooks = [{ id: 'book_1', title: 'Test Book' }];
  const visibleNotes = [{
    id: 'anno_1',
    bookId: 'book_1',
    chapterIndex: 0,
    chapterTitle: 'Chapter 1',
    blockIndex: 0,
    startOffset: 0,
    endOffset: 11,
    quote: 'Hello world',
    style: 'wavy',
    color: 'blue',
    thoughts: [{ id: 'th_1', content: 'First thought', createdAt: 10, updatedAt: 10 }],
    createdAt: 10,
    updatedAt: 10,
  }];

  const host = {
    visibleBooks,
    visibleNotes,
    resolveBook: (q) => visibleBooks.find((b) => !q || b.id === q || b.title === q),
    getBookChapter: async () => ({
      id: 'book_1-0',
      bookId: 'book_1',
      index: 0,
      title: 'Chapter 1',
      level: 1,
      charCount: 40,
      blocks: [{ type: 'paragraph', text: 'Prefix Hello world suffix' }],
    }),
    saveAnnotation: async (anno) => { saved.push(anno); },
    onAnnotationsMutated: async () => { mutated += 1; },
    recordAction: (msg) => { actions.push(msg); },
    createTool: (fn, spec) => ({ ...spec, run: fn }),
  };

  const contribs = createNotesAgentToolContributions();

  // Private context drops both public-only Notes tools automatically.
  const priv = composeAgentTools({}, contribs, host, { isPrivateContext: true });
  assert.deepEqual(Object.keys(priv.tools), []);

  // Public context registers both tools and labels.
  const pub = composeAgentTools({}, contribs, host, { isPrivateContext: false });
  assert.deepEqual(Object.keys(pub.tools), ['search_my_notes', 'create_reading_note']);
  assert.equal(pub.labels.search_my_notes, '检索我的划线与想法');
  assert.equal(pub.labels.create_reading_note, '写入本地读书笔记');

  const searchRes = JSON.parse(await pub.tools.search_my_notes.run({ query: 'first' }));
  assert.equal(searchRes.total, 1);
  assert.equal(searchRes.notes[0].quote, 'Hello world');

  const createRes = JSON.parse(await pub.tools.create_reading_note.run({
    book_id: 'book_1',
    chapter_index: 0,
    quote: 'Hello world',
    note: 'AI summary note',
  }));
  assert.equal(createRes.saved, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].startOffset, 7);
  assert.equal(saved[0].endOffset, 18);
  assert.equal(mutated, 1);
  assert.equal(actions.length, 1);
});
