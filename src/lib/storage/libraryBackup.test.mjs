import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, zipSync } from 'fflate';
import {
  PLIP_BACKUP_FORMAT,
  buildBackupFileName,
  exportLibraryBackup,
  packLibraryBackupZip,
  restoreLibraryBackup,
  unpackLibraryBackupZip,
} from './libraryBackup.ts';
import {
  deleteBook,
  getAllAnnotations,
  getAllBookmarks,
  getAllBooks,
  getAllChaptersForBook,
  getAnnotationsForBook,
  getBook,
  getBookStudyPreferences,
  getBookmarksForBook,
  getChapterStudyAnnotations,
  getDefaultStudyPreferences,
  getOriginalBookFile,
  getOriginalPdf,
  getStoredMediaFile,
  putStoredMediaFile,
  readWebSyncLibrary,
  replaceBookChapters,
  saveAnnotation,
  saveBookStudyPreferences,
  saveBookWithChapters,
  saveBookmark,
  saveChapterStudyAnnotations,
  saveCollection,
  saveDefaultStudyPreferences,
  saveOriginalBookFile,
  saveOriginalPdf,
} from './db.ts';
import { installMemoryIndexedDB } from './testMemoryIndexedDb.mjs';

function makeBook(id, overrides = {}) {
  const totalChapters = overrides.totalChapters ?? 1;
  return {
    id,
    title: overrides.title ?? `Book ${id}`,
    author: overrides.author ?? 'Author',
    format: overrides.format ?? 'epub',
    fileName: overrides.fileName ?? `${id}.${overrides.format ?? 'epub'}`,
    fileSize: overrides.fileSize ?? 4096,
    coverTheme: 'classic',
    totalChapters,
    totalChars: overrides.totalChars ?? totalChapters * 100,
    toc: Array.from({ length: totalChapters }, (_, index) => ({
      index,
      title: `Chapter ${index + 1}`,
      level: 0,
      charCount: 100,
    })),
    group: '默认书架',
    addedAt: 1735000000000,
    lastReadAt: 1735000001000,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 0 },
    readingSeconds: 0,
    finished: false,
    ...overrides,
  };
}

function makeChapters(bookId, count, textPrefix = 'Body') {
  return Array.from({ length: count }, (_, index) => ({
    id: `${bookId}:${index}`,
    bookId,
    index,
    title: `Chapter ${index + 1}`,
    level: 0,
    charCount: 20,
    blocks: [{ type: 'paragraph', text: `${textPrefix} chapter ${index + 1}` }],
  }));
}

function makeAnnotation(id, bookId) {
  return {
    id,
    bookId,
    chapterIndex: 0,
    chapterTitle: 'Chapter 1',
    blockIndex: 0,
    startOffset: 0,
    endOffset: 4,
    quote: `Quote from ${bookId}`,
    style: 'highlight',
    color: 'amber',
    thoughts: [],
    createdAt: 1735000001000,
    updatedAt: 1735000001000,
  };
}

function makeBookmark(id, bookId) {
  return {
    id,
    bookId,
    chapterIndex: 0,
    chapterTitle: 'Chapter 1',
    blockIndex: 0,
    excerpt: `Excerpt from ${bookId}`,
    createdAt: 1735000001000,
  };
}

// ---------------------------------------------------------------------------
// Archive pack/unpack tests
// ---------------------------------------------------------------------------

test('packLibraryBackupZip & unpackLibraryBackupZip roundtrips full library archive', () => {
  const sampleFontBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const samplePdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  const sampleEpubBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x11, 0x22]);

  const manifest = {
    format: PLIP_BACKUP_FORMAT,
    version: 1,
    exportedAt: 1735000000000,
    includeOriginals: true,
    counts: {
      books: 1,
      annotations: 1,
      bookmarks: 1,
      collections: 0,
      customFonts: 1,
      originals: 2,
    },
  };

  const library = {
    books: [
      {
        id: 'book-1',
        title: 'Test Book',
        author: 'Alice',
        format: 'epub',
        cover: '',
        coverColor: '#336699',
        addedAt: 1735000000000,
        lastReadAt: 1735000001000,
        totalChapters: 1,
        wordCount: 1200,
        size: 4096,
        progress: { chapterIndex: 0, scrollRatio: 0.5, percent: 50, updatedAt: 1735000001000 },
      },
    ],
    collections: [],
    annotations: [
      {
        id: 'ann-1',
        bookId: 'book-1',
        chapterIndex: 0,
        blockIndex: 0,
        startOffset: 0,
        endOffset: 5,
        quote: 'Hello',
        note: 'Greeting',
        color: 'yellow',
        createdAt: 1735000001000,
        updatedAt: 1735000001000,
      },
    ],
    bookmarks: [
      {
        id: 'bm-1',
        bookId: 'book-1',
        chapterIndex: 0,
        chapterTitle: 'Chapter 1',
        scrollRatio: 0.25,
        excerpt: 'Hello world',
        createdAt: 1735000001000,
      },
    ],
    readerSettings: {
      theme: 'light',
      fontFamily: 'system',
      fontSize: 18,
      lineHeight: 1.75,
      paragraphSpacing: 16,
      pageWidth: 720,
      textAlign: 'left',
      textIndent: false,
      pageMode: 'scroll',
      columns: 1,
    },
    ttsSettings: {
      engine: 'edge',
      edgeVoice: 'zh-CN-XiaoxiaoNeural',
      localVoice: 'gentle-female',
      rate: 1,
      pitch: 1,
      autoNextChapter: true,
    },
  };

  const zipBytes = packLibraryBackupZip({
    manifest,
    library,
    chaptersByBookId: {
      'book-1': [
        {
          id: 'book-1::ch::0',
          bookId: 'book-1',
          index: 0,
          title: 'Chapter 1',
          blocks: [{ id: 'b0', type: 'paragraph', text: 'Hello world' }],
        },
      ],
    },
    originals: [
      { bookId: 'book-1', ext: 'pdf', isPdf: true, bytes: samplePdfBytes },
      { bookId: 'book-1', ext: 'epub', isPdf: false, bytes: sampleEpubBytes },
    ],
    fonts: [
      {
        id: 'font-1',
        name: 'LXGW WenKai',
        fileName: 'LXGWWenKai.ttf',
        family: 'PlipCustom_font_1',
        size: sampleFontBytes.byteLength,
        addedAt: 1735000000000,
        data: sampleFontBytes.buffer,
      },
    ],
  });

  const unpacked = unpackLibraryBackupZip(zipBytes);
  assert.equal(unpacked.manifest.format, PLIP_BACKUP_FORMAT);
  assert.equal(unpacked.library.books.length, 1);
  assert.equal(unpacked.library.books[0].title, 'Test Book');
  assert.equal(unpacked.library.annotations.length, 1);
  assert.equal(unpacked.library.bookmarks.length, 1);
  assert.equal(unpacked.chaptersByBookId.get('book-1')?.[0].blocks[0].text, 'Hello world');
  assert.equal(unpacked.originals.length, 2);
  assert.deepEqual(
    Array.from(unpacked.originals.find((o) => o.isPdf)?.bytes ?? []),
    Array.from(samplePdfBytes),
  );
  assert.equal(unpacked.fonts.length, 1);
  assert.equal(unpacked.fonts[0].name, 'LXGW WenKai');
  assert.deepEqual(Array.from(new Uint8Array(unpacked.fonts[0].data)), Array.from(sampleFontBytes));
});

