import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'fflate';
import {
  canonicalizeWebdavEtag,
  connectWebDav,
  etagsMatch,
  formatIfMatchEtag,
  normalizeWebDavBaseUrl,
  parseMultistatusXml,
  resetWebDavTransportCache,
  syncCloudLibrary,
} from './cloudSync.ts';
import {
  CONVERSATIONS_DELETED_KEY,
  CONVERSATIONS_KEY,
  saveAgentConversations,
} from './ai/agentConversations.ts';
import {
  bookSidecarAssetName,
  decodeBookSidecar,
  encodeBookSidecar,
} from './storage/bookSidecarSync.ts';
import {
  versionedBookShardAssetName,
  versionedOriginalFileAssetName,
} from './storage/bookAssetSync.ts';
import { sha256Hex } from './bytes.ts';
import { assetPath, AGENT_CONVERSATIONS_ASSET, bookHash, JOBS_ASSET } from './storage/cloudPaths.ts';
import { hydrateBookGlossary, loadBookGlossary, saveBookGlossary } from './ai/bookTranslation.ts';
import {
  deleteBook,
  getAllBooks,
  getAllChaptersForBook,
  getAnnotationsForBook,
  getBookGlossaryKv,
  getBookStudyPreferences,
  getBookmarksForBook,
  getChapterStudyAnnotations,
  getDesktopComputeJobsStore,
  getOriginalBookFile,
  saveBookGlossaryKv,
  saveBookStudyPreferences,
  saveBookWithChapters,
  saveChapterStudyAnnotations,
  saveDesktopComputeJobsStore,
  saveOriginalBookFile,
  saveOriginalPdf,
  updateBookMeta,
} from './storage/db.ts';
import { createMemoryIndexedDB, MemoryIDBKeyRange } from './storage/testMemoryIndexedDb.mjs';

test('normalizeWebDavBaseUrl preserves custom ports and merges remote paths cleanly', () => {
  const a = normalizeWebDavBaseUrl('https://dav.example.com:5006', '/home/Plip/');
  assert.equal(a.baseUrl, 'https://dav.example.com:5006/home/Plip');
  assert.equal(a.basePath, '/home/Plip');
  assert.equal(a.displayEndpoint, 'dav.example.com:5006/home/Plip');

  const b = normalizeWebDavBaseUrl('https://dav.example.com:5006/home/Plip/');
  assert.deepEqual(b, a);

  const c = normalizeWebDavBaseUrl('http://192.168.1.10:5244/dav', '书籍/Plip');
  assert.equal(c.baseUrl, 'http://192.168.1.10:5244/dav/%E4%B9%A6%E7%B1%8D/Plip');
  assert.equal(c.basePath, '/dav/书籍/Plip');

  assert.throws(() => normalizeWebDavBaseUrl('ftp://dav.example.com/plip'), /cloud_invalid_url/);
  assert.throws(() => normalizeWebDavBaseUrl('https://dav.example.com', '../secret'), /cloud_invalid_url/);
  assert.throws(() => normalizeWebDavBaseUrl(''), /cloud_invalid_url/);
});

test('parseMultistatusXml handles Apache/Synology namespaces, 404 propstats, entities, and full URLs', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response xmlns:lp1="DAV:">
    <D:href>/home/Plip</D:href>
    <D:propstat>
      <D:prop>
        <lp1:resourcetype><D:collection/></lp1:resourcetype>
        <lp1:getetag>"dir-1"</lp1:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><D:getcontentlength/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
  <D:response xmlns:lp1="DAV:">
    <D:href>https://dav.example.com:5006/home/Plip/books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json</D:href>
    <D:propstat>
      <D:prop>
        <lp1:resourcetype/>
        <lp1:getetag>&quot;abc-123&quot;</lp1:getetag>
        <lp1:getcontentlength>2048</lp1:getcontentlength>
        <lp1:getlastmodified>Sat, 26 Dec 2026 12:30:05 GMT</lp1:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;

  const entries = parseMultistatusXml(xml, '/home/Plip');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].relativePath, '');
  assert.equal(entries[0].isDir, true);

  assert.equal(
    entries[1].relativePath,
    'books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json',
  );
  assert.equal(entries[1].name, 'plip-book-v2-0123456789abcdef0123456789abcdef.json');
  assert.equal(entries[1].isDir, false);
  assert.equal(entries[1].rev, '"abc-123"');
  assert.equal(entries[1].size, 2048);
  assert.equal(entries[1].modified, '2026-12-26T12:30:05Z');
});

// ---------------------------------------------------------------------------
// In-memory WebDAV harness for end-to-end syncCloudLibrary tests
// ---------------------------------------------------------------------------

