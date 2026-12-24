import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bookSidecarAssetName,
  decodeBookSidecar,
  emptyBookSidecar,
  encodeBookSidecar,
  clearBookTasks,
  mergeBookSidecar,
  mergeBookTasks,
  bookStateToSidecar,
  mergeIntoBookSidecar,
  tasksForBook,
} from './bookSidecarSync.ts';
import { originalFileAssetName, syncOriginalFileShards } from './bookAssetSync.ts';

function meta(id, lastReadAt = 10) {
  return {
    id,
    title: id,
    author: 'Author',
    format: 'epub',
    fileName: `${id}.epub`,
    fileSize: 10,
    coverTheme: 'classic',
    totalChapters: 1,
    totalChars: 4,
    toc: [],
    group: '',
    addedAt: 10,
    lastReadAt,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: lastReadAt },
    readingSeconds: 0,
    finished: false,
  };
}

function chapter(bookId) {
  return {
    id: `${bookId}-0`,
    bookId,
    index: 0,
    title: 'Chapter 1',
    blocks: [{ type: 'paragraph', text: 'text' }],
  };
}

function apply(local, changes) {
  const next = new Map(local);
  for (const [key, value] of changes) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next;
}

async function syncOnce({ bookId, local, baseline, privateBook = false, cloud }) {
  const remote = cloud.get(bookId) ?? emptyBookSidecar(bookId);
  const plan = await mergeBookSidecar({
    bookId,
    localEntries: local,
    localPrivate: privateBook,
    localBaseline: baseline,
    remote,
    now: Date.now(),
  });
  const wire = bookStateToSidecar(plan.mergedState, bookId);
  cloud.set(bookId, decodeBookSidecar(encodeBookSidecar(wire)));
  return {
    local: apply(local, plan.apply),
    baseline: plan.nextBaseline,
  };
}

test('per-book sidecars make an isolated device see a new book in one sync', async () => {
  const bookId = 'sidecar-book';
  const cloud = new Map();
  const firstLocal = new Map([
    [`b:${bookId}`, { kind: 'book', meta: meta(bookId), chapters: [chapter(bookId)] }],
  ]);
  const first = await syncOnce({
    bookId,
    local: firstLocal,
    baseline: { records: {}, privateBooks: [] },
    cloud,
  });
  assert.equal(cloud.size, 1);
  assert.match(await bookSidecarAssetName(bookId), /^plip-book-v2-[a-f0-9]{32}\.json$/);

  const second = await syncOnce({
    bookId,
    local: new Map(),
    baseline: { records: {}, privateBooks: [] },
    cloud,
  });
  assert.equal(second.local.get(`b:${bookId}`)?.kind, 'book');
  assert.equal(second.local.get(`b:${bookId}`).meta.title, bookId);
  assert.ok(first.baseline.records[`b:${bookId}`]);
});

test('progress, notes, bookmarks, and translations travel in the same book sidecar', async () => {
  const bookId = 'sidecar-state';
  const cloud = new Map();
  const key = `b:${bookId}`;
  const annotation = {
    kind: 'annotation',
    value: { id: 'note-1', bookId, chapterIndex: 0, blockIndex: 0, startOffset: 0, endOffset: 4, thoughts: ['note'], createdAt: 10, updatedAt: 10 },
  };
  const bookmark = {
    kind: 'bookmark',
    value: { id: 'mark-1', bookId, chapterIndex: 0, blockIndex: 0, createdAt: 10 },
  };
  const translation = {
    kind: 'translation',
    bookId,
    key: `book_translation_v1:${bookId.length}:${bookId}:zh-CN:0`,
    value: { signature: '1:1', paragraphs: { 0: '译文' } },
  };
  let local = new Map([
    [key, { kind: 'book', meta: meta(bookId), chapters: [chapter(bookId)] }],
    [`a:${annotation.value.id}`, annotation],
    [`m:${bookmark.value.id}`, bookmark],
    [`t:${translation.key}`, translation],
  ]);
  let state = await syncOnce({ bookId, local, baseline: { records: {}, privateBooks: [] }, cloud });
  local = state.local;

  const updated = { ...local.get(key), meta: meta(bookId, 90) };
  local.set(key, updated);
  state = await syncOnce({ bookId, local, baseline: state.baseline, cloud });

  const other = await syncOnce({ bookId, local: new Map(), baseline: { records: {}, privateBooks: [] }, cloud });
  assert.equal(other.local.get(key).meta.lastReadAt, 90);
  assert.equal(other.local.get(`a:${annotation.value.id}`).value.thoughts[0], 'note');
  assert.equal(other.local.get(`m:${bookmark.value.id}`).value.id, bookmark.value.id);
  assert.equal(other.local.get(`t:${translation.key}`).value.paragraphs[0], '译文');
});

test('a deleted book leaves a sidecar tombstone that removes it on the other device', async () => {
  const bookId = 'sidecar-delete';
  const cloud = new Map();
  const local = new Map([[`b:${bookId}`, { kind: 'book', meta: meta(bookId), chapters: [chapter(bookId)] }]]);
  const first = await syncOnce({ bookId, local, baseline: { records: {}, privateBooks: [] }, cloud });
  await syncOnce({ bookId, local: new Map(), baseline: { records: {}, privateBooks: [] }, cloud });
  const deleted = await syncOnce({ bookId, local: new Map(), baseline: first.baseline, cloud });
  assert.equal(cloud.get(bookId).entries[keyFor(bookId)]?.data, null);
  const other = await syncOnce({ bookId, local, baseline: first.baseline, cloud });
  assert.equal(other.local.size, 0);
  assert.equal(deleted.local.size, 0);
});

