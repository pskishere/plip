import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'fflate';
import { sha256Hex } from '../bytes.ts';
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
import {
  deleteUnreferencedBookShards,
  externalizeBookShards,
  hydrateBookShards,
  isAllowedOriginalFileAssetName,
  isReusableBookShardAsset,
  originalFileAssetName,
  referencedBookShardAssets,
  syncOriginalFileShards,
  versionedBookShardAssetName,
  versionedOriginalFileAssetName,
  versionedStudyShardAssetName,
  versionedTranslationShardAssetName,
} from './bookAssetSync.ts';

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
  const hash = await sha256Hex(bytes);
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
  const asset = await versionedOriginalFileAssetName(bookId, 'epub', hash);
  assert.deepEqual(store.get(asset), bytes);
  assert.equal(JSON.parse(state.mergedState.entries[`b:${bookId}`].data.meta).originalAsset, asset);
  assert.equal(JSON.parse(state.mergedState.entries[`b:${bookId}`].data.meta).originalHash, hash);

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

  // Legacy fixed-name original asset remains downloadable and reused when unchanged.
  const legacyAsset = await originalFileAssetName(bookId, 'epub');
  const legacyStore = new Map([[legacyAsset, bytes]]);
  const legacyMeta = { ...meta(bookId), originalAsset: legacyAsset, originalHash: hash };
  const legacyState = {
    version: 1,
    entries: {
      [`b:${bookId}`]: {
        book: bookId,
        revision: 10,
        data: { kind: 'book', updated: 10, meta: JSON.stringify(legacyMeta), chapters: [] },
      },
    },
    translations: {},
  };
  const legacyDownloaded = new Map();
  await syncOriginalFileShards({
    mergedState: legacyState,
    shards: {
      async fetchShard(name) { return legacyStore.get(name) ?? null; },
      async saveShard() { throw new Error('unexpected upload'); },
    },
    async listLocalFiles() { return []; },
    async readLocalFile() { return null; },
    async writeLocalFile(id, ext, data) { legacyDownloaded.set(id, { ext, data }); },
  });
  assert.deepEqual(legacyDownloaded.get(bookId).data, bytes);

  let legacyUploads = 0;
  await syncOriginalFileShards({
    mergedState: legacyState,
    shards: {
      async fetchShard(name) { return legacyStore.get(name) ?? null; },
      async saveShard() { legacyUploads += 1; },
    },
    async listLocalFiles() { return [bookId]; },
    async readLocalFile() { return { ext: 'epub', bytes }; },
    async writeLocalFile() {},
  });
  assert.equal(legacyUploads, 0, 'unchanged legacy original should be reused without re-uploading');
});

test('web PDFs use the same original asset pointer as native devices', async () => {
  const bookId = 'pdf-book';
  const bytes = new Uint8Array([1, 2, 3]);
  const hash = await sha256Hex(bytes);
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
  assert.equal(entry.pdf_asset, await versionedOriginalFileAssetName(bookId, 'pdf', hash));
  assert.match(entry.pdf_asset, /^plip-pdf-v1-[a-f0-9]{32}-[a-f0-9]{16}\.pdf$/);
  assert.deepEqual(cloud.get(entry.pdf_asset), bytes);
  assert.equal(JSON.parse(entry.meta).originalAsset, undefined);

  // Legacy fixed-name PDF asset remains downloadable.
  const legacyPdf = await originalFileAssetName(bookId, 'pdf');
  const legacyCloud = new Map([[legacyPdf, bytes]]);
  const legacyState = {
    version: 1,
    entries: {
      [keyFor(bookId)]: {
        book: bookId,
        revision: 10,
        data: {
          kind: 'book',
          updated: 10,
          meta: JSON.stringify({ ...meta(bookId), format: 'pdf' }),
          chapters: [],
          pdf_asset: legacyPdf,
          pdf_hash: hash,
        },
      },
    },
    translations: {},
  };
  let downloadedPdf = null;
  await syncOriginalFileShards({
    mergedState: legacyState,
    shards: { async fetchShard(name) { return legacyCloud.get(name) ?? null; }, async saveShard() {} },
    async listLocalFiles() { return []; },
    async readLocalFile() { return null; },
    async writeLocalFile(_id, ext, data) { downloadedPdf = { ext, data }; },
  });
  assert.equal(downloadedPdf.ext, 'pdf');
  assert.deepEqual(downloadedPdf.data, bytes);
});