function createMockWebDav(baseUrl, hooks = {}) {
  const parsedBase = new URL(baseUrl);
  const basePath = parsedBase.pathname.replace(/\/+$/, '');
  const files = new Map(); // relPath -> { bytes: Uint8Array, etag: string, modified: string }
  let seq = 0;
  const log = [];

  const nextEtag = () => `"etag-${++seq}"`;

  function relPathFromUrl(url) {
    const pathname = decodeURIComponent(new URL(url).pathname).replace(/\/+$/, '');
    if (pathname === basePath) return '';
    const prefix = `${basePath}/`;
    assert.ok(pathname.startsWith(prefix), `Unexpected URL path: ${pathname}`);
    return pathname.slice(prefix.length);
  }

  function escapeXml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function buildMultistatus(dirRelPath) {
    const prefix = dirRelPath ? `${dirRelPath}/` : '';
    const responses = [
      `<D:response><D:href>${escapeXml(`${basePath}/${dirRelPath}`)}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
    ];
    for (const [rel, entry] of files.entries()) {
      if (prefix && !rel.startsWith(prefix)) continue;
      const href = `${basePath}/${rel.split('/').map(encodeURIComponent).join('/')}`;
      responses.push(
        `<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>${escapeXml(entry.etag)}</D:getetag><D:getcontentlength>${entry.bytes.byteLength}</D:getcontentlength><D:getlastmodified>${entry.modified}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
      );
    }
    return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`;
  }

  async function mockFetch(url, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const rel = relPathFromUrl(String(url));
    const headers = new Headers(init.headers);
    log.push({ method, rel, ifMatch: headers.get('If-Match'), ifNoneMatch: headers.get('If-None-Match') });

    if (hooks.beforeRequest) {
      const override = await hooks.beforeRequest({ method, rel, headers, files, setFile });
      if (override) return override;
    }

    if (method === 'PROPFIND') {
      return new Response(buildMultistatus(rel), {
        status: 207,
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
      });
    }
    if (method === 'MKCOL') {
      return new Response(null, { status: 201 });
    }
    if (method === 'HEAD') {
      const entry = files.get(rel);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { ETag: entry.etag, 'Content-Length': String(entry.bytes.byteLength) },
      });
    }
    if (method === 'GET') {
      const entry = files.get(rel);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(entry.bytes.slice(), {
        status: 200,
        headers: { ETag: entry.etag },
      });
    }
    if (method === 'PUT') {
      const existing = files.get(rel);
      const ifNoneMatch = headers.get('If-None-Match');
      const ifMatch = headers.get('If-Match');
      if (ifNoneMatch === '*' && existing) {
        return new Response(null, { status: 412 });
      }
      if (ifMatch && (!existing || existing.etag !== ifMatch)) {
        return new Response(null, { status: 412 });
      }
      const bytes = init.body instanceof Blob
        ? new Uint8Array(await init.body.arrayBuffer())
        : new Uint8Array(init.body ?? []);
      const etag = nextEtag();
      files.set(rel, { bytes, etag, modified: new Date().toUTCString() });
      return new Response(null, { status: existing ? 204 : 201, headers: { ETag: etag } });
    }
    if (method === 'DELETE') {
      if (!files.has(rel)) return new Response(null, { status: 404 });
      files.delete(rel);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  }

  function setFile(rel, bytes) {
    const etag = nextEtag();
    files.set(rel, { bytes: new Uint8Array(bytes), etag, modified: new Date().toUTCString() });
    return etag;
  }

  return { files, log, fetch: mockFetch, setFile };
}

function makeBook(id, { lastReadAt = 100, text = 'hello world' } = {}) {
  const meta = {
    id,
    title: `Book ${id}`,
    author: 'Author',
    format: 'epub',
    fileName: `${id}.epub`,
    fileSize: text.length,
    coverTheme: 'classic',
    totalChapters: 1,
    totalChars: text.length,
    toc: [],
    group: '',
    addedAt: 100,
    lastReadAt,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: Math.min(100, lastReadAt) },
    readingSeconds: 0,
    finished: false,
  };
  const chapters = [{
    id: `${id}-ch-0`,
    bookId: id,
    index: 0,
    title: 'Chapter 1',
    blocks: [{ type: 'paragraph', text }],
  }];
  return { meta, chapters };
}

async function withWebSyncEnv(baseUrl, hooks, fn) {
  const prevIndexedDB = globalThis.indexedDB;
  const prevIDBKeyRange = globalThis.IDBKeyRange;
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;

  const memIdb = createMemoryIndexedDB();
  const storageMap = new Map();
  const localStorage = {
    getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    setItem(k, v) { storageMap.set(k, String(v)); },
    removeItem(k) { storageMap.delete(k); },
    clear() { storageMap.clear(); },
  };
  const dav = createMockWebDav(baseUrl, hooks);

  globalThis.indexedDB = memIdb.idb;
  globalThis.IDBKeyRange = MemoryIDBKeyRange;
  globalThis.fetch = dav.fetch;
  globalThis.window = {
    localStorage,
    dispatchEvent() { return true; },
  };

  const session = {
    provider: 'webdav',
    account: `acct-${baseUrl}`,
    url: baseUrl,
    username: 'u',
    password: 'p',
  };

  try {
    await fn({ session, dav, localStorage, memIdb });
  } finally {
    memIdb.reset();
    if (prevIndexedDB === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prevIndexedDB;
    if (prevIDBKeyRange === undefined) delete globalThis.IDBKeyRange;
    else globalThis.IDBKeyRange = prevIDBKeyRange;
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
}

test('P0-1: HTTP 412 conflict during web book deletion does not delete chapter shards and retries cleanly', async () => {
  const bookId = 'conflict-delete-book';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  let injectConflictOnce = false;
  let shardPresentAtConflict = false;
  let chapterShardPath = '';

  await withWebSyncEnv(
    'https://dav.test.local/p0-1-retry-delete',
    {
      async beforeRequest({ method, rel, files }) {
        if (injectConflictOnce && method === 'PUT' && rel === sidecarPath) {
          injectConflictOnce = false;
          // Verify the chapter shard was NOT deleted before the conditional sidecar PUT!
          shardPresentAtConflict = files.has(chapterShardPath);
          // Simulate a concurrent remote ETag bump with identical book content.
          const current = files.get(sidecarPath);
          files.set(sidecarPath, { ...current, etag: '"etag-bumped"' });
          return new Response(null, { status: 412 });
        }
        return null;
      },
    },
    async ({ session, dav, memIdb }) => {
      // 1. Save a large book (>32KB) and sync so its chapters externalize into a shard.
      const { meta, chapters } = makeBook(bookId, { lastReadAt: 100, text: 'X'.repeat(40_000) });
      await saveBookWithChapters(meta, chapters);
      await syncCloudLibrary(session);

      const uploadedSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      const chapterAsset = uploadedSidecar.entries[`b:${bookId}`].data.chapters_asset;
      assert.ok(chapterAsset, 'expected chapter content to externalize into a shard');
      chapterShardPath = assetPath(chapterAsset);
      assert.ok(dav.files.has(chapterShardPath));

      // 2. Delete book locally and inject HTTP 412 on the first conditional sidecar PUT.
      await deleteBook(bookId);
      injectConflictOnce = true;

      // Must retry cleanly without throwing invalid_cloud_library!
      const deleteLogStart = dav.log.length;
      await syncCloudLibrary(session);

      assert.equal(shardPresentAtConflict, true, 'chapter shard must still exist when conditional sidecar PUT returns 412');
      const finalSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      assert.equal(finalSidecar.entries[`b:${bookId}`].data, null);
      // Reusable content-addressed shards are intentionally not immediately DELETEd
      // during sync so concurrent republishes/reverts cannot race with HTTP DELETE.
      const shardDeletes = dav.log
        .slice(deleteLogStart)
        .filter((entry) => entry.method === 'DELETE' && entry.rel === chapterShardPath);
      assert.equal(shardDeletes.length, 0, 'sync must not send immediate racing DELETE for reusable chapter shard');
      assert.equal(dav.files.has(chapterShardPath), true);

      // Fresh device syncing the tombstoned book sees 0 books cleanly.
      memIdb.resetDbHandle();
      const idbFresh = createMemoryIndexedDB();
      globalThis.indexedDB = idbFresh;
      try {
        await syncCloudLibrary({ ...session, account: 'acct-fresh-after-delete' });
        assert.equal((await getAllBooks()).length, 0);
      } finally {
        idbFresh.resetDbHandle();
      }
    },
  );
});

test('P0-1: HTTP 412 from concurrent remote edit preserves chapter shard and restores updated book on retry', async () => {
  const bookId = 'conflict-remote-edit-book';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  let injectRemoteEditOnce = false;
  let chapterShardPath = '';

  await withWebSyncEnv(
    'https://dav.test.local/p0-1-remote-edit',
    {
      async beforeRequest({ method, rel, files, setFile }) {
        if (injectRemoteEditOnce && method === 'PUT' && rel === sidecarPath) {
          injectRemoteEditOnce = false;
          // Another device concurrently updated reading progress while referencing the same chapter shard.
          const current = decodeBookSidecar(files.get(sidecarPath).bytes);
          const bookData = current.entries[`b:${bookId}`].data;
          const updatedMeta = { ...JSON.parse(bookData.meta), lastReadAt: 9999 };
          current.entries[`b:${bookId}`] = {
            ...current.entries[`b:${bookId}`],
            revision: 9999,
            data: { ...bookData, updated: 9999, meta: JSON.stringify(updatedMeta) },
          };
          setFile(sidecarPath, encodeBookSidecar(current));
          return new Response(null, { status: 412 });
        }
        return null;
      },
    },
    async ({ session, dav }) => {
      const { meta, chapters } = makeBook(bookId, { lastReadAt: 100, text: 'Y'.repeat(40_000) });
      await saveBookWithChapters(meta, chapters);
      await syncCloudLibrary(session);

      const uploadedSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      chapterShardPath = assetPath(uploadedSidecar.entries[`b:${bookId}`].data.chapters_asset);
      assert.ok(dav.files.has(chapterShardPath));

      await deleteBook(bookId);
      injectRemoteEditOnce = true;

      await syncCloudLibrary(session);

      // Concurrent edit won: chapter shard MUST remain intact and book MUST be restored locally.
      assert.ok(dav.files.has(chapterShardPath), 'chapter shard must stay intact when concurrent edit wins');
      const finalSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      assert.equal(finalSidecar.entries[`b:${bookId}`].data.kind, 'book');
      const books = await getAllBooks();
      assert.equal(books.length, 1);
      assert.equal(books[0].lastReadAt, 9999);
    },
  );
});

test('P0-2: two consecutive web syncCloudLibrary runs preserve bookmarks and annotations of unstored cloud comics', async () => {
  const bookId = 'cloud-comic-archive-1';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  await withWebSyncEnv('https://dav.test.local/p0-2-comic', {}, async ({ session, dav }) => {
    const comicMeta = {
      ...makeBook(bookId, { lastReadAt: 100 }).meta,
      format: 'cbz',
      fileName: `${bookId}.cbz`,
      totalChapters: 0,
      localComicArchive: true,
    };
    const sidecar = {
      version: 1,
      book_id: bookId,
      entries: {
        [`b:${bookId}`]: {
          book: bookId,
          revision: 100,
          data: {
            kind: 'book',
            updated: 100,
            meta: JSON.stringify(comicMeta),
            chapters: [],
          },
        },
        'm:bm-1': {
          book: bookId,
          revision: 100,
          data: {
            kind: 'bookmark',
            json: JSON.stringify({ id: 'bm-1', bookId, chapterIndex: 0, blockIndex: 0, createdAt: 100 }),
          },
        },
        'a:ann-1': {
          book: bookId,
          revision: 100,
          data: {
            kind: 'annotation',
            json: JSON.stringify({
              id: 'ann-1',
              bookId,
              chapterIndex: 0,
              blockIndex: 0,
              startOffset: 0,
              endOffset: 5,
              thoughts: ['keep me'],
              createdAt: 100,
              updatedAt: 100,
            }),
          },
        },
      },
      translations: {},
      translation_shards: {},
    };
    dav.setFile(sidecarPath, encodeBookSidecar(sidecar));

    // Sync #1 from empty web library
    await syncCloudLibrary(session);
    const afterFirst = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    assert.notEqual(afterFirst.entries['m:bm-1']?.data, null);
    assert.notEqual(afterFirst.entries['a:ann-1']?.data, null);
    assert.equal((await getBookmarksForBook(bookId)).length, 0);
    assert.equal((await getAnnotationsForBook(bookId)).length, 0);

    // Sync #2 with no local edits
    await syncCloudLibrary(session);
    const afterSecond = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    assert.notEqual(afterSecond.entries['m:bm-1']?.data, null, 'bookmark must not be tombstoned on second sync');
    assert.notEqual(afterSecond.entries['a:ann-1']?.data, null, 'annotation must not be tombstoned on second sync');
  });
});

test('P1-1: translation task saved locally while web sync is pulling remote books survives sync', async () => {
  const remoteBookId = 'remote-book-for-task';
  const sidecarName = await bookSidecarAssetName(remoteBookId);
  const sidecarPath = assetPath(sidecarName);
  const now = Date.now();
  const createdJob = {
    id: `book_translation:${remoteBookId}:zh-CN`,
    kind: 'book_translation',
    bookId: remoteBookId,
    bookTitle: 'Remote Book',
    targetLanguage: 'zh-CN',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };

  let createdDuringPull = false;

  await withWebSyncEnv(
    'https://dav.test.local/p1-1-concurrent-task',
    {
      async beforeRequest({ method, rel }) {
        if (!createdDuringPull && method === 'GET' && rel === sidecarPath) {
          createdDuringPull = true;
          // User creates a new translation task locally while sync is pulling remote books.
          await saveDesktopComputeJobsStore({
            updatedAt: now,
            jobs: [createdJob],
          });
        }
        return null;
      },
    },
    async ({ session, dav }) => {
      const { meta, chapters } = makeBook(remoteBookId, { lastReadAt: 100 });
      dav.setFile(sidecarPath, encodeBookSidecar({
        version: 1,
        book_id: remoteBookId,
        entries: {
          [`b:${remoteBookId}`]: {
            book: remoteBookId,
            revision: 100,
            data: {
              kind: 'book',
              updated: 100,
              meta: JSON.stringify(meta),
              chapters: chapters.map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
            },
          },
        },
        translations: {},
        translation_shards: {},
      }));

      await syncCloudLibrary(session);

      assert.equal(createdDuringPull, true);
      const stored = await getDesktopComputeJobsStore();
      assert.equal(stored.jobs.length, 1, 'concurrently created translation task must survive sync');
      assert.equal(stored.jobs[0].id, createdJob.id);

      // Task should have been uploaded to global/plip-jobs-v1.json (not duplicated into book sidecars).
      const jobsFile = JSON.parse(new TextDecoder().decode(dav.files.get(assetPath(JOBS_ASSET)).bytes));
      assert.equal(jobsFile.jobs.length, 1);
      assert.equal(jobsFile.jobs[0].id, createdJob.id);
      const remoteSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      assert.equal(remoteSidecar.tasks, undefined);
    },
  );
});

test('P1-1: task cancelled mid-sync after its own book sidecar was already processed is preserved and uploaded', async () => {
  const bookA = 'book-a-task';
  const bookB = 'book-b-shard';
  const sidecarPathA = assetPath(await bookSidecarAssetName(bookA));
  const sidecarPathB = assetPath(await bookSidecarAssetName(bookB));

  const now = Date.now();
  const jobId = `book_translation:${bookA}:zh-CN`;
  let cancelInjected = false;

  await withWebSyncEnv(
    'https://dav.test.local/p1-1-mid-sync-cancel',
    {
      async beforeRequest({ method, rel }) {
        // Inject local cancellation while sync is fetching book B's chapter shard (after book A was already processed).
        if (!cancelInjected && method === 'GET' && rel.includes('plip-book-v1-')) {
          cancelInjected = true;
          await saveDesktopComputeJobsStore({
            updatedAt: now + 5000,
            jobs: [{
              id: jobId,
              kind: 'book_translation',
              bookId: bookA,
              bookTitle: 'Book A',
              targetLanguage: 'zh-CN',
              status: 'cancelled',
              createdAt: now,
              updatedAt: now + 5000,
            }],
          });
        }
        return null;
      },
    },
    async ({ session, dav }) => {
      // Seed book A locally with a running job and sync it first.
      const a = makeBook(bookA, { lastReadAt: 100 });
      await saveBookWithChapters(a.meta, a.chapters);
      await saveDesktopComputeJobsStore({
        updatedAt: now,
        jobs: [{
          id: jobId,
          kind: 'book_translation',
          bookId: bookA,
          bookTitle: 'Book A',
          targetLanguage: 'zh-CN',
          status: 'running',
          createdAt: now,
          updatedAt: now,
        }],
      });
      await syncCloudLibrary(session);

      // Seed remote book B with a large externalized shard so fetching B triggers the mid-sync cancel hook.
      const b = makeBook(bookB, { lastReadAt: 200, text: 'Z'.repeat(40_000) });
      const { externalizeBookShards } = await import('./storage/bookAssetSync.ts');
      const wireB = await externalizeBookShards({
        mergedState: {
          version: 1,
          entries: {
            [`b:${bookB}`]: {
              book: bookB,
              revision: 200,
              data: {
                kind: 'book',
                updated: 200,
                meta: JSON.stringify(b.meta),
                chapters: b.chapters.map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
              },
            },
          },
          translations: {},
          translation_shards: {},
        },
        remoteBookHashes: new Map(),
        remoteTransHashes: new Map(),
        shards: {
          async fetchShard() { return null; },
          async saveShard(name, bytes) { dav.setFile(assetPath(name), bytes); },
        },
      });
      dav.setFile(sidecarPathB, encodeBookSidecar({
        version: 1,
        book_id: bookB,
        entries: wireB.entries,
        translations: {},
        translation_shards: {},
      }));

      await syncCloudLibrary(session);

      assert.equal(cancelInjected, true);
      const localStore = await getDesktopComputeJobsStore();
      assert.equal(localStore.jobs.length, 1);
      assert.equal(localStore.jobs[0].status, 'cancelled');

      const jobsFile = JSON.parse(new TextDecoder().decode(dav.files.get(assetPath(JOBS_ASSET)).bytes));
      assert.equal(jobsFile.jobs[0]?.status, 'cancelled');
      const remoteA = decodeBookSidecar(dav.files.get(sidecarPathA).bytes);
      assert.equal(remoteA.tasks, undefined, 'newly uploaded book sidecars must omit tasks');
    },
  );
});

test('P1-2: web syncCloudLibrary propagates conversation deletion tombstones and prevents resurrection', async () => {
  const convAssetPath = assetPath(AGENT_CONVERSATIONS_ASSET);
  const conv = {
    id: 'conv-sync-1',
    title: 'Synced Chat',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1000 }],
  };

  await withWebSyncEnv('https://dav.test.local/p1-2-conv', {}, async ({ session, dav, localStorage }) => {
    // Device A creates conv-sync-1 and syncs it to WebDAV.
    await saveAgentConversations([conv]);
    await syncCloudLibrary(session);
    assert.ok(dav.files.has(convAssetPath));

    // Device A deletes conv-sync-1 locally and syncs -> remote receives data: null tombstone.
    await saveAgentConversations([]);
    await syncCloudLibrary(session);
    const remoteFile = JSON.parse(new TextDecoder().decode(dav.files.get(convAssetPath).bytes));
    assert.equal(remoteFile.items['conv-sync-1'].data, null);
    const deletedAt = remoteFile.items['conv-sync-1'].revision;

    // Simulate offline Device B reconnecting with stale conv-sync-1 in localStorage and no tombstones.
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify([conv]));
    localStorage.removeItem(CONVERSATIONS_DELETED_KEY);
    await syncCloudLibrary(session);

    // Must be deleted locally on Device B and MUST NOT resurrect on remote!
    assert.deepEqual(JSON.parse(localStorage.getItem(CONVERSATIONS_KEY)), []);
    assert.equal(JSON.parse(localStorage.getItem(CONVERSATIONS_DELETED_KEY))['conv-sync-1'], deletedAt);
    const remoteAfter = JSON.parse(new TextDecoder().decode(dav.files.get(convAssetPath).bytes));
    assert.equal(remoteAfter.items['conv-sync-1'].data, null);
  });
});

test('P0-1: Device B republishing a deleted book right after Device A tombstone commit preserves B shard and A recovers on next sync', async () => {
  const bookId = 'republish-race-book';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  let deviceBRepublished = false;
  let chapterShardPath = '';
  let originalLiveSidecarBytes = null;
  let originalChapterShardBytes = null;

  await withWebSyncEnv(
    'https://dav.test.local/p0-1-toctou-republish',
    {},
    async ({ session, dav, memIdb }) => {
      // 1. Device A uploads a large book (>40KB) so its chapter externalizes to a shard.
      const text = 'R'.repeat(41_000);
      const { meta, chapters } = makeBook(bookId, { lastReadAt: 100, text });
      await saveBookWithChapters(meta, chapters);
      await syncCloudLibrary(session);

      originalLiveSidecarBytes = dav.files.get(sidecarPath).bytes.slice();
      const uploadedSidecar = decodeBookSidecar(originalLiveSidecarBytes);
      const chapterAsset = uploadedSidecar.entries[`b:${bookId}`].data.chapters_asset;
      assert.ok(chapterAsset);
      chapterShardPath = assetPath(chapterAsset);
      originalChapterShardBytes = dav.files.get(chapterShardPath).bytes.slice();

      // 2. Device A deletes the book locally and syncs; immediately after A's tombstone
      //    sidecar PUT succeeds (before A's sync finishes), Device B republishes the
      //    same book & deterministic chapter shard.
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url, init = {}) => {
        const res = await baseFetch(url, init);
        if (
          !deviceBRepublished
          && (init.method ?? 'GET').toUpperCase() === 'PUT'
          && String(url).endsWith(sidecarPath)
          && res.ok
        ) {
          const committed = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
          assert.equal(committed.entries[`b:${bookId}`].data, null);
          deviceBRepublished = true;
          dav.setFile(chapterShardPath, originalChapterShardBytes);
          const republished = decodeBookSidecar(originalLiveSidecarBytes);
          const nextRev = Date.now() + 60_000;
          const prevData = republished.entries[`b:${bookId}`].data;
          const prevMeta = JSON.parse(prevData.meta);
          republished.entries[`b:${bookId}`] = {
            ...republished.entries[`b:${bookId}`],
            revision: nextRev,
            data: {
              ...prevData,
              updated: nextRev,
              meta: JSON.stringify({ ...prevMeta, lastReadAt: nextRev }),
            },
          };
          dav.setFile(sidecarPath, encodeBookSidecar(republished));
        }
        return res;
      };

      const deleteLogStart = dav.log.length;
      await deleteBook(bookId);
      await syncCloudLibrary(session);
      globalThis.fetch = baseFetch;

      assert.equal(deviceBRepublished, true, 'Device B must have republished right after Device A tombstone PUT');
      const shardDeletes = dav.log
        .slice(deleteLogStart)
        .filter((entry) => entry.method === 'DELETE' && entry.rel === chapterShardPath);
      assert.equal(shardDeletes.length, 0, 'Device A must NOT delete B live chapter shard');
      assert.ok(dav.files.has(chapterShardPath), 'B chapter shard must remain present on WebDAV');

      // 3. Device A syncs again and recovers cleanly with B republished book intact.
      await syncCloudLibrary(session);
      const aBooks = await getAllBooks();
      assert.equal(aBooks.length, 1);
      assert.equal(aBooks[0].id, bookId);
      const aChapters = await getAllChaptersForBook(bookId);
      assert.equal(aChapters.length, 1);
      assert.equal(aChapters[0].blocks[0].text, text);

      // 4. Fresh empty Device C reads B republished book cleanly.
      memIdb.resetDbHandle();
      const idbC = createMemoryIndexedDB();
      globalThis.indexedDB = idbC;
      try {
        await syncCloudLibrary({ ...session, account: 'acct-device-c-republish' });
        const cBooks = await getAllBooks();
        assert.equal(cBooks.length, 1);
        const cChapters = await getAllChaptersForBook(bookId);
        assert.equal(cChapters[0].blocks[0].text, text);
      } finally {
        idbC.resetDbHandle();
      }
    },
  );
});

test('P0-1: two-client a -> b -> a revert keeps republished chapter shard readable on Device A and fresh Device C', async () => {
  const bookId = 'revert-aba-book';
  const sidecarPath = assetPath(await bookSidecarAssetName(bookId));

  await withWebSyncEnv('https://dav.test.local/p0-1-aba-revert', {}, async ({ session, dav, memIdb }) => {
    // 1. Device A syncs large chapter `a`.
    const textA = 'a'.repeat(41_000);
    const textB = 'b'.repeat(41_000);
    const bookA = makeBook(bookId, { lastReadAt: 100, text: textA });
    await saveBookWithChapters(bookA.meta, bookA.chapters);
    await syncCloudLibrary(session);

    const sidecarA = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    const hashA = sidecarA.entries[`b:${bookId}`].data.chapters_hash;
    const assetA = sidecarA.entries[`b:${bookId}`].data.chapters_asset;
    assert.equal(assetA, await versionedBookShardAssetName(bookId, hashA));
    const shardPathA = assetPath(assetA);
    const shardBytesA = dav.files.get(shardPathA).bytes.slice();

    // 2. Device A edits to `b` and syncs; immediately after A commits `b`'s sidecar,
    //    Device B reverts content back to `a` (reusing exact deterministic shardPathA).
    const bookB = makeBook(bookId, { lastReadAt: 200, text: textB });
    await saveBookWithChapters(bookB.meta, bookB.chapters);

    let deviceBReverted = false;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const res = await baseFetch(url, init);
      if (
        !deviceBReverted
        && (init.method ?? 'GET').toUpperCase() === 'PUT'
        && String(url).endsWith(sidecarPath)
        && res.ok
      ) {
        deviceBReverted = true;
        const committedB = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
        assert.notEqual(committedB.entries[`b:${bookId}`].data.chapters_hash, hashA);
        const reverted = decodeBookSidecar(encodeBookSidecar(sidecarA));
        const nextRev = Date.now() + 60_000;
        const prevData = reverted.entries[`b:${bookId}`].data;
        const prevMeta = JSON.parse(prevData.meta);
        reverted.entries[`b:${bookId}`] = {
          ...reverted.entries[`b:${bookId}`],
          revision: nextRev,
          data: {
            ...prevData,
            updated: nextRev,
            meta: JSON.stringify({ ...prevMeta, lastReadAt: nextRev }),
          },
        };
        dav.setFile(shardPathA, shardBytesA);
        dav.setFile(sidecarPath, encodeBookSidecar(reverted));
      }
      return res;
    };

    const syncLogStart = dav.log.length;
    await syncCloudLibrary(session);
    globalThis.fetch = baseFetch;

    assert.equal(deviceBReverted, true);
    const deletesOfA = dav.log
      .slice(syncLogStart)
      .filter((entry) => entry.method === 'DELETE' && entry.rel === shardPathA);
    assert.equal(deletesOfA.length, 0, 'Device A must not DELETE reusable chapter shard a during sync');
    assert.ok(dav.files.has(shardPathA), 'republished chapter shard a must remain present on WebDAV');

    // 3. Device A syncs again and pulls reverted chapter `a` cleanly.
    await syncCloudLibrary(session);
    const aChapters = await getAllChaptersForBook(bookId);
    assert.equal(aChapters[0].blocks[0].text, textA);

    // 4. Fresh empty Device C syncs and reads chapter `a` cleanly.
    memIdb.resetDbHandle();
    const idbC = createMemoryIndexedDB();
    globalThis.indexedDB = idbC;
    try {
      await syncCloudLibrary({ ...session, account: 'acct-device-c-aba' });
      const cChapters = await getAllChaptersForBook(bookId);
      assert.equal(cChapters.length, 1);
      assert.equal(cChapters[0].blocks[0].text, textA);
    } finally {
      idbC.resetDbHandle();
    }
  });
});

test('P0-2: TXT and PDF original updates use versioned paths so 412 commit conflict preserves old original and normal commit serves new original', async () => {
  for (const ext of ['txt', 'pdf']) {
    const bookId = `orig-conflict-${ext}`;
    const sidecarPath = assetPath(await bookSidecarAssetName(bookId));
    const sampleA = ext === 'pdf' ? '%PDF-1.4\nsampleA' : 'sampleA';
    const sampleB = ext === 'pdf' ? '%PDF-1.4\nsampleB' : 'sampleB';
    const bytesA = new TextEncoder().encode(sampleA);
    const bytesB = new TextEncoder().encode(sampleB);
    const hashA = await sha256Hex(bytesA);
    const hashB = await sha256Hex(bytesB);
    const expectedAssetA = await versionedOriginalFileAssetName(bookId, ext, hashA);
    const expectedAssetB = await versionedOriginalFileAssetName(bookId, ext, hashB);

    let refuseSidecarPut = false;
    let refusedCount = 0;

    await withWebSyncEnv(
      `https://dav.test.local/p0-2-orig-conflict-${ext}`,
      {
        async beforeRequest({ method, rel }) {
          if (refuseSidecarPut && method === 'PUT' && rel === sidecarPath) {
            refusedCount += 1;
            return new Response(null, { status: 412 });
          }
          return null;
        },
      },
      async ({ session, dav, memIdb }) => {
        const { meta, chapters } = makeBook(bookId, { lastReadAt: 100, text: 'hello' });
        await saveBookWithChapters({ ...meta, format: ext, fileName: `sample.${ext}` }, chapters);
        if (ext === 'pdf') await saveOriginalPdf(bookId, new Blob([bytesA]));
        else await saveOriginalBookFile(bookId, ext, new Blob([bytesA]));
        await syncCloudLibrary(session);

        const getRef = () => {
          const item = decodeBookSidecar(dav.files.get(sidecarPath).bytes).entries[`b:${bookId}`].data;
          const m = JSON.parse(item.meta);
          return {
            asset: ext === 'pdf' ? item.pdf_asset : m.originalAsset,
            hash: ext === 'pdf' ? item.pdf_hash : m.originalHash,
          };
        };

        const committedA = getRef();
        assert.equal(committedA.asset, expectedAssetA);
        assert.equal(committedA.hash, hashA);
        assert.deepEqual(dav.files.get(assetPath(expectedAssetA)).bytes, bytesA);

        // Replace local original with B and reject sidecar commit with HTTP 412 x 3.
        if (ext === 'pdf') await saveOriginalPdf(bookId, new Blob([bytesB]));
        else await saveOriginalBookFile(bookId, ext, new Blob([bytesB]));
        await updateBookMeta(bookId, { title: 'edited', lastReadAt: Date.now() + 1000 });
        refuseSidecarPut = true;
        await assert.rejects(() => syncCloudLibrary(session), /cloud_conflict/);
        assert.equal(refusedCount, 3);
        refuseSidecarPut = false;

        // Committed sidecar still points to A, and A's bytes are untouched on WebDAV.
        const liveAfterConflict = getRef();
        assert.equal(liveAfterConflict.asset, expectedAssetA);
        assert.equal(liveAfterConflict.hash, hashA);
        assert.deepEqual(dav.files.get(assetPath(expectedAssetA)).bytes, bytesA);
        assert.deepEqual(dav.files.get(assetPath(expectedAssetB)).bytes, bytesB);

        // Fresh empty Device C recovers original A cleanly.
        const savedIdbA = globalThis.indexedDB;
        memIdb.resetDbHandle();
        const idbC = createMemoryIndexedDB();
        globalThis.indexedDB = idbC;
        try {
          await syncCloudLibrary({ ...session, account: `acct-fresh-c-${ext}` });
          const pulledA = await getOriginalBookFile(bookId);
          assert.ok(pulledA, `fresh device must recover ${ext} original A after conflict`);
          assert.equal(new TextDecoder().decode(await pulledA.blob.arrayBuffer()), sampleA);
        } finally {
          idbC.resetDbHandle();
          globalThis.indexedDB = savedIdbA;
        }

        // Now allow Device A's commit to succeed -> sidecar switches to versioned B.
        await syncCloudLibrary(session);
        const committedB = getRef();
        assert.equal(committedB.asset, expectedAssetB);
        assert.equal(committedB.hash, hashB);

        // Fresh empty Device D downloads original B cleanly.
        memIdb.resetDbHandle();
        const idbD = createMemoryIndexedDB();
        globalThis.indexedDB = idbD;
        try {
          await syncCloudLibrary({ ...session, account: `acct-fresh-d-${ext}` });
          const pulledB = await getOriginalBookFile(bookId);
          assert.ok(pulledB, `fresh device must download committed ${ext} original B`);
          assert.equal(new TextDecoder().decode(await pulledB.blob.arrayBuffer()), sampleB);
        } finally {
          idbD.resetDbHandle();
          globalThis.indexedDB = savedIdbA;
        }
      },
    );
  }
});