test('unpackLibraryBackupZip rejects invalid archives', () => {
  assert.throws(
    () => unpackLibraryBackupZip(new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    /INVALID_BACKUP_ARCHIVE/,
  );
});

test('buildBackupFileName formats deterministic zip name', () => {
  const name = buildBackupFileName(new Date(2026, 4, 9, 8, 7));
  assert.equal(name, 'plip-backup-2026-05-09_0807.zip');
});

// ---------------------------------------------------------------------------
// P0-3: Private books excluded by default, opt-in + authorization gated
// ---------------------------------------------------------------------------

test('P0-3: exportLibraryBackup excludes private books and dependent data by default, and includes them when includePrivate is true', async () => {
  const env = installMemoryIndexedDB();
  try {
    const publicBook = makeBook('pub-1', { title: 'Public Book', totalChapters: 1 });
    const privateBook = makeBook('priv-1', { title: 'Secret Diary', isPrivate: true, totalChapters: 2 });

    await saveBookWithChapters(publicBook, makeChapters('pub-1', 1, 'Public text'));
    await saveBookWithChapters(privateBook, makeChapters('priv-1', 2, 'Secret text'));
    await saveOriginalBookFile('pub-1', 'epub', new Blob([new Uint8Array([1, 2, 3])]));
    await saveOriginalBookFile('priv-1', 'epub', new Blob([new Uint8Array([9, 8, 7])]));
    await saveAnnotation(makeAnnotation('ann-pub', 'pub-1'));
    await saveAnnotation(makeAnnotation('ann-priv', 'priv-1'));
    await saveBookmark(makeBookmark('bm-pub', 'pub-1'));
    await saveBookmark(makeBookmark('bm-priv', 'priv-1'));
    await saveCollection({
      id: 'col-1',
      title: 'Mixed Collection',
      source: 'manual',
      itemCount: 2,
      addedAt: 1735000000000,
      updatedAt: 1735000000000,
      // Optional bookIds field if present on legacy/external collection entries
      bookIds: ['pub-1', 'priv-1'],
    });

    // 1. Default export (includePrivate omitted, includeOriginals: false)
    const defaultNoOrig = await exportLibraryBackup({ includeOriginals: false });
    assert.equal(defaultNoOrig.manifest.includePrivate, false);
    assert.equal(defaultNoOrig.manifest.counts.books, 1);
    assert.equal(defaultNoOrig.manifest.counts.annotations, 1);
    assert.equal(defaultNoOrig.manifest.counts.bookmarks, 1);
    assert.equal(defaultNoOrig.manifest.counts.originals, 0);

    const unpackedDefaultNoOrig = unpackLibraryBackupZip(new Uint8Array(await defaultNoOrig.blob.arrayBuffer()));
    assert.deepEqual(unpackedDefaultNoOrig.library.books.map((b) => b.id), ['pub-1']);
    assert.equal(unpackedDefaultNoOrig.chaptersByBookId.has('pub-1'), true);
    assert.equal(unpackedDefaultNoOrig.chaptersByBookId.has('priv-1'), false);
    assert.deepEqual(unpackedDefaultNoOrig.library.annotations.map((a) => a.id), ['ann-pub']);
    assert.deepEqual(unpackedDefaultNoOrig.library.bookmarks.map((b) => b.id), ['bm-pub']);
    assert.deepEqual(unpackedDefaultNoOrig.library.collections[0].bookIds, ['pub-1']);

    // 2. Default export with originals enabled still excludes private original
    const defaultWithOrig = await exportLibraryBackup({ includeOriginals: true });
    assert.equal(defaultWithOrig.manifest.includePrivate, false);
    assert.equal(defaultWithOrig.manifest.counts.books, 1);
    assert.equal(defaultWithOrig.manifest.counts.originals, 1);
    const unpackedDefaultWithOrig = unpackLibraryBackupZip(new Uint8Array(await defaultWithOrig.blob.arrayBuffer()));
    assert.deepEqual(unpackedDefaultWithOrig.originals.map((o) => o.bookId), ['pub-1']);

    // 3. Private export rejected when authorization callback declines
    await assert.rejects(
      () => exportLibraryBackup({ includePrivate: true, authorizePrivate: async () => false }),
      /PRIVATE_BACKUP_AUTH_CANCELLED/,
    );

    // 4. Opt-in export with includePrivate: true & approved authorization includes everything
    const withPrivate = await exportLibraryBackup({
      includeOriginals: true,
      includePrivate: true,
      authorizePrivate: async () => true,
    });
    assert.equal(withPrivate.manifest.includePrivate, true);
    assert.equal(withPrivate.manifest.counts.books, 2);
    assert.equal(withPrivate.manifest.counts.annotations, 2);
    assert.equal(withPrivate.manifest.counts.bookmarks, 2);
    assert.equal(withPrivate.manifest.counts.originals, 2);

    const unpackedPrivate = unpackLibraryBackupZip(new Uint8Array(await withPrivate.blob.arrayBuffer()));
    assert.deepEqual(unpackedPrivate.library.books.map((b) => b.id).sort(), ['priv-1', 'pub-1']);
    assert.equal(unpackedPrivate.chaptersByBookId.get('priv-1')?.length, 2);
    assert.deepEqual(unpackedPrivate.library.annotations.map((a) => a.id).sort(), ['ann-priv', 'ann-pub']);
    assert.deepEqual(unpackedPrivate.library.bookmarks.map((b) => b.id).sort(), ['bm-priv', 'bm-pub']);
    assert.deepEqual(unpackedPrivate.originals.map((o) => o.bookId).sort(), ['priv-1', 'pub-1']);
    assert.deepEqual(unpackedPrivate.library.collections[0].bookIds, ['pub-1', 'priv-1']);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P0-4: Export error propagation, incomplete backup rejection, stale chapter
// cleanup, conflict strategy, and rollback on failure
// ---------------------------------------------------------------------------

test('P0-4: exportLibraryBackup fails instead of silently exporting 0 chapters when chapter store fails or is incomplete', async () => {
  const env = installMemoryIndexedDB();
  try {
    const book = makeBook('epub-export-check', { totalChapters: 2 });
    await saveBookWithChapters(book, makeChapters(book.id, 2));

    // Inject chapter read error -> export MUST throw, not swallow to [].
    env.harness.setFailureHook((op, storeName) => {
      if (storeName === 'chapters' && op === 'index.getAll') {
        return new Error('Simulated IDB chapter read failure');
      }
      return null;
    });
    await assert.rejects(() => exportLibraryBackup({ includeOriginals: false }), /Simulated IDB chapter read failure/);

    // Clear hook, corrupt local chapter store by removing chapters directly -> export MUST reject.
    env.harness.setFailureHook(null);
    env.harness.getStoreRecords('plip-db', 'chapters').clear();
    // Reset connection so chapter cache is cleared as well.
    await deleteBook('non-existent-to-keep-db');
    // Directly save broken meta with 0 chapters in store to simulate pre-existing corruption.
    env.harness.getStoreRecords('plip-db', 'books').set(book.id, book);
    env.harness.getStoreRecords('plip-db', 'chapters').clear();
    // Force cache invalidation by triggering versionchange on existing handle.
    const savedBooks = new Map(env.harness.getStoreRecords('plip-db', 'books'));
    env.harness.reset();
    // Re-open clean DB and inject broken book row only.
    await getAllBooks();
    for (const [k, v] of savedBooks.entries()) {
      env.harness.getStoreRecords('plip-db', 'books').set(k, v);
    }

    await assert.rejects(() => exportLibraryBackup({ includeOriginals: false }), /INCOMPLETE_BOOK_CHAPTERS/);
  } finally {
    env.restore();
  }
});

test('P0-4: incomplete EPUB backup (chapters stripped, no original) is rejected and leaves no 0-chapter broken book', async () => {
  const env = installMemoryIndexedDB();
  try {
    const book = makeBook('epub-stripped', { totalChapters: 2 });
    await saveBookWithChapters(book, makeChapters(book.id, 2));
    await saveAnnotation(makeAnnotation('ann-stripped', book.id));
    await saveBookmark(makeBookmark('bm-stripped', book.id));

    const exported = await exportLibraryBackup({ includeOriginals: false });
    const rawZip = new Uint8Array(await exported.blob.arrayBuffer());
    const entries = unzipSync(rawZip);
    // Strip all chapter files from the archive.
    for (const key of Object.keys(entries)) {
      if (key.startsWith('chapters/')) delete entries[key];
    }
    const strippedZip = zipSync(entries);

    // Restore into a fresh empty library.
    env.harness.reset();

    const result = await restoreLibraryBackup(strippedZip);
    assert.equal(result.booksRestored, 0);
    assert.equal(result.booksSkipped, 1);
    assert.deepEqual(result.skippedBookIds, [book.id]);
    assert.equal(result.annotationsRestored, 0);
    assert.equal(result.bookmarksRestored, 0);
    assert.ok((result.errors?.length ?? 0) > 0);

    // Verify no broken 0-chapter book or dangling notes exist in storage.
    assert.deepEqual(await getAllBooks(), []);
    assert.deepEqual(await getAllChaptersForBook(book.id), []);
    assert.deepEqual(await getAllAnnotations(), []);
    assert.deepEqual(await getBookmarksForBook(book.id), []);

    // Verify cloud sync read succeeds without throwing incomplete_cloud_library.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.entries.size, 0);
  } finally {
    env.restore();
  }
});

test('P0-4: restore validates chapter bookId ownership and required original resources for PDF and originalAsset books', async () => {
  const env = installMemoryIndexedDB();
  try {
    const manifest = {
      format: PLIP_BACKUP_FORMAT,
      version: 1,
      exportedAt: 1735000000000,
      includeOriginals: true,
      counts: { books: 5, annotations: 0, bookmarks: 0, collections: 0, customFonts: 0, originals: 2 },
    };

    const badOwnerBook = makeBook('bad-owner', { totalChapters: 1 });
    const pdfMissingOrig = makeBook('pdf-missing', { format: 'pdf', totalChapters: 2 });
    const pdfWithOrig = makeBook('pdf-ok', { format: 'pdf', totalChapters: 2 });
    const epubOrigMissing = makeBook('epub-orig-missing', {
      format: 'epub',
      totalChapters: 3,
      originalAsset: 'plip-file-v2-missing.epub',
    });
    const epubOrigOk = makeBook('epub-orig-ok', {
      format: 'epub',
      totalChapters: 3,
      originalAsset: 'plip-file-v2-ok.epub',
    });

    const zipBytes = packLibraryBackupZip({
      manifest,
      library: {
        books: [badOwnerBook, pdfMissingOrig, pdfWithOrig, epubOrigMissing, epubOrigOk],
        collections: [],
        annotations: [],
        bookmarks: [],
        readerSettings: {},
        ttsSettings: {},
      },
      chaptersByBookId: {
        // Chapter has mismatched bookId!
        'bad-owner': [
          {
            id: 'other:0',
            bookId: 'some-other-book',
            index: 0,
            title: 'Ch 1',
            level: 0,
            charCount: 10,
            blocks: [{ type: 'paragraph', text: 'wrong owner' }],
          },
        ],
      },
      originals: [
        { bookId: 'pdf-ok', ext: 'pdf', isPdf: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
        { bookId: 'epub-orig-ok', ext: 'epub', isPdf: false, bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) },
      ],
    });

    const result = await restoreLibraryBackup(zipBytes);
    assert.equal(result.booksRestored, 2);
    assert.equal(result.booksSkipped, 3);
    assert.deepEqual(result.skippedBookIds?.sort(), ['bad-owner', 'epub-orig-missing', 'pdf-missing']);
    assert.equal(result.originalsRestored, 2);

    const books = await getAllBooks();
    assert.deepEqual(books.map((b) => b.id).sort(), ['epub-orig-ok', 'pdf-ok']);
    assert.equal((await getOriginalPdf('pdf-ok'))?.size, 4);
    assert.equal((await getOriginalBookFile('epub-orig-ok'))?.blob.size, 4);

    // Sync library read passes cleanly for valid original-only books.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.entries.has('b:pdf-ok'), true);
    assert.equal(syncSnapshot.entries.has('b:epub-orig-ok'), true);
  } finally {
    env.restore();
  }
});

test('P0-4: overwriting an existing 2-chapter book with a 1-chapter backup removes stale chapter #2 and passes sync check', async () => {
  const env = installMemoryIndexedDB();
  try {
    // 1. Export a 1-chapter backup of book-same.
    const bookV1 = makeBook('book-same', { title: 'Edition 1', totalChapters: 1 });
    await saveBookWithChapters(bookV1, makeChapters('book-same', 1, 'V1'));
    const backupV1 = await exportLibraryBackup({ includeOriginals: false });
    const backupV1Bytes = new Uint8Array(await backupV1.blob.arrayBuffer());

    // 2. Replace local DB with a 2-chapter version of the same book ID.
    const bookV2 = makeBook('book-same', { title: 'Edition 2', totalChapters: 2 });
    await saveBookWithChapters(bookV2, makeChapters('book-same', 2, 'V2'));
    assert.equal((await getAllChaptersForBook('book-same')).length, 2);

    // 3. Restore the 1-chapter backup over the 2-chapter local book.
    const result = await restoreLibraryBackup(backupV1Bytes);
    assert.equal(result.booksRestored, 1);
    assert.equal(result.booksSkipped, 0);

    const books = await getAllBooks();
    assert.equal(books.length, 1);
    assert.equal(books[0].title, 'Edition 1');
    assert.equal(books[0].totalChapters, 1);

    const persistedChapters = await getAllChaptersForBook('book-same');
    assert.equal(persistedChapters.length, 1);
    assert.equal(persistedChapters[0].index, 0);
    assert.equal(persistedChapters[0].blocks[0].text, 'V1 chapter 1');

    // 4. Subsequent cloud sync library read passes completeness checks.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    const syncBook = syncSnapshot.entries.get('b:book-same');
    assert.equal(syncBook?.kind, 'book');
    assert.equal(syncBook?.chapters.length, 1);
  } finally {
    env.restore();
  }
});

test('P0-4: conflictStrategy skip preserves existing book unchanged', async () => {
  const env = installMemoryIndexedDB();
  try {
    // Build a 1-chapter backup with an annotation.
    const backupBook = makeBook('book-conflict', { title: 'Old Backup', totalChapters: 1 });
    await saveBookWithChapters(backupBook, makeChapters('book-conflict', 1, 'Old'));
    await saveAnnotation(makeAnnotation('ann-old', 'book-conflict'));
    const backup = await exportLibraryBackup({ includeOriginals: false });
    const backupBytes = new Uint8Array(await backup.blob.arrayBuffer());

    // Reset and seed local shelf with a newer 2-chapter book of the same ID.
    env.harness.reset();
    const localBook = makeBook('book-conflict', { title: 'Local Newer', totalChapters: 2 });
    await saveBookWithChapters(localBook, makeChapters('book-conflict', 2, 'Local'));

    const result = await restoreLibraryBackup(backupBytes, { conflictStrategy: 'skip' });
    assert.equal(result.booksRestored, 0);
    assert.equal(result.booksSkipped, 1);
    assert.deepEqual(result.skippedBookIds, ['book-conflict']);
    assert.equal(result.annotationsRestored, 0);

    const books = await getAllBooks();
    assert.equal(books[0].title, 'Local Newer');
    assert.equal(books[0].totalChapters, 2);
    assert.equal((await getAllChaptersForBook('book-conflict')).length, 2);
    assert.deepEqual(await getAllAnnotations(), []);
  } finally {
    env.restore();
  }
});

test('P0-4: failed replacement rolls back and preserves original book (atomic tx abort & multi-step write failure)', async () => {
  const env = installMemoryIndexedDB();
  try {
    // Prepare replacement backup (1 chapter + extra PDF original to exercise multi-step write).
    const replacementBook = makeBook('book-rb', { title: 'Replacement v1', totalChapters: 1 });
    const replacementZip = packLibraryBackupZip({
      manifest: {
        format: PLIP_BACKUP_FORMAT,
        version: 1,
        exportedAt: 1735000000000,
        includeOriginals: true,
        counts: { books: 1, annotations: 1, bookmarks: 0, collections: 0, customFonts: 0, originals: 2 },
      },
      library: {
        books: [replacementBook],
        collections: [],
        annotations: [makeAnnotation('ann-replacement', 'book-rb')],
        bookmarks: [],
        readerSettings: {},
        ttsSettings: {},
      },
      chaptersByBookId: {
        'book-rb': makeChapters('book-rb', 1, 'Replacement'),
      },
      originals: [
        { bookId: 'book-rb', ext: 'epub', isPdf: false, bytes: new Uint8Array([9, 9, 9]) },
        { bookId: 'book-rb', ext: 'pdf', isPdf: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
      ],
    });

    // Seed original 2-chapter book with its own EPUB original.
    const originalBook = makeBook('book-rb', { title: 'Original v2', totalChapters: 2 });
    await saveBookWithChapters(originalBook, makeChapters('book-rb', 2, 'Original'));
    await saveOriginalBookFile('book-rb', 'epub', new Blob([new Uint8Array([1, 2, 3, 4])]));

    // Case A: Fail inside single-tx chapter write -> IDB aborts transaction and preserves original.
    let failChapterOnce = true;
    env.harness.setFailureHook((op, storeName) => {
      if (failChapterOnce && storeName === 'chapters' && op === 'put') {
        failChapterOnce = false;
        return new Error('Simulated chapter write failure');
      }
      return null;
    });

    const resultA = await restoreLibraryBackup(replacementZip);
    env.harness.setFailureHook(null);
    assert.equal(resultA.booksRestored, 0);
    assert.equal(resultA.booksSkipped, 1);
    assert.equal(resultA.annotationsRestored, 0);
    assert.equal((await getAllBooks())[0].title, 'Original v2');
    assert.equal((await getAllChaptersForBook('book-rb')).length, 2);
    assert.deepEqual(
      Array.from(new Uint8Array(await (await getOriginalBookFile('book-rb')).blob.arrayBuffer())),
      [1, 2, 3, 4],
    );

    // Case B: saveBookWithChapters succeeds, then secondary original PDF write fails -> explicit rollback restores original!
    let failSecondaryPdfOnce = true;
    env.harness.setFailureHook((op, storeName) => {
      if (failSecondaryPdfOnce && storeName === 'original_pdfs' && op === 'put') {
        failSecondaryPdfOnce = false;
        return new Error('Simulated secondary PDF write failure');
      }
      return null;
    });

    const resultB = await restoreLibraryBackup(replacementZip);
    env.harness.setFailureHook(null);
    assert.equal(resultB.booksRestored, 0);
    assert.equal(resultB.booksSkipped, 1);
    assert.equal(resultB.annotationsRestored, 0);

    const booksAfter = await getAllBooks();
    assert.equal(booksAfter.length, 1);
    assert.equal(booksAfter[0].title, 'Original v2');
    assert.equal(booksAfter[0].totalChapters, 2);

    const chaptersAfter = await getAllChaptersForBook('book-rb');
    assert.equal(chaptersAfter.length, 2);
    assert.equal(chaptersAfter[0].blocks[0].text, 'Original chapter 1');
    assert.equal(chaptersAfter[1].blocks[0].text, 'Original chapter 2');

    const origAfter = await getOriginalBookFile('book-rb');
    assert.deepEqual(Array.from(new Uint8Array(await origAfter.blob.arrayBuffer())), [1, 2, 3, 4]);

    // Sync read still passes cleanly after rollback.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.entries.get('b:book-rb')?.chapters.length, 2);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P1-3: Web deleteIndexedBook cleans book_study_v1 keys
// ---------------------------------------------------------------------------

test('P1-3: deleteBook cleans book_study_v1 preferences and chapter study annotations while preserving other books and defaults', async () => {
  const env = installMemoryIndexedDB();
  try {
    const book1 = makeBook('book-1', { totalChapters: 2 });
    const book10 = makeBook('book-10', { totalChapters: 1 });
    await saveBookWithChapters(book1, makeChapters('book-1', 2));
    await saveBookWithChapters(book10, makeChapters('book-10', 1));

    const defaultPrefs = { enabled: true, pinyinScope: 'uncommon', displayStyle: 'inline' };
    const book1Prefs = { enabled: true, pinyinScope: 'all', displayStyle: 'card' };
    const book10Prefs = { enabled: false, pinyinScope: 'uncommon', displayStyle: 'inline' };

    await saveDefaultStudyPreferences(defaultPrefs);
    await saveBookStudyPreferences('book-1', book1Prefs);
    await saveBookStudyPreferences('book-10', book10Prefs);
    await saveChapterStudyAnnotations('book-1', 0, 'original', { blocks: [{ id: 's1' }] });
    await saveChapterStudyAnnotations('book-1', 1, 'translation:zh-CN', { blocks: [{ id: 's2' }] });
    await saveChapterStudyAnnotations('book-10', 0, 'original', { blocks: [{ id: 's10' }] });

    await deleteBook('book-1');

    // Deleted book's study preferences and chapter study annotations are gone.
    assert.equal(await getBookStudyPreferences('book-1'), undefined);
    assert.equal(await getChapterStudyAnnotations('book-1', 0, 'original'), undefined);
    assert.equal(await getChapterStudyAnnotations('book-1', 1, 'translation:zh-CN'), undefined);

    // Other book (including prefix-similar ID) and global defaults remain untouched.
    assert.deepEqual(await getBookStudyPreferences('book-10'), book10Prefs);
    assert.deepEqual(await getChapterStudyAnnotations('book-10', 0, 'original'), { blocks: [{ id: 's10' }] });
    assert.deepEqual(await getDefaultStudyPreferences(), defaultPrefs);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P0-3 (Recheck): Restoring an older public backup preserves local isPrivate
// ---------------------------------------------------------------------------

test('P0-3: restoring an older public backup over a currently private book preserves isPrivate and keeps new private annotations out of default backup and sync', async () => {
  const env = installMemoryIndexedDB();
  try {
    // 1. Create a public book and take a public backup.
    const bookId = 'book-turned-private';
    const publicBook = makeBook(bookId, { title: 'Public Edition', totalChapters: 1 });
    await saveBookWithChapters(publicBook, makeChapters(bookId, 1, 'Public'));
    await saveAnnotation(makeAnnotation('ann-public-old', bookId));

    const oldPublicBackup = await exportLibraryBackup({ includeOriginals: false });
    const oldBackupBytes = new Uint8Array(await oldPublicBackup.blob.arrayBuffer());

    // 2. Move the book to Private Shelf (with optional privateAt metadata) and add a new private annotation.
    const privateMarked = {
      ...(await getBook(bookId)),
      isPrivate: true,
      privateAt: 1735000099999,
    };
    await saveBookWithChapters(privateMarked, makeChapters(bookId, 1, 'Private Edited'));
    await saveAnnotation(makeAnnotation('ann-private-new', bookId));

    // 3. Restore the older public backup using default 'replace' strategy.
    const restoreRes = await restoreLibraryBackup(oldBackupBytes);
    assert.equal(restoreRes.booksRestored, 1);
    assert.equal(restoreRes.booksSkipped, 0);
    assert.ok(
      restoreRes.warnings?.some((w) => w === `PRIVACY_STATUS_PRESERVED:${bookId}`),
      `expected PRIVACY_STATUS_PRESERVED warning, got: ${JSON.stringify(restoreRes.warnings)}`,
    );

    // Book remains strictly private (and keeps privateAt).
    const restoredBook = await getBook(bookId);
    assert.equal(restoredBook?.isPrivate, true);
    assert.equal(restoredBook?.privateAt, 1735000099999);

    // Both old and newly added private annotations remain stored locally on the private book.
    const allAnnos = await getAllAnnotations();
    assert.ok(allAnnos.some((a) => a.id === 'ann-private-new'));

    // 4. Subsequent default backup MUST exclude the book and all its annotations!
    const nextDefaultBackup = await exportLibraryBackup({ includeOriginals: false });
    assert.equal(nextDefaultBackup.manifest.counts.books, 0);
    assert.equal(nextDefaultBackup.manifest.counts.annotations, 0);

    // 5. Subsequent cloud sync read MUST exclude both the book and the new private annotation!
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.privateBooks.has(bookId), true);
    assert.equal(syncSnapshot.entries.has(`b:${bookId}`), false);
    assert.equal(syncSnapshot.entries.has('a:ann-private-new'), false);
    assert.equal(syncSnapshot.entries.size, 0);

    // 6. Explicit allowDowngradePrivate: true permits intentional downgrade without warning.
    const downgradeRes = await restoreLibraryBackup(oldBackupBytes, { allowDowngradePrivate: true });
    assert.equal(downgradeRes.booksRestored, 1);
    assert.equal(
      downgradeRes.warnings?.some((w) => w.startsWith('PRIVACY_STATUS_PRESERVED:')),
      false,
    );
    assert.ok(!(await getBook(bookId))?.isPrivate);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P1-A: Cross-book chapter ID collision prevention in restore and IndexedDB
// ---------------------------------------------------------------------------

test('P1-A: malformed backup where Book B claims Book A existing chapter ID rejects Book B and keeps Book A and sync healthy', async () => {
  const env = installMemoryIndexedDB();
  try {
    // 1. Local library has Book A with 1 chapter ('shared-ch-0').
    const bookA = makeBook('book-a', { title: 'Book A', totalChapters: 1 });
    const chapterA = {
      id: 'shared-ch-0',
      bookId: 'book-a',
      index: 0,
      title: 'Chapter A1',
      level: 0,
      charCount: 15,
      blocks: [{ type: 'paragraph', text: 'Original A text' }],
    };
    await saveBookWithChapters(bookA, [chapterA]);

    // 2. Construct malformed backup with Book B claiming chapter ID 'shared-ch-0' (with bookId: 'book-b').
    const bookB = makeBook('book-b', { title: 'Book B', totalChapters: 1 });
    const collidingZip = packLibraryBackupZip({
      manifest: {
        format: PLIP_BACKUP_FORMAT,
        version: 1,
        exportedAt: 1735000000000,
        includeOriginals: false,
        counts: { books: 1, annotations: 1, bookmarks: 0, collections: 0, customFonts: 0, originals: 0 },
      },
      library: {
        books: [bookB],
        collections: [],
        annotations: [makeAnnotation('ann-b', 'book-b')],
        bookmarks: [],
        readerSettings: {},
        ttsSettings: {},
      },
      chaptersByBookId: {
        'book-b': [
          {
            id: 'shared-ch-0',
            bookId: 'book-b',
            index: 0,
            title: 'Stolen Chapter',
            level: 0,
            charCount: 15,
            blocks: [{ type: 'paragraph', text: 'Overwritten by B' }],
          },
        ],
      },
    });

    const result = await restoreLibraryBackup(collidingZip);
    assert.equal(result.booksRestored, 0);
    assert.equal(result.booksSkipped, 1);
    assert.deepEqual(result.skippedBookIds, ['book-b']);
    assert.equal(result.annotationsRestored, 0);
    assert.ok(result.errors?.some((err) => err.startsWith('CHAPTER_ID_CONFLICT:book-b:shared-ch-0:book-a')));

    // Book A keeps its 1 intact chapter and Book B is not added.
    const books = await getAllBooks();
    assert.deepEqual(books.map((b) => b.id), ['book-a']);
    const chaptersA = await getAllChaptersForBook('book-a');
    assert.equal(chaptersA.length, 1);
    assert.equal(chaptersA[0].bookId, 'book-a');
    assert.equal(chaptersA[0].blocks[0].text, 'Original A text');

    // Cloud sync read succeeds without throwing incomplete_cloud_library.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.entries.get('b:book-a')?.chapters.length, 1);
  } finally {
    env.restore();
  }
});

test('P1-A: archive containing two books with the same chapter ID restores first and skips second; direct DB writes also reject cross-book chapter ID collisions', async () => {
  const env = installMemoryIndexedDB();
  try {
    // 1. Archive-internal cross-book collision (empty DB).
    const book1 = makeBook('arch-a', { title: 'Archive A', totalChapters: 1 });
    const book2 = makeBook('arch-b', { title: 'Archive B', totalChapters: 1 });
    const zipBytes = packLibraryBackupZip({
      manifest: {
        format: PLIP_BACKUP_FORMAT,
        version: 1,
        exportedAt: 1735000000000,
        includeOriginals: false,
        counts: { books: 2, annotations: 0, bookmarks: 0, collections: 0, customFonts: 0, originals: 0 },
      },
      library: {
        books: [book1, book2],
        collections: [],
        annotations: [],
        bookmarks: [],
        readerSettings: {},
        ttsSettings: {},
      },
      chaptersByBookId: {
        'arch-a': [{
          id: 'dup-ch-id',
          bookId: 'arch-a',
          index: 0,
          title: 'A Ch 1',
          level: 0,
          charCount: 10,
          blocks: [{ type: 'paragraph', text: 'Text A' }],
        }],
        'arch-b': [{
          id: 'dup-ch-id',
          bookId: 'arch-b',
          index: 0,
          title: 'B Ch 1',
          level: 0,
          charCount: 10,
          blocks: [{ type: 'paragraph', text: 'Text B' }],
        }],
      },
    });

    const restoreRes = await restoreLibraryBackup(zipBytes);
    assert.equal(restoreRes.booksRestored, 1);
    assert.equal(restoreRes.booksSkipped, 1);
    assert.deepEqual(restoreRes.skippedBookIds, ['arch-b']);
    assert.equal((await getAllChaptersForBook('arch-a')).length, 1);
    assert.equal((await getAllChaptersForBook('arch-a'))[0].blocks[0].text, 'Text A');

    // 2. Direct saveBookWithChapters collision check inside readwrite tx.
    const directBook = makeBook('direct-b', { title: 'Direct B', totalChapters: 1 });
    await assert.rejects(
      () => saveBookWithChapters(directBook, [{
        id: 'dup-ch-id',
        bookId: 'direct-b',
        index: 0,
        title: 'Direct B Ch 1',
        level: 0,
        charCount: 10,
        blocks: [{ type: 'paragraph', text: 'Hijack' }],
      }]),
      /Chapter ID conflict: dup-ch-id belongs to another book/,
    );
    assert.equal(await getBook('direct-b'), undefined);
    assert.equal((await getAllChaptersForBook('arch-a'))[0].blocks[0].text, 'Text A');

    // 3. Direct replaceBookChapters collision check inside readwrite tx.
    const otherBook = makeBook('other-c', { title: 'Other C', totalChapters: 1 });
    await saveBookWithChapters(otherBook, makeChapters('other-c', 1, 'Other C'));
    await assert.rejects(
      () => replaceBookChapters('other-c', [{
        id: 'dup-ch-id',
        bookId: 'other-c',
        index: 0,
        title: 'Hijack C',
        level: 0,
        charCount: 10,
        blocks: [{ type: 'paragraph', text: 'Hijack C' }],
      }]),
      /Chapter ID conflict: dup-ch-id belongs to another book/,
    );
    assert.equal((await getAllChaptersForBook('arch-a'))[0].blocks[0].text, 'Text A');
    assert.equal((await getAllChaptersForBook('other-c'))[0].blocks[0].text, 'Other C chapter 1');

    // Sync stays healthy.
    const syncSnapshot = await readWebSyncLibrary('test-account');
    assert.equal(syncSnapshot.entries.get('b:arch-a')?.chapters.length, 1);
    assert.equal(syncSnapshot.entries.get('b:other-c')?.chapters.length, 1);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P1-E: Local video/audio media backup & restore
// ---------------------------------------------------------------------------

test('P1-E: local video media bytes roundtrip through backup/restore when includeOriginals is true, and emit explicit warning when omitted', async () => {
  const env = installMemoryIndexedDB();
  try {
    const mediaBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0xde, 0xad, 0xbe, 0xef]);
    const localVideo = makeBook('vid-local-1', {
      title: 'Local Lecture Video',
      format: 'video',
      fileName: 'lecture.mp4',
      totalChapters: 1,
      mediaDuration: 120,
      mediaHasVideo: true,
    });
    await saveBookWithChapters(localVideo, makeChapters('vid-local-1', 1, 'Subtitle cue'));
    await putStoredMediaFile('vid-local-1', new Blob([mediaBytes], { type: 'video/mp4' }));

    // 1. Export with includeOriginals: true -> packs media bytes and counts in manifest.counts.originals.
    const fullExport = await exportLibraryBackup({ includeOriginals: true });
    assert.equal(fullExport.manifest.counts.books, 1);
    assert.equal(fullExport.manifest.counts.originals, 1);
    assert.deepEqual(fullExport.warnings, []);

    const fullZipBytes = new Uint8Array(await fullExport.blob.arrayBuffer());
    const rawZipEntries = unzipSync(fullZipBytes);
    assert.ok('media/vid-local-1.mp4' in rawZipEntries, 'expected media/vid-local-1.mp4 in backup archive');

    // 2. Delete book (and media blob) then restore -> exact bytes restored!
    await deleteBook('vid-local-1');
    assert.equal(await getStoredMediaFile('vid-local-1'), undefined);

    const restoreFull = await restoreLibraryBackup(fullZipBytes);
    assert.equal(restoreFull.booksRestored, 1);
    assert.equal(restoreFull.originalsRestored, 1);
    assert.equal(restoreFull.warnings?.some((w) => w.startsWith('MEDIA_FILE_MISSING:')), false);

    const restoredMedia = await getStoredMediaFile('vid-local-1');
    assert.ok(restoredMedia, 'expected restored media blob');
    assert.deepEqual(Array.from(new Uint8Array(await restoredMedia.arrayBuffer())), Array.from(mediaBytes));

    // 3. Export with includeOriginals: false -> warns on export AND warns on restore when media file is absent.
    const metaOnlyExport = await exportLibraryBackup({ includeOriginals: false });
    assert.equal(metaOnlyExport.manifest.counts.originals, 0);
    assert.ok(metaOnlyExport.warnings?.includes('MEDIA_FILE_OMITTED:vid-local-1'));
    const metaOnlyBytes = new Uint8Array(await metaOnlyExport.blob.arrayBuffer());

    await deleteBook('vid-local-1');
    assert.equal(await getStoredMediaFile('vid-local-1'), undefined);

    const restoreMetaOnly = await restoreLibraryBackup(metaOnlyBytes);
    assert.equal(restoreMetaOnly.booksRestored, 1);
    assert.equal(restoreMetaOnly.originalsRestored, 0);
    assert.ok(
      restoreMetaOnly.warnings?.includes('MEDIA_FILE_MISSING:vid-local-1'),
      `expected MEDIA_FILE_MISSING warning, got: ${JSON.stringify(restoreMetaOnly.warnings)}`,
    );
    assert.equal(await getStoredMediaFile('vid-local-1'), undefined);

    // 4. Remote YouTube video without local file does NOT emit false MEDIA_FILE_MISSING warning.
    await deleteBook('vid-local-1');
    const ytVideo = makeBook('vid-yt-1', {
      title: 'YouTube Talk',
      format: 'video',
      fileName: 'talk.yt',
      youtubeVideoId: 'dQw4w9WgXcQ',
      totalChapters: 1,
      mediaDuration: 200,
      mediaHasVideo: true,
    });
    await saveBookWithChapters(ytVideo, makeChapters('vid-yt-1', 1, 'YT caption'));
    const ytExport = await exportLibraryBackup({ includeOriginals: false });
    assert.deepEqual(ytExport.warnings, []);
    await deleteBook('vid-yt-1');
    const ytRestore = await restoreLibraryBackup(new Uint8Array(await ytExport.blob.arrayBuffer()));
    assert.equal(ytRestore.booksRestored, 1);
    assert.equal(ytRestore.warnings?.some((w) => w.startsWith('MEDIA_FILE_MISSING:')), false);
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P1-1: Unparsed books missing required originals are excluded & warned on export
// ---------------------------------------------------------------------------

test('P1-1: unparsed PDF or originalAsset book missing its required original is excluded from export with warning while valid books export cleanly', async () => {
  const env = installMemoryIndexedDB();
  try {
    const unparsedPdfMissing = makeBook('pdf-unparsed-missing', {
      title: 'Missing PDF',
      format: 'pdf',
      fileName: 'missing.pdf',
      totalChapters: 12,
    });
    const unparsedPdfValid = makeBook('pdf-unparsed-valid', {
      title: 'Valid Unparsed PDF',
      format: 'pdf',
      fileName: 'valid.pdf',
      totalChapters: 8,
    });
    const parsedPdf = makeBook('pdf-parsed', {
      title: 'Parsed PDF',
      format: 'pdf',
      fileName: 'parsed.pdf',
      totalChapters: 2,
    });
    const unparsedEpubMissing = makeBook('epub-unparsed-missing', {
      title: 'Unparsed Synced EPUB',
      format: 'epub',
      fileName: 'synced.epub',
      totalChapters: 3,
      originalAsset: 'plip-file-v2-missing.epub',
    });
    const normalEpub = makeBook('epub-ok', {
      title: 'Normal EPUB',
      format: 'epub',
      totalChapters: 1,
    });

    await saveBookWithChapters(unparsedPdfMissing, []);
    await saveBookWithChapters(unparsedPdfValid, []);
    await saveOriginalPdf('pdf-unparsed-valid', new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' }));
    await saveBookWithChapters(parsedPdf, makeChapters('pdf-parsed', 2, 'Parsed PDF'));
    await saveBookWithChapters(unparsedEpubMissing, []);
    await saveBookWithChapters(normalEpub, makeChapters('epub-ok', 1, 'Normal EPUB'));

    // Attach notes/bookmarks/collection references to both missing and valid books.
    await saveAnnotation(makeAnnotation('ann-missing-pdf', 'pdf-unparsed-missing'));
    await saveBookmark(makeBookmark('bm-missing-pdf', 'pdf-unparsed-missing'));
    await saveAnnotation(makeAnnotation('ann-ok-epub', 'epub-ok'));
    await saveBookmark(makeBookmark('bm-ok-epub', 'epub-ok'));
    await saveCollection({
      id: 'col-mixed',
      title: 'Shelf',
      source: 'manual',
      itemCount: 2,
      addedAt: 1735000000000,
      updatedAt: 1735000000000,
      bookIds: ['pdf-unparsed-missing', 'epub-ok'],
    });

    // 1. Export with includeOriginals: true -> skips the 2 unparsed books missing originals,
    // keeps the valid unparsed PDF (with original), parsed PDF, and normal EPUB.
    const withOrig = await exportLibraryBackup({ includeOriginals: true });
    assert.equal(withOrig.manifest.counts.books, 3);
    assert.equal(withOrig.manifest.counts.originals, 1);
    assert.equal(withOrig.manifest.counts.annotations, 1);
    assert.equal(withOrig.manifest.counts.bookmarks, 1);
    assert.ok(withOrig.warnings?.includes('MISSING_REQUIRED_ORIGINAL:pdf-unparsed-missing'));
    assert.ok(withOrig.warnings?.includes('MISSING_REQUIRED_ORIGINAL:epub-unparsed-missing'));
    assert.deepEqual([...(withOrig.skippedBookIds ?? [])].sort(), ['epub-unparsed-missing', 'pdf-unparsed-missing']);

    const unpackedWithOrig = unpackLibraryBackupZip(new Uint8Array(await withOrig.blob.arrayBuffer()));
    assert.deepEqual(
      unpackedWithOrig.library.books.map((b) => b.id).sort(),
      ['epub-ok', 'pdf-parsed', 'pdf-unparsed-valid'],
    );
    assert.deepEqual(unpackedWithOrig.library.annotations.map((a) => a.id), ['ann-ok-epub']);
    assert.deepEqual(unpackedWithOrig.library.bookmarks.map((b) => b.id), ['bm-ok-epub']);
    assert.deepEqual(unpackedWithOrig.library.collections[0].bookIds, ['epub-ok']);

    // Restoring the archive into an empty DB restores every exported book cleanly with 0 errors.
    env.harness.reset();
    const restoreRes = await restoreLibraryBackup(new Uint8Array(await withOrig.blob.arrayBuffer()));
    assert.equal(restoreRes.booksRestored, 3);
    assert.equal(restoreRes.booksSkipped, 0);
    assert.deepEqual(restoreRes.errors, []);

    // 2. Export with includeOriginals: false -> valid unparsed PDF (0 chapters) cannot be
    // restored without its original, so it is excluded and warned, while parsed PDF and EPUB remain.
    const withoutOrig = await exportLibraryBackup({ includeOriginals: false });
    assert.equal(withoutOrig.manifest.counts.books, 2);
    assert.equal(withoutOrig.manifest.counts.originals, 0);
    assert.ok(withoutOrig.warnings?.includes('MISSING_REQUIRED_ORIGINAL:pdf-unparsed-valid'));
    assert.deepEqual(withoutOrig.skippedBookIds, ['pdf-unparsed-valid']);

    const unpackedWithoutOrig = unpackLibraryBackupZip(new Uint8Array(await withoutOrig.blob.arrayBuffer()));
    assert.deepEqual(
      unpackedWithoutOrig.library.books.map((b) => b.id).sort(),
      ['epub-ok', 'pdf-parsed'],
    );
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// P1-4: Cross-book annotation & bookmark ID ownership protection on restore
// ---------------------------------------------------------------------------

test('P1-4: restoring colliding annotation/bookmark IDs preserves existing book records (including private books) and guards intra-archive collisions', async () => {
  const env = installMemoryIndexedDB();
  try {
    // Seed existing local books (one public, one private) with annotations & bookmarks.
    const bookOne = makeBook('book-one', { title: 'Book One', totalChapters: 1 });
    const privateBook = makeBook('book-secret', { title: 'Secret Book', isPrivate: true, totalChapters: 1 });
    await saveBookWithChapters(bookOne, makeChapters('book-one', 1, 'One'));
    await saveBookWithChapters(privateBook, makeChapters('book-secret', 1, 'Secret'));

    const origAnno = { ...makeAnnotation('note-shared', 'book-one'), quote: 'Original quote one' };
    const origBm = { ...makeBookmark('mark-shared', 'book-one'), excerpt: 'Original excerpt one' };
    const privAnno = { ...makeAnnotation('note-priv', 'book-secret'), quote: 'Secret quote' };
    const privBm = { ...makeBookmark('mark-priv', 'book-secret'), excerpt: 'Secret excerpt' };
    await saveAnnotation(origAnno);
    await saveBookmark(origBm);
    await saveAnnotation(privAnno);
    await saveBookmark(privBm);

    // Build a backup archive with:
    // - book-two trying to overwrite book-one's and book-secret's annotation/bookmark IDs
    // - book-two also having a valid non-colliding annotation & bookmark
    // - book-three colliding with book-two's new annotation & bookmark IDs within the SAME archive
    // - book-one legitimately updating its OWN annotation 'note-shared'
    const bookTwo = makeBook('book-two', { title: 'Book Two', totalChapters: 1 });
    const bookThree = makeBook('book-three', { title: 'Book Three', totalChapters: 1 });

    const collidingZip = packLibraryBackupZip({
      manifest: {
        format: PLIP_BACKUP_FORMAT,
        version: 1,
        exportedAt: 1735000000000,
        includeOriginals: false,
        counts: { books: 2, annotations: 6, bookmarks: 5, collections: 0, customFonts: 0, originals: 0 },
      },
      library: {
        books: [bookTwo, bookThree],
        collections: [],
        annotations: [
          { ...makeAnnotation('note-shared', 'book-two'), quote: 'Hijack from two' },
          { ...makeAnnotation('note-priv', 'book-two'), quote: 'Hijack private from two' },
          { ...makeAnnotation('note-two-ok', 'book-two'), quote: 'Legit two' },
          { ...makeAnnotation('note-two-ok', 'book-three'), quote: 'Intra-archive hijack from three' },
          { ...makeAnnotation('note-shared', 'book-one'), quote: 'Legit self update one' },
        ],
        bookmarks: [
          { ...makeBookmark('mark-shared', 'book-two'), excerpt: 'Hijack mark from two' },
          { ...makeBookmark('mark-priv', 'book-two'), excerpt: 'Hijack private mark from two' },
          { ...makeBookmark('mark-two-ok', 'book-two'), excerpt: 'Legit mark two' },
          { ...makeBookmark('mark-two-ok', 'book-three'), excerpt: 'Intra-archive hijack mark three' },
        ],
        readerSettings: {},
        ttsSettings: {},
      },
      chaptersByBookId: {
        'book-two': makeChapters('book-two', 1, 'Two'),
        'book-three': makeChapters('book-three', 1, 'Three'),
      },
    });

    const res = await restoreLibraryBackup(collidingZip);
    assert.equal(res.booksRestored, 2);
    assert.equal(res.booksSkipped, 0);
    // Only 'note-two-ok' (for book-two) and 'note-shared' (same-book update for book-one) restored.
    assert.equal(res.annotationsRestored, 2);
    // Only 'mark-two-ok' (for book-two) restored.
    assert.equal(res.bookmarksRestored, 1);

    // Conflict warnings emitted for every cross-book collision without leaking private book IDs.
    assert.ok(res.warnings?.includes('ANNOTATION_ID_CONFLICT:note-shared'));
    assert.ok(res.warnings?.includes('ANNOTATION_ID_CONFLICT:note-priv'));
    assert.ok(res.warnings?.includes('ANNOTATION_ID_CONFLICT:note-two-ok'));
    assert.ok(res.warnings?.includes('BOOKMARK_ID_CONFLICT:mark-shared'));
    assert.ok(res.warnings?.includes('BOOKMARK_ID_CONFLICT:mark-priv'));
    assert.ok(res.warnings?.includes('BOOKMARK_ID_CONFLICT:mark-two-ok'));
    assert.equal(res.warnings?.some((w) => w.includes('book-secret')), false);

    // Book One kept ownership of its annotation (updated only by its own same-book record) & bookmark.
    const oneAnnos = await getAnnotationsForBook('book-one');
    const oneBms = await getBookmarksForBook('book-one');
    assert.equal(oneAnnos.length, 1);
    assert.equal(oneAnnos[0].id, 'note-shared');
    assert.equal(oneAnnos[0].bookId, 'book-one');
    assert.equal(oneAnnos[0].quote, 'Legit self update one');
    assert.equal(oneBms.length, 1);
    assert.equal(oneBms[0].id, 'mark-shared');
    assert.equal(oneBms[0].bookId, 'book-one');
    assert.equal(oneBms[0].excerpt, 'Original excerpt one');

    // Private book's records are completely untouched.
    const privAnnos = await getAnnotationsForBook('book-secret');
    const privBms = await getBookmarksForBook('book-secret');
    assert.equal(privAnnos.length, 1);
    assert.equal(privAnnos[0].quote, 'Secret quote');
    assert.equal(privBms.length, 1);
    assert.equal(privBms[0].excerpt, 'Secret excerpt');

    // Book Two got its non-colliding records, and Book Three did NOT steal them.
    const twoAnnos = await getAnnotationsForBook('book-two');
    const twoBms = await getBookmarksForBook('book-two');
    assert.deepEqual(twoAnnos.map((a) => [a.id, a.quote]), [['note-two-ok', 'Legit two']]);
    assert.deepEqual(twoBms.map((b) => [b.id, b.excerpt]), [['mark-two-ok', 'Legit mark two']]);
    assert.deepEqual(await getAnnotationsForBook('book-three'), []);
    assert.deepEqual(await getBookmarksForBook('book-three'), []);

    // getAllBookmarks reflects all 3 unique bookmarks across all books.
    assert.deepEqual((await getAllBookmarks()).map((b) => b.id).sort(), ['mark-priv', 'mark-shared', 'mark-two-ok']);
  } finally {
    env.restore();
  }
});