test('P0: versioned original files never overwrite prior versions on update, validate names, and reject tampered bytes', async () => {
  const bookId = 'original-versioning-book';
  const bytesA = new TextEncoder().encode('original-A');
  const bytesB = new TextEncoder().encode('original-B');
  const hashA = await sha256Hex(bytesA);
  const hashB = await sha256Hex(bytesB);

  // Validate allowed original asset name helper for legacy & versioned, pdf & non-pdf.
  for (const ext of ['txt', 'pdf']) {
    const legacy = await originalFileAssetName(bookId, ext);
    const versionedA = await versionedOriginalFileAssetName(bookId, ext, hashA);
    const versionedB = await versionedOriginalFileAssetName(bookId, ext, hashB);
    assert.equal(await isAllowedOriginalFileAssetName(bookId, ext, legacy, hashA), true);
    assert.equal(await isAllowedOriginalFileAssetName(bookId, ext, versionedA, hashA), true);
    assert.equal(await isAllowedOriginalFileAssetName(bookId, ext, versionedB, hashA), false);
    assert.equal(await isAllowedOriginalFileAssetName('other-book', ext, versionedA, hashA), false);
    assert.equal(await isAllowedOriginalFileAssetName(bookId, 'epub', versionedA, hashA), false);
    assert.equal(await isAllowedOriginalFileAssetName(bookId, ext, '../escape.' + ext, hashA), false);

    // Simulate an already-committed original (starting from versioned A), then updating to B.
    const cloud = new Map([[versionedA, bytesA.slice()]]);
    const committedMeta = ext === 'pdf'
      ? { ...meta(bookId), format: 'pdf' }
      : { ...meta(bookId), format: ext, originalAsset: versionedA, originalHash: hashA };
    const committedData = ext === 'pdf'
      ? { kind: 'book', updated: 10, meta: JSON.stringify(committedMeta), chapters: [], pdf_asset: versionedA, pdf_hash: hashA }
      : { kind: 'book', updated: 10, meta: JSON.stringify(committedMeta), chapters: [] };
    const committedState = {
      version: 1,
      entries: { [keyFor(bookId)]: { book: bookId, revision: 10, data: structuredClone(committedData) } },
      translations: {},
    };

    const nextState = structuredClone(committedState);
    await syncOriginalFileShards({
      mergedState: nextState,
      shards: {
        async fetchShard(name) { return cloud.get(name) ?? null; },
        async saveShard(name, data) { cloud.set(name, data.slice()); },
      },
      async listLocalFiles() { return [bookId]; },
      async readLocalFile() { return { ext, bytes: bytesB }; },
      async writeLocalFile() {},
    });

    // Both A and B exist at separate paths; A was NEVER overwritten before metadata commit.
    assert.deepEqual(cloud.get(versionedA), bytesA);
    assert.deepEqual(cloud.get(versionedB), bytesB);
    const updatedData = nextState.entries[keyFor(bookId)].data;
    if (ext === 'pdf') {
      assert.equal(updatedData.pdf_asset, versionedB);
      assert.equal(updatedData.pdf_hash, hashB);
    } else {
      const updatedMeta = JSON.parse(updatedData.meta);
      assert.equal(updatedMeta.originalAsset, versionedB);
      assert.equal(updatedMeta.originalHash, hashB);
    }

    // Empty client reading the still-committed state (e.g. after 412) recovers A cleanly.
    let pulledOld = null;
    await syncOriginalFileShards({
      mergedState: committedState,
      shards: { async fetchShard(name) { return cloud.get(name) ?? null; }, async saveShard() {} },
      async listLocalFiles() { return []; },
      async readLocalFile() { return null; },
      async writeLocalFile(_id, _ext, data) { pulledOld = data; },
    });
    assert.deepEqual(pulledOld, bytesA);

    // Tampered bytes at versionedA must NOT be written locally.
    const tamperedCloud = new Map([[versionedA, bytesB]]);
    let pulledTampered = null;
    await syncOriginalFileShards({
      mergedState: committedState,
      shards: { async fetchShard(name) { return tamperedCloud.get(name) ?? null; }, async saveShard() {} },
      async listLocalFiles() { return []; },
      async readLocalFile() { return null; },
      async writeLocalFile(_id, _ext, data) { pulledTampered = data; },
    });
    assert.equal(pulledTampered, null);
  }
});