test('the original source file travels beside its book sidecar', async () => {
  const bookId = 'original-source-book';
  const bytes = new TextEncoder().encode('epub bytes');
  const store = new Map();
  const local = new Map([[`b:${bookId}`, { kind: 'book', meta: meta(bookId), chapters: [chapter(bookId)] }]]);
  const state = await mergeBookSidecar({
    bookId,
    localEntries: local,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: emptyBookSidecar(bookId),
  });
  await syncOriginalFileShards({
    mergedState: state.mergedState,
    shards: {
      async fetchShard(name) { return store.get(name) ?? null; },
      async saveShard(name, data) { store.set(name, data); },
    },
    async listLocalFiles() { return [bookId]; },
    async readLocalFile() { return { ext: 'epub', bytes }; },
    async writeLocalFile() {},
  });
  const asset = await originalFileAssetName(bookId, 'epub');
  assert.deepEqual(store.get(asset), bytes);
  assert.equal(JSON.parse(state.mergedState.entries[`b:${bookId}`].data.meta).originalAsset, asset);

  const downloaded = new Map();
  await syncOriginalFileShards({
    mergedState: state.mergedState,
    shards: {
      async fetchShard(name) { return store.get(name) ?? null; },
      async saveShard() {},
    },
    async listLocalFiles() { return []; },
    async readLocalFile() { return null; },
    async writeLocalFile(id, ext, data) { downloaded.set(id, { ext, data }); },
  });
  assert.deepEqual(downloaded.get(bookId).data, bytes);
  assert.equal(downloaded.get(bookId).ext, 'epub');
});

test('web PDFs use the same original asset pointer as native devices', async () => {
  const bookId = 'pdf-book';
  const bytes = new Uint8Array([1, 2, 3]);
  const local = new Map([[keyFor(bookId), { kind: 'book', meta: { ...meta(bookId), format: 'pdf' }, chapters: [chapter(bookId)] }]]);
  const state = await mergeBookSidecar({
    bookId, localEntries: local, localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] }, remote: emptyBookSidecar(bookId),
  });
  const cloud = new Map();
  await syncOriginalFileShards({
    mergedState: state.mergedState,
    shards: { async fetchShard(name) { return cloud.get(name) ?? null; }, async saveShard(name, data) { cloud.set(name, data); } },
    async listLocalFiles() { return [bookId]; },
    async readLocalFile() { return { ext: 'pdf', bytes }; },
    async writeLocalFile() {},
  });
  const entry = state.mergedState.entries[keyFor(bookId)].data;
  assert.match(entry.pdf_asset, /^plip-pdf-v1-[a-f0-9]{32}\.pdf$/);
  assert.deepEqual(cloud.get(entry.pdf_asset), bytes);
  assert.equal(JSON.parse(entry.meta).originalAsset, undefined);
});

test('book sidecars carry only that book’s tasks and clear them with the book', () => {
  const store = {
    updatedAt: 30,
    jobs: [
      { id: 'book_translation:a', kind: 'book_translation', bookId: 'a', bookTitle: 'A', targetLanguage: 'zh-CN', status: 'pending', createdAt: 10, updatedAt: 30 },
      { id: 'book_translation:b', kind: 'book_translation', bookId: 'b', bookTitle: 'B', targetLanguage: 'zh-CN', status: 'pending', createdAt: 10, updatedAt: 30 },
    ],
  };
  const onlyA = tasksForBook(store, 'a', 40);
  assert.deepEqual(onlyA.jobs.map((job) => job.bookId), ['a']);
  const merged = mergeBookTasks(undefined, onlyA, 40);
  const cleared = clearBookTasks(merged, 50);
  assert.equal(cleared.jobs.length, 0);
  assert.equal(cleared.removedJobs?.['book_translation:a'], 50);
});

test('book sidecars preserve unknown plugin namespaces and future top-level keys, and clear them on deletion', () => {
  const raw = new TextEncoder().encode(JSON.stringify({
    version: 1,
    book_id: 'book_probe',
    entries: {},
    translations: {},
    plugins: { 'plip.vocab': { schemaVersion: 1, updatedAt: 1700000000000, data: { word: 'probe' } } },
    future_field: { enabled: true },
  }));
  const decoded = decodeBookSidecar(raw);
  const kept = mergeIntoBookSidecar(decoded, { version: 1, entries: {}, translations: {}, translation_shards: {} }, 'book_probe');
  const roundtrip = JSON.parse(new TextDecoder().decode(encodeBookSidecar(kept)));
  assert.deepEqual(roundtrip.plugins, { 'plip.vocab': { schemaVersion: 1, updatedAt: 1700000000000, data: { word: 'probe' } } });
  assert.deepEqual(roundtrip.future_field, { enabled: true });

  const cleared = mergeIntoBookSidecar(decoded, { version: 1, entries: {}, translations: {}, translation_shards: {} }, 'book_probe', { clearPlugins: true });
  const clearedWire = JSON.parse(new TextDecoder().decode(encodeBookSidecar(cleared)));
  assert.equal(clearedWire.plugins, undefined);
  assert.equal(clearedWire.future_field, undefined);
});

function keyFor(bookId) {
  return `b:${bookId}`;
}