test('P0-2: uncommitted large chapter update (412 x 3) leaves old shard untouched, empty device still reads old text, and tampered shard is rejected', async () => {
  const bookId = 'uncommitted-shard-book';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  let failSidecarPut = false;
  let sidecarPutAttempts = 0;

  await withWebSyncEnv(
    'https://dav.test.local/p0-2-immutable-shards',
    {
      async beforeRequest({ method, rel }) {
        if (failSidecarPut && method === 'PUT' && rel === sidecarPath) {
          sidecarPutAttempts += 1;
          return new Response(null, { status: 412 });
        }
        return null;
      },
    },
    async ({ session, dav, memIdb }) => {
      // 1. Sync a 41,000-char chapter filled with 'a'.
      const textA = 'a'.repeat(41_000);
      const bookA = makeBook(bookId, { lastReadAt: 100, text: textA });
      await saveBookWithChapters(bookA.meta, bookA.chapters);
      await syncCloudLibrary(session);

      const committedSidecar = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
      const assetA = committedSidecar.entries[`b:${bookId}`].data.chapters_asset;
      const hashA = committedSidecar.entries[`b:${bookId}`].data.chapters_hash;
      assert.match(assetA, /^plip-book-v1-[a-f0-9]{32}-[a-f0-9]{16}\.json\.gz$/);
      const pathA = assetPath(assetA);
      const bytesABefore = dav.files.get(pathA).bytes.slice();

      // 2. Edit chapter to 'b'.repeat(41_000) and reject sidecar PUT with HTTP 412 x 3.
      const textB = 'b'.repeat(41_000);
      const bookB = makeBook(bookId, { lastReadAt: 200, text: textB });
      await saveBookWithChapters(bookB.meta, bookB.chapters);
      failSidecarPut = true;
      await assert.rejects(() => syncCloudLibrary(session), /cloud_conflict/);
      assert.equal(sidecarPutAttempts, 3);
      failSidecarPut = false;

      // Old shard MUST be completely untouched; uncommitted upload wrote to a different filename.
      assert.deepEqual(dav.files.get(pathA).bytes, bytesABefore);
      const shardPaths = [...dav.files.keys()].filter((p) => p.includes('plip-book-v1-'));
      assert.equal(shardPaths.length, 2, 'uncommitted chapter upload must use a distinct content-addressed path');
      assert.ok(shardPaths.includes(pathA));

      // 3. Another device with an empty local cache must still read committed 'a' text.
      memIdb.resetDbHandle();
      const idbB = createMemoryIndexedDB();
      globalThis.indexedDB = idbB;
      try {
        await syncCloudLibrary({ ...session, account: 'acct-device-b-clean-cache' });
        const bChapters = await getAllChaptersForBook(bookId);
        assert.equal(bChapters.length, 1);
        assert.equal(bChapters[0].blocks[0].text[0], 'a');
        assert.equal(bChapters[0].blocks[0].text, textA);
      } finally {
        idbB.resetDbHandle();
      }

      // 4. If a server/buggy client overwrites the committed shard with mismatched content,
      //    hydrateBookShards MUST reject with invalid_cloud_library instead of accepting it.
      const tampered = gzipSync(
        new TextEncoder().encode(JSON.stringify({
          version: 1,
          bookId,
          contentHash: hashA,
          chapters: bookB.chapters.map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
        })),
      );
      dav.setFile(pathA, tampered);
      const idbC = createMemoryIndexedDB();
      globalThis.indexedDB = idbC;
      try {
        await assert.rejects(
          () => syncCloudLibrary({ ...session, account: 'acct-device-c-tampered' }),
          /invalid_cloud_library/,
        );
      } finally {
        idbC.resetDbHandle();
      }
    },
  );
});