test('P0: deleteUnreferencedBookShards preserves reusable shard paths when preserveReusableAssets is true', async () => {
  const reusableAssets = [
    'plip-book-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.json.gz',
    'plip-trans-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.json.gz',
    'plip-study-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.json.gz',
    'plip-pdf-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.pdf',
    'plip-file-v2-0123456789abcdef0123456789abcdef-fedcba9876543210.txt',
    'plip-comic-v1-0123456789abcdef0123456789abcdef.zip',
    'plip-pages-v1-0123456789abcdef0123456789abcdef.zip',
  ];
  for (const asset of reusableAssets) {
    assert.equal(isReusableBookShardAsset(asset), true, `expected reusable: ${asset}`);
  }
  const nonReusable = 'plip-ephemeral-nonce-abc123.bin';
  assert.equal(isReusableBookShardAsset(nonReusable), false);

  let liveFetchCalls = 0;
  const deleted = [];
  const tombstoneState = {
    entries: { 'b:reusable-test': { book: 'reusable-test', revision: 100, data: null } },
    translation_shards: {},
  };

  // All reusable candidates -> returns [] without touching fetchLiveState or deleteShard.
  const skipped = await deleteUnreferencedBookShards({
    shards: {
      async fetchShard() { return null; },
      async saveShard() {},
      async deleteShard(name) { deleted.push(name); },
    },
    pendingDeletes: reusableAssets,
    committedState: tombstoneState,
    committedRevision: '"etag-1"',
    preserveReusableAssets: true,
    fetchLiveState: async () => {
      liveFetchCalls += 1;
      return { state: tombstoneState, revision: '"etag-1"' };
    },
  });
  assert.deepEqual(skipped, []);
  assert.equal(liveFetchCalls, 0);
  assert.deepEqual(deleted, []);

  // Mixed list -> only non-reusable asset is deleted after live check.
  const mixed = await deleteUnreferencedBookShards({
    shards: {
      async fetchShard() { return null; },
      async saveShard() {},
      async deleteShard(name) { deleted.push(name); },
    },
    pendingDeletes: [...reusableAssets, nonReusable],
    committedState: tombstoneState,
    committedRevision: '"etag-1"',
    preserveReusableAssets: true,
    fetchLiveState: async () => {
      liveFetchCalls += 1;
      return { state: tombstoneState, revision: '"etag-1"' };
    },
  });
  assert.deepEqual(mixed, [nonReusable]);
  assert.equal(liveFetchCalls, 1);
  assert.deepEqual(deleted, [nonReusable]);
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

test('P0-1: externalizeBookShards defers shard deletion until committed sidecar no longer references them', async () => {
  const bookId = 'shard-delete-conflict-book';
  const bigChapter = {
    id: `${bookId}-0`,
    bookId,
    index: 0,
    title: 'Long Chapter',
    blocks: [{ type: 'paragraph', text: 'A'.repeat(40_000) }],
  };
  const store = new Map();
  const deletedCalls = [];
  const shards = {
    async fetchShard(name) { return store.get(name) ?? null; },
    async saveShard(name, bytes) { store.set(name, bytes); },
    async deleteShard(name) {
      deletedCalls.push(name);
      store.delete(name);
    },
  };

  // First upload creates a chapter shard.
  const initialLocal = new Map([[keyFor(bookId), { kind: 'book', meta: meta(bookId, 100), chapters: [bigChapter] }]]);
  const initialMerge = await mergeBookSidecar({
    bookId,
    localEntries: initialLocal,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: emptyBookSidecar(bookId),
    now: 100,
  });
  const initialDeletes = [];
  const initialWire = await externalizeBookShards({
    mergedState: initialMerge.mergedState,
    remoteBookHashes: new Map(),
    remoteTransHashes: new Map(),
    shards,
    pendingDeletes: initialDeletes,
  });
  const chapterAsset = initialWire.entries[keyFor(bookId)].data.chapters_asset;
  assert.ok(chapterAsset);
  assert.match(chapterAsset, /^plip-book-v1-[a-f0-9]{32}-[a-f0-9]{16}\.json\.gz$/);
  assert.ok(store.has(chapterAsset));
  assert.equal(initialDeletes.length, 0);
  const remoteSidecar = bookStateToSidecar(initialWire, bookId);

  // Now delete the book locally and prepare the tombstone wire state.
  const hydrated = await hydrateBookShards({
    remoteState: { version: 1, entries: remoteSidecar.entries, translations: remoteSidecar.translations, translation_shards: remoteSidecar.translation_shards },
    localEntries: new Map(),
    shards,
  });
  assert.equal(hydrated.remoteBookAssets.get(bookId), chapterAsset);
  const deleteMerge = await mergeBookSidecar({
    bookId,
    localEntries: new Map(),
    localPrivate: false,
    localBaseline: initialMerge.nextBaseline,
    remote: bookStateToSidecar(hydrated.hydrated, bookId),
    now: 200,
  });
  const pendingDeletes = [];
  const deleteWire = await externalizeBookShards({
    mergedState: deleteMerge.mergedState,
    remoteBookHashes: hydrated.remoteBookHashes,
    remoteBookAssets: hydrated.remoteBookAssets,
    remoteTransHashes: hydrated.remoteTransHashes,
    remoteTransAssets: hydrated.remoteTransAssets,
    remotePdfHashes: hydrated.remotePdfHashes,
    remotePdfAssets: hydrated.remotePdfAssets,
    remotePagesAssets: hydrated.remotePagesAssets,
    remoteComicBooks: hydrated.remoteComicBooks,
    shards,
    pendingDeletes,
  });

  // Shards MUST NOT be deleted inline before sidecar upload commits.
  assert.equal(deletedCalls.length, 0);
  assert.ok(store.has(chapterAsset));
  assert.ok(pendingDeletes.includes(chapterAsset));

  // If the committed sidecar still references the shard (e.g. concurrent edit won), deleteUnreferencedBookShards must keep it.
  assert.ok(referencedBookShardAssets(remoteSidecar).has(chapterAsset));
  const kept = await deleteUnreferencedBookShards({
    shards,
    pendingDeletes,
    committedState: remoteSidecar,
  });
  assert.ok(!kept.includes(chapterAsset));
  assert.ok(store.has(chapterAsset));

  // Once the tombstone sidecar actually commits, unreferenced shards are cleaned up.
  const committedTombstone = bookStateToSidecar(deleteWire, bookId);
  const removed = await deleteUnreferencedBookShards({
    shards,
    pendingDeletes,
    committedState: committedTombstone,
  });
  assert.ok(removed.includes(chapterAsset));
  assert.equal(store.has(chapterAsset), false);
});

test('P0-2: two consecutive web syncs do not tombstone bookmarks, annotations, or translations of unstored cloud comics', async () => {
  const bookId = 'legacy-cloud-comic';
  const comicMeta = {
    ...meta(bookId, 100),
    format: 'cbz',
    fileName: `${bookId}.cbz`,
    totalChapters: 0,
    localComicArchive: true,
  };
  const bookmarkKey = 'm:bm-comic-1';
  const annotationKey = 'a:ann-comic-1';
  const transKey = `book_translation_v1:${bookId.length}:${bookId}:zh-CN:0`;
  const remoteSidecar = {
    version: 1,
    book_id: bookId,
    entries: {
      [keyFor(bookId)]: {
        book: bookId,
        revision: 100,
        data: {
          kind: 'book',
          updated: 100,
          meta: JSON.stringify(comicMeta),
          chapters: [],
        },
      },
      [bookmarkKey]: {
        book: bookId,
        revision: 100,
        data: {
          kind: 'bookmark',
          json: JSON.stringify({ id: 'bm-comic-1', bookId, chapterIndex: 0, blockIndex: 0, createdAt: 100 }),
        },
      },
      [annotationKey]: {
        book: bookId,
        revision: 100,
        data: {
          kind: 'annotation',
          json: JSON.stringify({
            id: 'ann-comic-1',
            bookId,
            chapterIndex: 0,
            blockIndex: 0,
            startOffset: 0,
            endOffset: 4,
            thoughts: ['comic note'],
            createdAt: 100,
            updatedAt: 100,
          }),
        },
      },
    },
    translations: {
      [transKey]: {
        book: bookId,
        revision: 100,
        value: JSON.stringify({ signature: '1:1', paragraphs: { 0: '翻译' } }),
      },
    },
    translation_shards: {},
  };

  // Sync 1 from an empty web library
  const cloud = new Map([[bookId, remoteSidecar]]);
  const first = await syncOnce({
    bookId,
    local: new Map(),
    baseline: { records: {}, privateBooks: [] },
    cloud,
  });
  assert.equal(first.local.size, 0);
  assert.equal(Object.keys(first.baseline.records).length, 0);
  assert.notEqual(cloud.get(bookId).entries[bookmarkKey]?.data, null);
  assert.notEqual(cloud.get(bookId).entries[annotationKey]?.data, null);
  assert.notEqual(cloud.get(bookId).translations[transKey]?.value, null);

  // Sync 2 from the same empty web library with baseline from Sync 1
  const second = await syncOnce({
    bookId,
    local: first.local,
    baseline: first.baseline,
    cloud,
  });
  assert.equal(second.local.size, 0);
  assert.equal(Object.keys(second.baseline.records).length, 0);
  assert.notEqual(cloud.get(bookId).entries[bookmarkKey]?.data, null);
  assert.notEqual(cloud.get(bookId).entries[annotationKey]?.data, null);
  assert.notEqual(cloud.get(bookId).translations[transKey]?.value, null);

  // Even when upgrading from a stale baseline recorded by an older buggy build,
  // child records of the unstored comic must NOT be tombstoned.
  const upgraded = await syncOnce({
    bookId,
    local: new Map(),
    baseline: {
      records: {
        [bookmarkKey]: 'stale-fp',
        [annotationKey]: 'stale-fp',
        [`t:${transKey}`]: 'stale-fp',
      },
      privateBooks: [],
    },
    cloud,
  });
  assert.notEqual(cloud.get(bookId).entries[bookmarkKey]?.data, null);
  assert.notEqual(cloud.get(bookId).entries[annotationKey]?.data, null);
  assert.notEqual(cloud.get(bookId).translations[transKey]?.value, null);
  assert.equal(Object.keys(upgraded.baseline.records).length, 0);

  // Sanity check: explicit deletion of a bookmark on a normal stored book still propagates.
  const normalBookId = 'normal-book-bookmark-delete';
  const normalCloud = new Map();
  const bmRecord = {
    kind: 'bookmark',
    value: { id: 'bm-normal-1', bookId: normalBookId, chapterIndex: 0, blockIndex: 0, createdAt: 10 },
  };
  const normalLocal = new Map([
    [keyFor(normalBookId), { kind: 'book', meta: meta(normalBookId, 10), chapters: [chapter(normalBookId)] }],
    ['m:bm-normal-1', bmRecord],
  ]);
  const s1 = await syncOnce({
    bookId: normalBookId,
    local: normalLocal,
    baseline: { records: {}, privateBooks: [] },
    cloud: normalCloud,
  });
  assert.notEqual(normalCloud.get(normalBookId).entries['m:bm-normal-1']?.data, null);
  const withoutBm = new Map(s1.local);
  withoutBm.delete('m:bm-normal-1');
  await syncOnce({
    bookId: normalBookId,
    local: withoutBm,
    baseline: s1.baseline,
    cloud: normalCloud,
  });
  assert.equal(normalCloud.get(normalBookId).entries['m:bm-normal-1']?.data, null);
});

test('P0-2: chapter and translation shards use immutable content-addressed names, migrate legacy names, and verify digests', async () => {
  const bookId = 'versioned-shard-book';
  const store = new Map();
  const savedAssets = [];
  const shards = {
    async fetchShard(name) { return store.get(name) ?? null; },
    async saveShard(name, bytes) {
      savedAssets.push(name);
      store.set(name, bytes);
    },
    async deleteShard(name) { store.delete(name); },
  };

  const chapterA = {
    id: `${bookId}-0`,
    bookId,
    index: 0,
    title: 'Chapter 1',
    blocks: [{ type: 'paragraph', text: 'a'.repeat(41_000) }],
  };
  const chapterB = {
    id: `${bookId}-0`,
    bookId,
    index: 0,
    title: 'Chapter 1',
    blocks: [{ type: 'paragraph', text: 'b'.repeat(41_000) }],
  };
  const transKey = `book_translation_v1:${bookId.length}:${bookId}:zh-CN:0`;
  const transA = {
    kind: 'translation',
    bookId,
    key: transKey,
    value: { signature: '1:1', paragraphs: { 0: '甲'.repeat(18_000) } },
  };
  const transB = {
    kind: 'translation',
    bookId,
    key: transKey,
    value: { signature: '1:2', paragraphs: { 0: '乙'.repeat(18_000) } },
  };

  // 1. Initial externalization writes versioned chapter & translation shards.
  const localA = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 100), chapters: [chapterA] }],
    [`t:${transKey}`, transA],
  ]);
  const mergeA = await mergeBookSidecar({
    bookId,
    localEntries: localA,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: emptyBookSidecar(bookId),
    now: 100,
  });
  const deletesA = [];
  const wireA = await externalizeBookShards({
    mergedState: mergeA.mergedState,
    remoteBookHashes: new Map(),
    remoteTransHashes: new Map(),
    shards,
    pendingDeletes: deletesA,
  });
  const bookAssetA = wireA.entries[keyFor(bookId)].data.chapters_asset;
  const bookHashA = wireA.entries[keyFor(bookId)].data.chapters_hash;
  const transAssetA = wireA.translation_shards[bookId].asset;
  const transHashA = wireA.translation_shards[bookId].hash;
  assert.equal(bookAssetA, await versionedBookShardAssetName(bookId, bookHashA));
  assert.equal(transAssetA, await versionedTranslationShardAssetName(bookId, transHashA));
  assert.match(bookAssetA, /^plip-book-v1-[a-f0-9]{32}-[a-f0-9]{16}\.json\.gz$/);
  assert.match(transAssetA, /^plip-trans-v1-[a-f0-9]{32}-[a-f0-9]{16}\.json\.gz$/);
  assert.equal(deletesA.length, 0);

  // 2. Unchanged re-sync reuses existing versioned assets without re-uploading.
  const savedCountBeforeIdle = savedAssets.length;
  const hydratedIdle = await hydrateBookShards({
    remoteState: wireA,
    localEntries: new Map(),
    shards,
  });
  assert.equal(hydratedIdle.remoteBookAssets.get(bookId), bookAssetA);
  assert.equal(hydratedIdle.remoteTransAssets.get(bookId), transAssetA);
  const idleDeletes = [];
  const wireIdle = await externalizeBookShards({
    mergedState: hydratedIdle.hydrated,
    remoteBookHashes: hydratedIdle.remoteBookHashes,
    remoteBookAssets: hydratedIdle.remoteBookAssets,
    remoteTransHashes: hydratedIdle.remoteTransHashes,
    remoteTransAssets: hydratedIdle.remoteTransAssets,
    shards,
    pendingDeletes: idleDeletes,
  });
  assert.equal(savedAssets.length, savedCountBeforeIdle, 'unchanged shards must not be re-uploaded');
  assert.equal(wireIdle.entries[keyFor(bookId)].data.chapters_asset, bookAssetA);
  assert.equal(wireIdle.translation_shards[bookId].asset, transAssetA);
  assert.equal(idleDeletes.length, 0);

  // 3. Editing chapter & translation writes NEW immutable filenames and leaves old shards intact.
  const localB = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 200), chapters: [chapterB] }],
    [`t:${transKey}`, transB],
  ]);
  const mergeB = await mergeBookSidecar({
    bookId,
    localEntries: localB,
    localPrivate: false,
    localBaseline: mergeA.nextBaseline,
    remote: bookStateToSidecar(hydratedIdle.hydrated, bookId),
    now: 200,
  });
  const deletesB = [];
  const wireB = await externalizeBookShards({
    mergedState: mergeB.mergedState,
    remoteBookHashes: hydratedIdle.remoteBookHashes,
    remoteBookAssets: hydratedIdle.remoteBookAssets,
    remoteTransHashes: hydratedIdle.remoteTransHashes,
    remoteTransAssets: hydratedIdle.remoteTransAssets,
    shards,
    pendingDeletes: deletesB,
  });
  const bookAssetB = wireB.entries[keyFor(bookId)].data.chapters_asset;
  const transAssetB = wireB.translation_shards[bookId].asset;
  assert.notEqual(bookAssetB, bookAssetA);
  assert.notEqual(transAssetB, transAssetA);
  assert.ok(store.has(bookAssetA), 'old chapter shard must remain untouched before sidecar commits');
  assert.ok(store.has(transAssetA), 'old translation shard must remain untouched before sidecar commits');
  assert.ok(deletesB.includes(bookAssetA));
  assert.ok(deletesB.includes(transAssetA));

  // 4. Digest verification in hydrateBookShards rejects tampered chapter shards (both hash-mismatch and forged contentHash).
  const forgedChapterBytes = gzipSync(
    new TextEncoder().encode(JSON.stringify({
      version: 1,
      bookId,
      contentHash: bookHashA,
      chapters: [{ id: chapterB.id, index: 0, json: JSON.stringify(chapterB) }],
    })),
  );
  const tamperedChapterStore = new Map(store);
  tamperedChapterStore.set(bookAssetA, forgedChapterBytes);
  await assert.rejects(
    () => hydrateBookShards({
      remoteState: wireA,
      localEntries: new Map(),
      shards: {
        async fetchShard(name) { return tamperedChapterStore.get(name) ?? null; },
        async saveShard() {},
      },
    }),
    /invalid_cloud_library/,
  );

  // 5. Digest verification in hydrateBookShards rejects tampered translation shards.
  const forgedTransBytes = gzipSync(
    new TextEncoder().encode(JSON.stringify({
      version: 1,
      bookId,
      translationsHash: transHashA,
      translations: {
        [transKey]: { book: bookId, revision: 200, value: JSON.stringify(transB.value) },
      },
    })),
  );
  const tamperedTransStore = new Map(store);
  tamperedTransStore.set(transAssetA, forgedTransBytes);
  await assert.rejects(
    () => hydrateBookShards({
      remoteState: wireA,
      localEntries: new Map(),
      shards: {
        async fetchShard(name) { return tamperedTransStore.get(name) ?? null; },
        async saveShard() {},
      },
    }),
    /invalid_cloud_library/,
  );

  // 6. Legacy fixed-name shards remain readable and migrate cleanly on edit.
  const bookHash32 = (await sha256Hex(bookId)).slice(0, 32);
  const legacyBookAsset = `plip-book-v1-${bookHash32}.json.gz`;
  const legacyTransAsset = `plip-trans-v1-${bookHash32}.json.gz`;
  const legacyStore = new Map([
    [legacyBookAsset, store.get(bookAssetA)],
    [legacyTransAsset, store.get(transAssetA)],
  ]);
  const legacyWire = {
    version: 1,
    entries: {
      [keyFor(bookId)]: {
        ...wireA.entries[keyFor(bookId)],
        data: { ...wireA.entries[keyFor(bookId)].data, chapters_asset: legacyBookAsset },
      },
    },
    translations: {},
    translation_shards: {
      [bookId]: { ...wireA.translation_shards[bookId], asset: legacyTransAsset },
    },
  };
  const legacyHydrated = await hydrateBookShards({
    remoteState: legacyWire,
    localEntries: new Map(),
    shards: {
      async fetchShard(name) { return legacyStore.get(name) ?? null; },
      async saveShard(name, bytes) { legacyStore.set(name, bytes); },
    },
  });
  assert.equal(legacyHydrated.remoteBookAssets.get(bookId), legacyBookAsset);
  assert.equal(legacyHydrated.remoteTransAssets.get(bookId), legacyTransAsset);

  const legacyDeletes = [];
  await externalizeBookShards({
    mergedState: mergeB.mergedState,
    remoteBookHashes: legacyHydrated.remoteBookHashes,
    remoteBookAssets: legacyHydrated.remoteBookAssets,
    remoteTransHashes: legacyHydrated.remoteTransHashes,
    remoteTransAssets: legacyHydrated.remoteTransAssets,
    shards: {
      async fetchShard(name) { return legacyStore.get(name) ?? null; },
      async saveShard(name, bytes) { legacyStore.set(name, bytes); },
    },
    pendingDeletes: legacyDeletes,
  });
  assert.ok(legacyDeletes.includes(legacyBookAsset));
  assert.ok(legacyDeletes.includes(legacyTransAsset));
});

test('P0-1: deleteUnreferencedBookShards skips cleanup on live fetch failure, ETag mismatch, or live state divergence', async () => {
  const bookId = 'live-check-book';
  const shardAsset = 'plip-book-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.json.gz';
  const deleted = [];
  const shards = {
    async fetchShard() { return null; },
    async saveShard() {},
    async deleteShard(name) { deleted.push(name); },
  };
  const tombstoneState = {
    entries: { [keyFor(bookId)]: { book: bookId, revision: 200, data: null } },
    translation_shards: {},
  };
  const liveRepublishedState = {
    entries: {
      [keyFor(bookId)]: {
        book: bookId,
        revision: 300,
        data: {
          kind: 'book',
          updated: 300,
          meta: JSON.stringify(meta(bookId, 300)),
          chapters: [],
          chapters_asset: shardAsset,
          chapters_hash: 'fedcba9876543210'.repeat(4),
        },
      },
    },
    translation_shards: {},
  };

  // Fetch error -> fail safe, delete nothing.
  assert.deepEqual(
    await deleteUnreferencedBookShards({
      shards,
      pendingDeletes: [shardAsset],
      committedState: tombstoneState,
      committedRevision: '"etag-2"',
      fetchLiveState: async () => { throw new Error('cloud_unavailable'); },
    }),
    [],
  );

  // Missing sidecar (null) -> fail safe, delete nothing.
  assert.deepEqual(
    await deleteUnreferencedBookShards({
      shards,
      pendingDeletes: [shardAsset],
      committedState: tombstoneState,
      committedRevision: '"etag-2"',
      fetchLiveState: async () => null,
    }),
    [],
  );

  // ETag changed -> another device updated sidecar, delete nothing.
  assert.deepEqual(
    await deleteUnreferencedBookShards({
      shards,
      pendingDeletes: [shardAsset],
      committedState: tombstoneState,
      committedRevision: '"etag-2"',
      fetchLiveState: async () => ({ state: tombstoneState, revision: '"etag-3"' }),
    }),
    [],
  );

  // Same ETag (e.g. coarse timestamp collision) but live sidecar republished -> delete nothing.
  assert.deepEqual(
    await deleteUnreferencedBookShards({
      shards,
      pendingDeletes: [shardAsset],
      committedState: tombstoneState,
      committedRevision: '"etag-2"',
      fetchLiveState: async () => ({ state: liveRepublishedState, revision: '"etag-2"' }),
    }),
    [],
  );
  assert.equal(deleted.length, 0);

  // Matching ETag and unchanged tombstone sidecar -> safe to delete.
  assert.deepEqual(
    await deleteUnreferencedBookShards({
      shards,
      pendingDeletes: [shardAsset],
      committedState: tombstoneState,
      committedRevision: '"etag-2"',
      fetchLiveState: async () => ({ state: tombstoneState, revision: '"etag-2"' }),
    }),
    [shardAsset],
  );
  assert.deepEqual(deleted, [shardAsset]);
});