test('P1-C: canonicalizeWebdavEtag, formatIfMatchEtag, etagsMatch, and parseMultistatusXml normalize bare and quoted ETags', () => {
  // Strong quoted & bare ETags normalize to RFC 9110 quoted form.
  assert.equal(canonicalizeWebdavEtag('"etag1"'), '"etag1"');
  assert.equal(canonicalizeWebdavEtag('etag1'), '"etag1"');
  assert.equal(canonicalizeWebdavEtag('  abc123  '), '"abc123"');
  assert.equal(formatIfMatchEtag('"etag1"'), '"etag1"');
  assert.equal(formatIfMatchEtag('etag1'), '"etag1"');

  // Weak, synthetic, wildcard, empty, or malformed ETags are rejected for strong/If-Match use.
  for (const invalid of [
    '',
    '   ',
    '*',
    '""',
    'W/"etag1"',
    'w/"etag1"',
    'W/etag1',
    'm:2026-12-26T00:00:00Z:100',
    'sha256:deadbeef',
    'bad"quote',
    '"bad"quote"',
    'bad\r\nheader',
    null,
    undefined,
  ]) {
    assert.equal(canonicalizeWebdavEtag(invalid), null, `canonicalizeWebdavEtag should reject ${String(invalid)}`);
    assert.equal(formatIfMatchEtag(invalid), null, `formatIfMatchEtag should reject ${String(invalid)}`);
  }

  // Quoted vs bare ETags match without false conflicts; mismatched ETags do not match.
  assert.equal(etagsMatch('"etag1"', 'etag1'), true);
  assert.equal(etagsMatch('etag1', '"etag1"'), true);
  assert.equal(etagsMatch('"etag1"', ' "etag1" '), true);
  assert.equal(etagsMatch('W/"etag1"', '"etag1"'), true);
  assert.equal(etagsMatch('w/"etag1"', 'W/"etag1"'), true);
  assert.equal(etagsMatch('"etag1"', '"etag2"'), false);
  assert.equal(etagsMatch('etag1', 'etag2'), false);
  assert.equal(etagsMatch('W/"etag1"', 'W/"etag2"'), false);
  assert.equal(etagsMatch('""', '""'), false);
  assert.equal(etagsMatch('*', '*'), false);
  assert.equal(etagsMatch('m:2026-12-26T00:00:00Z:100', 'm:2026-12-26T00:00:00Z:100'), true);
  assert.equal(etagsMatch('m:2026-12-26T00:00:00Z:100', 'm:2026-12-26T00:00:00Z:200'), false);
  assert.equal(etagsMatch('"m:2026-12-26T00:00:00Z:100"', 'm:2026-12-26T00:00:00Z:100'), false);

  // PROPFIND XML with bare WsgiDAV <D:getetag>abc</D:getetag> and weak <D:getetag>W/"weak-1"</D:getetag>.
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/bare.json</D:href>
    <D:propstat>
      <D:prop><D:resourcetype/><D:getetag>abc</D:getetag><D:getcontentlength>10</D:getcontentlength></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/weak.json</D:href>
    <D:propstat>
      <D:prop><D:resourcetype/><D:getetag>W/"weak-1"</D:getetag><D:getcontentlength>10</D:getcontentlength></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
  const entries = parseMultistatusXml(xml, '/dav');
  assert.equal(entries[0].rev, '"abc"');
  assert.equal(entries[1].rev, 'W/"weak-1"');
  assert.equal(formatIfMatchEtag(entries[0].rev), '"abc"');
  assert.equal(formatIfMatchEtag(entries[1].rev), null);
});