function keyFor(bookId) {
  return `b:${bookId}`;
}

test('mergeBookSidecar merges chapter translation paragraphs non-destructively instead of overwriting local cache', async () => {
  const bookId = 'book-merge-trans';
  const transKey = `book_translation_v1:${bookId.length}:${bookId}:en:1`;
  const sig = '42:999';
  const remoteSidecar = emptyBookSidecar(bookId);
  remoteSidecar.entries[keyFor(bookId)] = {
    book: bookId,
    revision: 1000,
    data: {
      kind: 'book',
      updated: 1000,
      meta: JSON.stringify(meta(bookId, 1000)),
      chapters: [{ id: `${bookId}:0`, index: 0, json: JSON.stringify(chapter(bookId, 0, 'body')) }],
    },
  };
  remoteSidecar.translations[transKey] = {
    book: bookId,
    revision: 5000,
    value: JSON.stringify({
      signature: sig,
      engine: 'llm',
      promptVersion: 2,
      updatedAt: 5000,
      paragraphs: { 0: 'Remote P0', 1: 'Remote P1' },
    }),
  };

  // Local device translated paragraphs 2 and 3 (not yet in baseline, lower revision than remote).
  const localEntries = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 1000), chapters: [chapter(bookId, 0, 'body')] }],
    [
      `t:${transKey}`,
      {
        kind: 'translation',
        bookId,
        key: transKey,
        value: {
          signature: sig,
          engine: 'llm',
          promptVersion: 2,
          paragraphs: { 2: 'Local P2', 3: 'Local P3' },
        },
      },
    ],
  ]);

  const result = await mergeBookSidecar({
    bookId,
    localEntries,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: remoteSidecar,
    now: 6000,
  });

  const mergedVal = JSON.parse(result.mergedState.translations[transKey].value);
  assert.deepEqual(mergedVal.paragraphs, {
    0: 'Remote P0',
    1: 'Remote P1',
    2: 'Local P2',
    3: 'Local P3',
  });
});

test('study annotations externalize to study_shards > 16 KiB, verify digests, and merge paragraphs non-destructively', async () => {
  const bookId = 'study-shard-book';
  const studyKey = `book_study_v1:${bookId.length}:${bookId}:source:zh-CN:0`;
  const prefsKey = `book_study_v1:${bookId.length}:${bookId}:preferences`;
  const store = new Map();
  const shards = {
    async fetchShard(name) { return store.get(name) ?? null; },
    async saveShard(name, bytes) { store.set(name, bytes); },
    async deleteShard(name) { store.delete(name); },
  };

  // Large study entry (> 16 KiB) externalizes into plip-study-v1-<bookHash32>-<hash16>.json.gz
  const bigStudyValue = {
    signature: 'sig-study-1',
    version: 2,
    explanationLanguage: '简体中文',
    updatedAt: 1000,
    paragraphs: {
      0: {
        textHash: 'h0',
        difficultWords: [{ term: 'alpha', meaning: 'A'.repeat(18_000) }],
        keywords: [],
        grammar: [],
      },
    },
  };
  const prefsValue = {
    displayMode: 'inline',
    source: { enabled: true },
    translation: { enabled: false },
  };
  const localA = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 1000), chapters: [chapter(bookId)] }],
    [`s:${studyKey}`, { kind: 'study', bookId, key: studyKey, value: bigStudyValue }],
    [`s:${prefsKey}`, { kind: 'study', bookId, key: prefsKey, value: prefsValue }],
  ]);

  const mergeA = await mergeBookSidecar({
    bookId,
    localEntries: localA,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: emptyBookSidecar(bookId),
    now: 1000,
  });
  const wireA = await externalizeBookShards({
    mergedState: mergeA.mergedState,
    remoteBookHashes: new Map(),
    remoteTransHashes: new Map(),
    shards,
  });
  const studyRef = wireA.study_shards?.[bookId];
  assert.ok(studyRef, 'expected study > 16 KiB to externalize into study_shards');
  assert.equal(studyRef.asset, await versionedStudyShardAssetName(bookId, studyRef.hash));
  assert.match(studyRef.asset, /^plip-study-v1-[a-f0-9]{32}-[a-f0-9]{16}\.json\.gz$/);
  assert.equal(wireA.study, undefined, 'externalized study must be omitted from inline sidecar');
  assert.ok(referencedBookShardAssets(wireA).has(studyRef.asset));

  // Round-trip through encodeBookSidecar / decodeBookSidecar
  const encodedSidecar = encodeBookSidecar(bookStateToSidecar(wireA, bookId));
  const decodedSidecar = decodeBookSidecar(encodedSidecar);
  assert.deepEqual(decodedSidecar.study_shards, wireA.study_shards);
  assert.equal(decodedSidecar.extra, undefined, 'study_shards must be a known sidecar key');

  // Device B hydrates study shard and merges its own paragraph 1 non-destructively with Device A's paragraph 0
  const hydratedB = await hydrateBookShards({
    remoteState: decodedSidecar,
    localEntries: new Map(),
    shards,
  });
  assert.ok(hydratedB.hydrated.study?.[studyKey]);
  const localB = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 1000), chapters: [chapter(bookId)] }],
    [
      `s:${studyKey}`,
      {
        kind: 'study',
        bookId,
        key: studyKey,
        value: {
          signature: 'sig-study-1',
          version: 2,
          explanationLanguage: '简体中文',
          updatedAt: 2000,
          paragraphs: {
            1: {
              textHash: 'h1',
              difficultWords: [{ term: 'beta', meaning: 'B' }],
              keywords: [],
              grammar: [],
            },
          },
        },
      },
    ],
  ]);
  const mergeB = await mergeBookSidecar({
    bookId,
    localEntries: localB,
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [] },
    remote: bookStateToSidecar(hydratedB.hydrated, bookId),
    now: 2000,
  });
  const mergedStudy = JSON.parse(mergeB.mergedState.study[studyKey].value);
  assert.deepEqual(Object.keys(mergedStudy.paragraphs).sort(), ['0', '1']);
  assert.equal(mergedStudy.paragraphs['0'].textHash, 'h0');
  assert.equal(mergedStudy.paragraphs['1'].textHash, 'h1');
  assert.equal(mergedStudy.updatedAt, 2000);
  assert.deepEqual(mergeB.apply.get(`s:${prefsKey}`)?.value, prefsValue);

  // Tampered study shard must be rejected on hydrate
  const tamperedBytes = gzipSync(
    new TextEncoder().encode(JSON.stringify({
      version: 1,
      bookId,
      studyHash: studyRef.hash,
      study: {
        [studyKey]: { book: bookId, revision: 9999, value: '{"tampered":true}' },
      },
    })),
  );
  await assert.rejects(
    () => hydrateBookShards({
      remoteState: decodedSidecar,
      localEntries: new Map(),
      shards: {
        async fetchShard() { return tamperedBytes; },
        async saveShard() {},
      },
    }),
    /invalid_cloud_library/,
  );
});