test('P1-C: bare WsgiDAV getetag sends If-Match, mismatched ETag triggers conflict retry, and weak/missing ETag never blindly overwrites', async () => {
  const bookId = 'wsgidav-etag-book';
  const sidecarName = await bookSidecarAssetName(bookId);
  const sidecarPath = assetPath(sidecarName);

  // 1. WsgiDAV-style server: bare <D:getetag>abc</D:getetag> in PROPFIND, RFC 9110 If-Match: "abc" on PUT.
  let bareMode = true;
  let bumpBareEtagOnce = false;
  await withWebSyncEnv(
    'https://dav.test.local/p1-c-wsgidav-bare',
    {
      async beforeRequest({ method, rel, headers, files }) {
        if (!bareMode) return null;
        if (method === 'PROPFIND') {
          const responses = [
            '<D:response><D:href>/p1-c-wsgidav-bare/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>',
          ];
          for (const [p, entry] of files.entries()) {
            const bare = entry.etag.replace(/^"|"$/g, '');
            responses.push(
              `<D:response><D:href>/p1-c-wsgidav-bare/${p}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>${bare}</D:getetag><D:getcontentlength>${entry.bytes.byteLength}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
            );
          }
          return new Response(
            `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`,
            { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
          );
        }
        if (method === 'GET' && rel === sidecarPath) {
          const entry = files.get(rel);
          if (!entry) return new Response(null, { status: 404 });
          // Omit ETag on GET so the client relies directly on the bare PROPFIND <D:getetag>.
          return new Response(entry.bytes.slice(), { status: 200 });
        }
        if (method === 'PUT' && rel === sidecarPath && bumpBareEtagOnce) {
          bumpBareEtagOnce = false;
          const entry = files.get(rel);
          files.set(rel, { ...entry, etag: '"abc-bumped"' });
          assert.equal(headers.get('If-Match'), '"abc"');
          return new Response(null, { status: 412 });
        }
        return null;
      },
    },
    async ({ session, dav }) => {
      // Seed initial remote sidecar with bare ETag "abc" (serialized bare as <D:getetag>abc</D:getetag>).
      const initial = makeBook(bookId, { lastReadAt: 100, text: 'hello' });
      await saveBookWithChapters(initial.meta, initial.chapters);
      await syncCloudLibrary(session);
      dav.files.get(sidecarPath).etag = '"abc"';

      // Edit locally -> must send If-Match: "abc" and retry cleanly when ETag mismatches ("abc-bumped").
      bumpBareEtagOnce = true;
      const updated = makeBook(bookId, { lastReadAt: 200, text: 'hello updated' });
      await saveBookWithChapters(updated.meta, updated.chapters);
      const logStart = dav.log.length;
      await syncCloudLibrary(session);

      const sidecarPuts = dav.log
        .slice(logStart)
        .filter((entry) => entry.method === 'PUT' && entry.rel === sidecarPath);
      assert.equal(sidecarPuts.length, 2);
      assert.equal(sidecarPuts[0].ifMatch, '"abc"', 'bare PROPFIND getetag must produce RFC 9110 quoted If-Match');
      assert.equal(sidecarPuts[1].ifMatch, '"abc-bumped"', 'retry must send updated If-Match');

      // Idle sync with matching bare/quoted ETag must not falsely conflict or re-upload.
      const idleLogStart = dav.log.length;
      await syncCloudLibrary(session);
      const idlePuts = dav.log
        .slice(idleLogStart)
        .filter((entry) => entry.method === 'PUT' && entry.rel === sidecarPath);
      assert.equal(idlePuts.length, 0);
    },
  );
  bareMode = false;

  // 2. Weak ETag (W/"etag1") and missing ETag on an existing sidecar must NEVER send an unconditional PUT.
  for (const mode of ['weak', 'missing']) {
    await withWebSyncEnv(
      `https://dav.test.local/p1-c-${mode}-etag`,
      {
        async beforeRequest({ method, rel, files }) {
          if (method === 'PROPFIND') {
            const responses = [
              `<D:response><D:href>/p1-c-${mode}-etag/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
            ];
            for (const [p, entry] of files.entries()) {
              const etagXml = mode === 'weak' ? '<D:getetag>W/"etag1"</D:getetag>' : '';
              responses.push(
                `<D:response><D:href>/p1-c-${mode}-etag/${p}</D:href><D:propstat><D:prop><D:resourcetype/>${etagXml}<D:getcontentlength>${entry.bytes.byteLength}</D:getcontentlength><D:getlastmodified>${entry.modified}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
              );
            }
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`,
              { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
            );
          }
          if (method === 'GET' && rel === sidecarPath) {
            const entry = files.get(rel);
            if (!entry) return new Response(null, { status: 404 });
            const headers = mode === 'weak' ? { ETag: 'W/"etag1"' } : {};
            return new Response(entry.bytes.slice(), { status: 200, headers });
          }
          return null;
        },
      },
      async ({ session, dav }) => {
        // Seed remote book and pull it cleanly first (idle sync / create works).
        const v1 = makeBook(bookId, { lastReadAt: 100, text: 'remote original' });
        const initialBytes = encodeBookSidecar({
          version: 1,
          book_id: bookId,
          entries: {
            [`b:${bookId}`]: {
              book: bookId,
              revision: 100,
              data: {
                kind: 'book',
                updated: 100,
                meta: JSON.stringify(v1.meta),
                chapters: v1.chapters.map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
              },
            },
          },
          translations: {},
          translation_shards: {},
          tasks: { updatedAt: 0, jobs: [] },
        });
        dav.setFile(sidecarPath, initialBytes);
        await syncCloudLibrary(session);

        // Edit locally and attempt to push update against the weak/missing-ETag remote sidecar.
        const v2 = makeBook(bookId, { lastReadAt: 300, text: 'local overwrite attempt' });
        await saveBookWithChapters(v2.meta, v2.chapters);
        const logStart = dav.log.length;
        await assert.rejects(() => syncCloudLibrary(session), /cloud_conflict/);

        const sidecarPuts = dav.log
          .slice(logStart)
          .filter((entry) => entry.method === 'PUT' && entry.rel === sidecarPath);
        assert.equal(
          sidecarPuts.length,
          0,
          `${mode} ETag on an existing file must NOT send an unconditional PUT`,
        );
        assert.deepEqual(dav.files.get(sidecarPath).bytes, initialBytes);
      },
    );
  }
});

test('connectWebDav falls back to ./api/webdav on CORS failure, caches proxy origin, and maps proxy errors cleanly', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  resetWebDavTransportCache();
  try {
    globalThis.window = {
      location: { protocol: 'https:', origin: 'https://plip.example.org' },
    };

    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      const headers = new Headers(init.headers);
      calls.push({
        url: target,
        method: (init.method ?? 'GET').toUpperCase(),
        proxyMethod: headers.get('x-plip-webdav-method'),
        proxyUrl: headers.get('x-plip-webdav-url'),
        proxyAuth: headers.get('x-plip-webdav-authorization'),
        proxyFlag: headers.get('x-plip-webdav'),
        depth: headers.get('depth'),
      });

      // Simulate browser CORS failure on direct cross-origin requests to Synology NAS
      if (target.startsWith('https://nas.example.com:5006')) {
        throw new TypeError('Failed to fetch');
      }

      if (target === './api/webdav') {
        assert.equal(headers.get('x-plip-webdav'), '1');
        const upstreamMethod = headers.get('x-plip-webdav-method');
        const upstreamUrl = headers.get('x-plip-webdav-url');

        if (upstreamUrl?.startsWith('http://192.168.1.10:5244')) {
          return new Response(JSON.stringify({ code: 'webdav_private_host' }), {
            status: 400,
            headers: { 'X-Plip-Webdav-Error': 'webdav_private_host' },
          });
        }
        if (upstreamUrl?.startsWith('https://badcert.example.com:5006')) {
          return new Response(JSON.stringify({ code: 'upstream_tls_error' }), {
            status: 502,
            headers: { 'X-Plip-Webdav-Error': 'upstream_tls_error' },
          });
        }
        if (upstreamUrl?.startsWith('https://noproxy.example.com:5006')) {
          return new Response('Not found', { status: 404 });
        }
        if (upstreamMethod === 'PROPFIND') {
          return new Response(
            '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/home/Plip/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
            { status: 207, headers: { 'X-Plip-Webdav-Proxy': '1', 'Content-Type': 'application/xml' } },
          );
        }
        if (upstreamMethod === 'PUT') {
          return new Response(null, { status: 201, headers: { 'X-Plip-Webdav-Proxy': '1', ETag: '"p1"' } });
        }
        if (upstreamMethod === 'DELETE') {
          return new Response(null, { status: 204, headers: { 'X-Plip-Webdav-Proxy': '1' } });
        }
      }

      // Simulate CORS failure for all other direct origins too
      throw new TypeError('Failed to fetch');
    };

    const session = await connectWebDav({
      url: 'https://nas.example.com:5006',
      remotePath: '/home/Plip',
      username: 'alice',
      password: 'secret',
    });
    assert.equal(session.url, 'https://nas.example.com:5006/home/Plip');
    assert.equal(session.displayAccount, 'alice@nas.example.com:5006/home/Plip');

    // Only the very first PROPFIND attempted direct fetch; subsequent PUT & DELETE went straight via proxy.
    assert.equal(calls.length, 4);
    assert.equal(calls[0].url, 'https://nas.example.com:5006/home/Plip/');
    assert.equal(calls[0].method, 'PROPFIND');
    assert.equal(calls[1].url, './api/webdav');
    assert.equal(calls[1].proxyMethod, 'PROPFIND');
    assert.equal(calls[1].depth, '0');
    assert.ok(calls[1].proxyAuth?.startsWith('Basic '));
    assert.equal(calls[2].url, './api/webdav');
    assert.equal(calls[2].proxyMethod, 'PUT');
    assert.equal(calls[3].url, './api/webdav');
    assert.equal(calls[3].proxyMethod, 'DELETE');

    // Private host error surfaces cloud_private_host
    await assert.rejects(
      () => connectWebDav({ url: 'http://192.168.1.10:5244/dav', username: 'u', password: 'p' }),
      /cloud_private_host/,
    );

    // TLS error surfaces cloud_tls_error
    await assert.rejects(
      () => connectWebDav({ url: 'https://badcert.example.com:5006', username: 'u', password: 'p' }),
      /cloud_tls_error/,
    );

    // Missing proxy endpoint (404 without proxy headers) surfaces cloud_cors_blocked
    await assert.rejects(
      () => connectWebDav({ url: 'https://noproxy.example.com:5006', username: 'u', password: 'p' }),
      /cloud_cors_blocked/,
    );
  } finally {
    resetWebDavTransportCache();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('web syncCloudLibrary returns true when only desktop task status changes (pending -> done)', async () => {
  const bookId = 'book-task-only-done';
  const sidecarPath = assetPath(await bookSidecarAssetName(bookId));
  const now = Date.now();
  const jobId = `book_audiobook:${bookId}:pack-1`;

  await withWebSyncEnv('https://dav.test.local/task-only-done', {}, async ({ session, dav }) => {
    const book = makeBook(bookId, { lastReadAt: 100 });
    await saveBookWithChapters(book.meta, book.chapters);
    await saveDesktopComputeJobsStore({
      updatedAt: now,
      jobs: [{
        id: jobId,
        kind: 'book_audiobook',
        bookId,
        bookTitle: book.meta.title,
        audiobookPackId: 'pack-1',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      }],
    });
    await syncCloudLibrary(session);

    // Desktop completes the audiobook job in the remote sidecar without modifying book entries.
    const existing = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    dav.setFile(sidecarPath, encodeBookSidecar({
      ...existing,
      tasks: {
        updatedAt: now + 5000,
        jobs: [{
          id: jobId,
          kind: 'book_audiobook',
          bookId,
          bookTitle: book.meta.title,
          audiobookPackId: 'pack-1',
          status: 'done',
          completedBy: 'desktop',
          createdAt: now,
          updatedAt: now + 5000,
        }],
      },
    }));

    const changed = await syncCloudLibrary(session);
    assert.equal(changed, true, 'syncCloudLibrary must report changed=true when task status flips to done');
    const localStore = await getDesktopComputeJobsStore();
    assert.equal(localStore.jobs[0]?.status, 'done');
    // Migrated task must also land in global/plip-jobs-v1.json.
    const jobsFile = JSON.parse(new TextDecoder().decode(dav.files.get(assetPath(JOBS_ASSET)).bytes));
    assert.equal(jobsFile.jobs[0]?.status, 'done');
  });
});

test('ETag skip cache skips HTTP GET for unchanged remote sidecars and re-fetches on edit or remote change', async () => {
  const bookA = 'skip-cache-book-a';
  const bookB = 'skip-cache-book-b';
  const sidecarPathA = assetPath(await bookSidecarAssetName(bookA));
  const sidecarPathB = assetPath(await bookSidecarAssetName(bookB));

  await withWebSyncEnv('https://dav.test.local/etag-skip-cache', {}, async ({ session, dav }) => {
    const a = makeBook(bookA, { lastReadAt: 100, text: 'alpha' });
    const b = makeBook(bookB, { lastReadAt: 100, text: 'beta' });
    await saveBookWithChapters(a.meta, a.chapters);
    await saveBookWithChapters(b.meta, b.chapters);
    await syncCloudLibrary(session);

    // Subsequent idle sync: 0 GETs and 0 PUTs for unchanged book sidecars!
    const idleStart = dav.log.length;
    const idleChanged = await syncCloudLibrary(session);
    assert.equal(idleChanged, false);
    const idleBookGets = dav.log
      .slice(idleStart)
      .filter((entry) => entry.method === 'GET' && (entry.rel === sidecarPathA || entry.rel === sidecarPathB));
    assert.equal(idleBookGets.length, 0, 'unchanged sidecars with matching ETag must NOT be re-downloaded');

    // Editing ONLY book A locally downloads/uploads A while STILL skipping B (0 GETs for B!).
    const a2 = makeBook(bookA, { lastReadAt: 250, text: 'alpha edited' });
    await saveBookWithChapters(a2.meta, a2.chapters);
    const editStart = dav.log.length;
    await syncCloudLibrary(session);
    const editGets = dav.log
      .slice(editStart)
      .filter((entry) => entry.method === 'GET' && (entry.rel === sidecarPathA || entry.rel === sidecarPathB));
    assert.deepEqual(editGets.map((e) => e.rel), [sidecarPathA]);

    // Remote edit to book B (bumped ETag) fetches B while skipping A!
    const remoteB = decodeBookSidecar(dav.files.get(sidecarPathB).bytes);
    const bMeta = { ...JSON.parse(remoteB.entries[`b:${bookB}`].data.meta), lastReadAt: 500 };
    remoteB.entries[`b:${bookB}`] = {
      ...remoteB.entries[`b:${bookB}`],
      revision: 500,
      data: { ...remoteB.entries[`b:${bookB}`].data, updated: 500, meta: JSON.stringify(bMeta) },
    };
    dav.setFile(sidecarPathB, encodeBookSidecar(remoteB));

    const remoteStart = dav.log.length;
    const remoteChanged = await syncCloudLibrary(session);
    assert.equal(remoteChanged, true);
    const remoteGets = dav.log
      .slice(remoteStart)
      .filter((entry) => entry.method === 'GET' && (entry.rel === sidecarPathA || entry.rel === sidecarPathB));
    assert.deepEqual(remoteGets.map((e) => e.rel), [sidecarPathB]);
    assert.equal((await getAllBooks()).find((book) => book.id === bookB)?.lastReadAt, 500);
  });
});

test('jobsOnly sync ONLY touches global/plip-jobs-v1.json, never lists books/, and skips GET when ETag matches', async () => {
  const bookId = 'jobs-only-book';
  const jobsPath = assetPath(JOBS_ASSET);
  const now = Date.now();
  const jobId = `book_translation:${bookId}:zh-CN`;

  await withWebSyncEnv('https://dav.test.local/jobs-only', {}, async ({ session, dav }) => {
    const book = makeBook(bookId, { lastReadAt: 100 });
    await saveBookWithChapters(book.meta, book.chapters);
    await saveDesktopComputeJobsStore({
      updatedAt: now,
      jobs: [{
        id: jobId,
        kind: 'book_translation',
        bookId,
        bookTitle: book.meta.title,
        targetLanguage: 'zh-CN',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      }],
    });
    await syncCloudLibrary(session);
    assert.ok(dav.files.has(jobsPath));

    // Idle jobsOnly sync: HEAD matches baseline.jobsRev -> 0 GETs, 0 PUTs, 0 PROPFINDs!
    const idleStart = dav.log.length;
    const idleChanged = await syncCloudLibrary(session, { jobsOnly: true });
    assert.equal(idleChanged, false);
    const idleOps = dav.log.slice(idleStart);
    assert.ok(idleOps.every((op) => op.rel === jobsPath), `expected only ${jobsPath}, got ${JSON.stringify(idleOps)}`);
    assert.equal(idleOps.some((op) => op.method === 'PROPFIND'), false, 'jobsOnly must never list books/');
    assert.equal(idleOps.some((op) => op.method === 'GET'), false, 'unchanged jobsRev must skip GET');

    // Desktop updates global/plip-jobs-v1.json -> jobsOnly pulls it and dispatches plip:desktop-jobs-changed!
    let jobsEventFired = 0;
    globalThis.window.dispatchEvent = (event) => {
      if (event?.type === 'plip:desktop-jobs-changed') jobsEventFired += 1;
      return true;
    };
    dav.setFile(jobsPath, new TextEncoder().encode(JSON.stringify({
      updatedAt: now + 5000,
      jobs: [{
        id: jobId,
        kind: 'book_translation',
        bookId,
        bookTitle: book.meta.title,
        targetLanguage: 'zh-CN',
        status: 'done',
        completedBy: 'desktop',
        createdAt: now,
        updatedAt: now + 5000,
      }],
    })));

    const pullStart = dav.log.length;
    const pulled = await syncCloudLibrary(session, { jobsOnly: true });
    assert.equal(pulled, true);
    assert.equal(jobsEventFired, 1);
    const pullOps = dav.log.slice(pullStart);
    assert.ok(pullOps.every((op) => op.rel === jobsPath), `jobsOnly must only touch ${jobsPath}`);
    assert.equal(pullOps.some((op) => op.method === 'PROPFIND'), false);
    assert.equal((await getDesktopComputeJobsStore()).jobs[0]?.status, 'done');
  });
});

test('targetBookIds sync ONLY touches books/<hash(target)>/ + global/plip-jobs-v1.json and skips unrelated books', async () => {
  const bookA = 'book_a';
  const bookB = 'book_b';
  const hashA = await bookHash(bookA);
  const hashB = await bookHash(bookB);
  const sidecarPathA = assetPath(await bookSidecarAssetName(bookA));
  const sidecarPathB = assetPath(await bookSidecarAssetName(bookB));
  const jobsPath = assetPath(JOBS_ASSET);

  await withWebSyncEnv('https://dav.test.local/targeted-sync', {}, async ({ session, dav }) => {
    const a = makeBook(bookA, { lastReadAt: 100, text: 'A v1' });
    const b = makeBook(bookB, { lastReadAt: 100, text: 'B v1' });
    await saveBookWithChapters(a.meta, a.chapters);
    await saveBookWithChapters(b.meta, b.chapters);
    await syncCloudLibrary(session);

    // Update book A locally and book B remotely (different ETag on B).
    const a2 = makeBook(bookA, { lastReadAt: 300, text: 'A v2' });
    await saveBookWithChapters(a2.meta, a2.chapters);
    const remoteB = decodeBookSidecar(dav.files.get(sidecarPathB).bytes);
    const bMeta = { ...JSON.parse(remoteB.entries[`b:${bookB}`].data.meta), lastReadAt: 999 };
    remoteB.entries[`b:${bookB}`] = {
      ...remoteB.entries[`b:${bookB}`],
      revision: 999,
      data: { ...remoteB.entries[`b:${bookB}`].data, updated: 999, meta: JSON.stringify(bMeta) },
    };
    dav.setFile(sidecarPathB, encodeBookSidecar(remoteB));

    const start = dav.log.length;
    await syncCloudLibrary(session, { targetBookIds: [bookA] });
    const ops = dav.log.slice(start);

    // Every single HTTP op must stay inside books/<hashA>/ or global/plip-jobs-v1.json!
    for (const op of ops) {
      const allowed =
        op.rel === `books/${hashA}`
        || op.rel.startsWith(`books/${hashA}/`)
        || op.rel === jobsPath
        || op.rel === 'books';
      assert.equal(op.rel === '', false, 'targeted sync must never list root');
      assert.equal(op.rel.includes(hashB), false, 'targeted sync must never touch unrelated book B');
      assert.ok(allowed, `unexpected path touched in targeted sync: ${op.method} ${op.rel}`);
    }
    // Book A uploaded cleanly, book B preserved untouched locally & remotely.
    const finalRemoteA = decodeBookSidecar(dav.files.get(sidecarPathA).bytes);
    assert.equal(JSON.parse(finalRemoteA.entries[`b:${bookA}`].data.meta).lastReadAt, 300);
    const localBooks = await getAllBooks();
    assert.equal(localBooks.length, 2, 'targeted sync must never delete untouched books');
    assert.equal(localBooks.find((book) => book.id === bookB)?.lastReadAt, 100);
  });
});

test('If-Match 412 conflict on global/plip-jobs-v1.json re-fetches, merges both jobs, and retries PUT', async () => {
  const jobsPath = assetPath(JOBS_ASSET);
  const now = Date.now();
  const jobA = {
    id: 'book_translation:book_a:zh-CN',
    kind: 'book_translation',
    bookId: 'book_a',
    bookTitle: 'Book A',
    targetLanguage: 'zh-CN',
    status: 'pending',
    createdAt: now,
    updatedAt: now + 100,
  };
  const jobB = {
    id: 'book_translation:book_b:en',
    kind: 'book_translation',
    bookId: 'book_b',
    bookTitle: 'Book B',
    targetLanguage: 'en',
    status: 'running',
    claimedBy: 'desktop-peer',
    createdAt: now,
    updatedAt: now + 200,
  };

  let injectConflictOnce = true;

  await withWebSyncEnv(
    'https://dav.test.local/jobs-if-match-412',
    {
      async beforeRequest({ method, rel, headers, setFile }) {
        if (injectConflictOnce && method === 'PUT' && rel === jobsPath) {
          injectConflictOnce = false;
          assert.ok(headers.get('If-Match'), 'PUT to existing global jobs file must send If-Match');
          // Concurrent desktop peer wrote jobB first!
          setFile(jobsPath, new TextEncoder().encode(JSON.stringify({
            updatedAt: now + 200,
            jobs: [jobB],
          })));
          return new Response(null, { status: 412 });
        }
        return null;
      },
    },
    async ({ session, dav }) => {
      // Seed initial empty/older remote jobs file so PUT uses If-Match.
      dav.setFile(jobsPath, new TextEncoder().encode(JSON.stringify({
        updatedAt: now,
        jobs: [],
      })));
      await saveDesktopComputeJobsStore({ updatedAt: now + 100, jobs: [jobA] });

      const changed = await syncCloudLibrary(session, { jobsOnly: true });
      assert.equal(changed, true, 'merged remote jobB into local store');
      assert.equal(injectConflictOnce, false);

      const jobsPuts = dav.log.filter((op) => op.method === 'PUT' && op.rel === jobsPath);
      assert.equal(jobsPuts.length, 2, 'must retry PUT after 412 conflict');
      assert.ok(jobsPuts[0].ifMatch);
      assert.ok(jobsPuts[1].ifMatch);
      assert.notEqual(jobsPuts[0].ifMatch, jobsPuts[1].ifMatch);

      const finalRemote = JSON.parse(new TextDecoder().decode(dav.files.get(jobsPath).bytes));
      assert.deepEqual(finalRemote.jobs.map((j) => j.id).sort(), [jobA.id, jobB.id].sort());
      const finalLocal = await getDesktopComputeJobsStore();
      assert.deepEqual(finalLocal.jobs.map((j) => j.id).sort(), [jobA.id, jobB.id].sort());
    },
  );
});

test('web syncCloudLibrary syncs study annotations and mirrors synced glossary into localStorage', async () => {
  const bookId = 'study-glossary-e2e';
  const sidecarPath = assetPath(await bookSidecarAssetName(bookId));

  await withWebSyncEnv('https://dav.test.local/study-glossary-e2e', {}, async ({ session, dav, memIdb, localStorage }) => {
    const book = makeBook(bookId, { lastReadAt: 100 });
    await saveBookWithChapters(book.meta, book.chapters);
    await saveBookStudyPreferences(bookId, {
      displayMode: 'cards',
      source: {
        enabled: true,
        pinyin: true,
        pinyinDensity: 'rare',
        wordTranslations: true,
        difficultWords: true,
        keywords: true,
        grammar: true,
        sentenceAudio: false,
      },
      translation: {
        enabled: false,
        pinyin: true,
        pinyinDensity: 'rare',
        wordTranslations: true,
        difficultWords: true,
        keywords: true,
        grammar: true,
        sentenceAudio: true,
      },
    });
    await saveChapterStudyAnnotations(bookId, 0, 'source:zh-CN', {
      signature: 'sig-e2e',
      version: 2,
      explanationLanguage: '简体中文',
      updatedAt: 1000,
      paragraphs: {
        0: {
          textHash: 'h0',
          difficultWords: [{ term: 'hello', meaning: '你好' }],
          keywords: [],
          grammar: [],
        },
      },
    });
    await saveBookGlossaryKv(bookId, {
      updatedAt: 1000,
      entries: [{ source: 'Dharma', target: '佛法' }],
    });

    await syncCloudLibrary(session);
    const uploaded = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    assert.ok(uploaded.study);
    assert.ok(uploaded.glossary);

    // Fresh Device B syncs and immediately sees study annotations + mirrored localStorage glossary!
    memIdb.resetDbHandle();
    localStorage.clear();
    const idbB = createMemoryIndexedDB();
    globalThis.indexedDB = idbB;
    try {
      await syncCloudLibrary({ ...session, account: 'acct-device-b-study' });
      const bPrefs = await getBookStudyPreferences(bookId);
      assert.equal(bPrefs?.displayMode, 'cards');
      const bStudy = await getChapterStudyAnnotations(bookId, 0, 'source:zh-CN');
      assert.equal(bStudy?.paragraphs[0]?.difficultWords[0]?.term, 'hello');
      const bGlossaryKv = await getBookGlossaryKv(bookId);
      assert.deepEqual(bGlossaryKv?.entries, [{ source: 'Dharma', target: '佛法' }]);
      assert.deepEqual(loadBookGlossary(bookId), [{ source: 'Dharma', target: '佛法' }]);

      // Clearing localStorage and calling hydrateBookGlossary restores from KV
      localStorage.clear();
      assert.deepEqual(loadBookGlossary(bookId), []);
      const hydrated = await hydrateBookGlossary(bookId);
      assert.deepEqual(hydrated, [{ source: 'Dharma', target: '佛法' }]);
      assert.deepEqual(loadBookGlossary(bookId), [{ source: 'Dharma', target: '佛法' }]);

      // Legacy localStorage glossary migrates into KV when KV is empty
      const legacyBookId = 'legacy-ls-glossary-book';
      localStorage.setItem(
        `plip.translation.glossary.v1:${legacyBookId}`,
        JSON.stringify([{ source: 'Karma', target: '业力' }]),
      );
      const migrated = await hydrateBookGlossary(legacyBookId);
      assert.deepEqual(migrated, [{ source: 'Karma', target: '业力' }]);
      const migratedKv = await getBookGlossaryKv(legacyBookId);
      assert.deepEqual(migratedKv?.entries, [{ source: 'Karma', target: '业力' }]);

      // saveBookGlossary writes localStorage synchronously and persists to KV
      saveBookGlossary(bookId, [{ source: 'Nirvana', target: '涅槃' }]);
      assert.deepEqual(loadBookGlossary(bookId), [{ source: 'Nirvana', target: '涅槃' }]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual((await getBookGlossaryKv(bookId))?.entries, [{ source: 'Nirvana', target: '涅槃' }]);

      // Deleting the book cleans up study, glossary KV, and localStorage mirror
      await deleteBook(bookId);
      assert.equal(await getBookStudyPreferences(bookId), undefined);
      assert.equal(await getChapterStudyAnnotations(bookId, 0, 'source:zh-CN'), undefined);
      assert.equal(await getBookGlossaryKv(bookId), undefined);
      assert.deepEqual(loadBookGlossary(bookId), []);
    } finally {
      idbB.resetDbHandle();
    }
  });
});

test('ETag skip cache handles remote book deletion (tombstone and absent sidecar) properly', async () => {
  const bookId = 'remote-deleted-book';
  const sidecarPath = assetPath(await bookSidecarAssetName(bookId));

  await withWebSyncEnv('https://dav.test.local/etag-remote-delete', {}, async ({ session, dav }) => {
    const book = makeBook(bookId, { lastReadAt: 100 });
    await saveBookWithChapters(book.meta, book.chapters);
    await syncCloudLibrary(session);

    // Confirm idle sync skips GET.
    const idleStart = dav.log.length;
    await syncCloudLibrary(session);
    assert.equal(
      dav.log.slice(idleStart).filter((e) => e.method === 'GET' && e.rel === sidecarPath).length,
      0,
    );

    // Another device deletes the book by writing a tombstone sidecar (ETag bumps) -> must pull & delete locally!
    const existing = decodeBookSidecar(dav.files.get(sidecarPath).bytes);
    dav.setFile(sidecarPath, encodeBookSidecar({
      ...existing,
      entries: {
        [`b:${bookId}`]: { book: bookId, revision: Date.now() + 5000, data: null },
      },
    }));
    const changed = await syncCloudLibrary(session);
    assert.equal(changed, true);
    assert.equal((await getAllBooks()).length, 0);

    // Re-import book with a newer timestamp, sync, then remove the remote sidecar file completely -> must NOT be skipped!
    const freshBook = makeBook(bookId, { lastReadAt: Date.now() + 10_000 });
    await saveBookWithChapters(freshBook.meta, freshBook.chapters);
    await syncCloudLibrary(session);
    assert.equal((await getAllBooks()).length, 1);
    assert.ok(dav.files.has(sidecarPath));
    dav.files.delete(sidecarPath);
    const absentStart = dav.log.length;
    await syncCloudLibrary(session);
    const absentPuts = dav.log.slice(absentStart).filter((e) => e.method === 'PUT' && e.rel === sidecarPath);
    assert.equal(absentPuts.length, 1, 'absent remote sidecar must NOT be treated as unchanged');
  });
});