test('glossary unions terms non-destructively across devices and preserves round-trip on BookSidecar', async () => {
  const bookId = 'glossary-merge-book';
  const glossaryKey = `book_glossary_v1:${bookId.length}:${bookId}`;
  const cloud = new Map();
  const baseTs = Date.now();

  const localA = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 1000), chapters: [chapter(bookId)] }],
    [
      `g:${glossaryKey}`,
      {
        kind: 'glossary',
        bookId,
        key: glossaryKey,
        value: {
          updatedAt: baseTs,
          entries: [
            { source: 'Dharma', target: '佛法' },
            { source: 'Sangha', target: '僧伽' },
          ],
        },
      },
    ],
  ]);
  const afterA = await syncOnce({
    bookId,
    local: localA,
    baseline: { records: {}, privateBooks: [] },
    cloud,
  });
  assert.ok(cloud.get(bookId).glossary, 'glossary must be encoded as known top-level sidecar field');
  assert.equal(cloud.get(bookId).extra, undefined);

  // Device B concurrently adds Bodhi and edits Dharma with a newer updatedAt -> union keeps Sangha too!
  const localB = new Map([
    [keyFor(bookId), { kind: 'book', meta: meta(bookId, 1000), chapters: [chapter(bookId)] }],
    [
      `g:${glossaryKey}`,
      {
        kind: 'glossary',
        bookId,
        key: glossaryKey,
        value: {
          updatedAt: baseTs + 10_000,
          entries: [
            { source: 'dharma', target: '正法' },
            { source: 'Bodhi', target: '菩提' },
          ],
        },
      },
    ],
  ]);
  const afterB = await syncOnce({
    bookId,
    local: localB,
    baseline: { records: {}, privateBooks: [] },
    cloud,
  });
  assert.deepEqual(afterB.local.get(`g:${glossaryKey}`).value.entries, [
    { source: 'dharma', target: '正法' },
    { source: 'Bodhi', target: '菩提' },
    { source: 'Sangha', target: '僧伽' },
  ]);

  // Device A pulls merged union cleanly
  const afterA2 = await syncOnce({
    bookId,
    local: afterA.local,
    baseline: afterA.baseline,
    cloud,
  });
  assert.deepEqual(afterA2.local.get(`g:${glossaryKey}`).value.entries, [
    { source: 'dharma', target: '正法' },
    { source: 'Bodhi', target: '菩提' },
    { source: 'Sangha', target: '僧伽' },
  ]);

  // Explicit clear on Device B wins via LWW (does not union back cleared terms)
  const clearedB = new Map(afterB.local);
  clearedB.set(`g:${glossaryKey}`, {
    kind: 'glossary',
    bookId,
    key: glossaryKey,
    value: { updatedAt: baseTs + 20_000, entries: [] },
  });
  await syncOnce({
    bookId,
    local: clearedB,
    baseline: afterB.baseline,
    cloud,
  });
  const afterA3 = await syncOnce({
    bookId,
    local: afterA2.local,
    baseline: afterA2.baseline,
    cloud,
  });
  assert.deepEqual(afterA3.local.get(`g:${glossaryKey}`).value.entries, []);
});
