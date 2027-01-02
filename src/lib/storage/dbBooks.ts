import { invoke } from '@tauri-apps/api/core';
import type {
  Annotation,
  BookMeta,
  BookMetaUpdate,
  Bookmark,
  ChapterData,
  CollectionMeta,
  GlobalSearchHit,
} from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { findSearchMatch, foldSearchText } from '../text/librarySearch';
import { yieldToMain } from '../yieldToMain';
import {
  parseGlossaryBookId,
  parseStudyBookId,
  parseTranslationBookId,
  recordKey,
  type LibraryChanges,
  type LibraryEntries,
  type LibraryRecord,
  type SyncBaseline,
  type SyncFingerprints,
} from './cloudLibrary';
import {
  decodeNativeEntry,
  decodeNativeRows,
  notifyLocalLibraryMutation,
  openDB,
  queueNativeLibraryOperation,
  reqToPromise,
  STORES,
  txDone,
  type NativeJsonBytes,
  type NativeJsonRows,
} from './dbCore';
import { invalidateBookChapterCache, readChaptersForSearch } from './dbChapters';
import {
  bookGlossaryKey,
  bookStudyPrefix,
  bookTranslationPrefix,
  mirrorBookGlossaryToLocalStorage,
} from './dbTranslations';

export async function getOriginalPdf(bookId: string): Promise<Blob | undefined> {
  if (isTauriApp()) {
    const bytes = await invoke<ArrayBuffer | number[]>('db_get_original_pdf', { bookId });
    const data = new Uint8Array(bytes);
    return data.length > 0 ? new Blob([data], { type: 'application/pdf' }) : undefined;
  }
  const db = await openDB();
  const store = db.transaction(STORES.ORIGINAL_PDFS).objectStore(STORES.ORIGINAL_PDFS);
  return reqToPromise<Blob | undefined>(store.get(bookId));
}

export type OriginalBookFile = { ext: string; blob: Blob };

export async function getOriginalBookFile(bookId: string): Promise<OriginalBookFile | undefined> {
  if (isTauriApp()) {
    const bytes = await invoke<ArrayBuffer | number[]>('db_get_original_pdf', { bookId });
    const data = new Uint8Array(bytes);
    if (data.length > 0) return { ext: 'pdf', blob: new Blob([data], { type: 'application/pdf' }) };
    return undefined;
  }
  const db = await openDB();
  const pdfStore = db.transaction(STORES.ORIGINAL_PDFS).objectStore(STORES.ORIGINAL_PDFS);
  const pdf = await reqToPromise<Blob | undefined>(pdfStore.get(bookId));
  if (pdf) return { ext: 'pdf', blob: pdf };
  const fileStore = db.transaction(STORES.ORIGINAL_FILES).objectStore(STORES.ORIGINAL_FILES);
  const row = await reqToPromise<{ bookId: string; ext: string; blob: Blob } | undefined>(fileStore.get(bookId));
  return row?.blob && ORIGINAL_FILE_FORMATS.has(row.ext) ? { ext: row.ext, blob: row.blob } : undefined;
}

export async function listOriginalBookFileIds(): Promise<string[]> {
  if (isTauriApp()) return [];
  const db = await openDB();
  const pdfKeys = await reqToPromise<IDBValidKey[]>(db.transaction(STORES.ORIGINAL_PDFS).objectStore(STORES.ORIGINAL_PDFS).getAllKeys());
  const fileKeys = await reqToPromise<IDBValidKey[]>(db.transaction(STORES.ORIGINAL_FILES).objectStore(STORES.ORIGINAL_FILES).getAllKeys());
  return [...new Set([...pdfKeys, ...fileKeys])]
    .filter((key): key is string => typeof key === 'string' && key.length > 0 && !key.startsWith('media:'));
}

export const ORIGINAL_FILE_FORMATS = new Set([
  'epub', 'mobi', 'fb2', 'azw', 'azw3', 'azw4', 'djvu', 'docx', 'doc',
  'txt', 'md', 'html', 'rtf', 'odt', 'kfx',
]);

async function saveOriginalFile(bookId: string, ext: string, original: Blob): Promise<void> {
  if (!ORIGINAL_FILE_FORMATS.has(ext)) return;
  if (isTauriApp()) {
    await invoke('db_save_original_file', await original.arrayBuffer(), {
      headers: { 'x-plip-book-id': bookId, 'x-plip-ext': ext },
    });
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.ORIGINAL_FILES, 'readwrite');
  tx.objectStore(STORES.ORIGINAL_FILES).put({ bookId, ext, blob: original });
  await txDone(tx);
}

export async function saveOriginalBookFile(bookId: string, ext: string, original: Blob): Promise<void> {
  if (ext === 'pdf') {
    await saveOriginalPdf(bookId, original);
    return;
  }
  await saveOriginalFile(bookId, ext, original);
}

export async function saveOriginalPdf(bookId: string, original: Blob): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_original_pdf', await original.arrayBuffer(), {
      headers: { 'x-plip-book-id': bookId },
    });
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.ORIGINAL_PDFS, 'readwrite');
  tx.objectStore(STORES.ORIGINAL_PDFS).put(original, bookId);
  await txDone(tx);
}

/**
 * Copy the chapter count, the character count and the table of contents of a
 * refreshed transcript into the book record.
 *
 * A video imported without subtitles carries a single placeholder chapter;
 * once the real transcript arrives, the book record has to follow, or the
 * reader keeps showing the placeholder and the TOC stays empty.
 */
async function syncBookChapterTotals(bookId: string, chapters: ChapterData[]): Promise<BookMeta | undefined> {
  const totalChars = chapters.reduce(
    (sum, chapter) => sum + (chapter.charCount ?? 0),
    0,
  );
  const toc = chapters.map((chapter) => ({
    index: chapter.index,
    title: chapter.title,
    level: chapter.level ?? 0,
    charCount: chapter.charCount ?? 0,
  }));
  try {
    return await updateBookMeta(bookId, { totalChapters: chapters.length, totalChars, toc });
  } catch (error) {
    console.warn('Could not sync the chapter totals of the book', error);
    return undefined;
  }
}

function assertChapterBookOwnership(bookId: string, chapters: ChapterData[]): void {
  for (const ch of chapters) {
    if (ch.bookId !== bookId) {
      throw new Error(`Chapter ID conflict: ${ch.id} belongs to another book`);
    }
  }
}

function replaceIndexedChaptersInTx(
  tx: IDBTransaction,
  chapterStore: IDBObjectStore,
  bookId: string,
  chapters: ChapterData[],
  onBeforeWrite: (() => void) | undefined,
  onError: (error: unknown) => void,
): void {
  let aborted = false;
  const abortWith = (error: unknown) => {
    if (aborted) return;
    aborted = true;
    onError(error);
    try {
      tx.abort();
    } catch {
      /* ignore */
    }
  };

  const commitWrite = () => {
    if (aborted) return;
    try {
      onBeforeWrite?.();
      const cursorReq = chapterStore.index('bookId').openKeyCursor(IDBKeyRange.only(bookId));
      cursorReq.onsuccess = () => {
        if (aborted) return;
        try {
          const cursor = cursorReq.result;
          if (cursor) {
            chapterStore.delete(cursor.primaryKey);
            cursor.continue();
          } else {
            for (const ch of chapters) chapterStore.put(ch);
          }
        } catch (error) {
          abortWith(error);
        }
      };
    } catch (error) {
      abortWith(error);
    }
  };

  if (chapters.length === 0) {
    commitWrite();
    return;
  }

  let remainingChecks = chapters.length;
  for (const ch of chapters) {
    if (aborted) return;
    const checkReq = chapterStore.get(ch.id);
    checkReq.onsuccess = () => {
      if (aborted) return;
      try {
        const existing = checkReq.result as ChapterData | undefined;
        if (existing && existing.bookId !== bookId) {
          abortWith(new Error(`Chapter ID conflict: ${ch.id} belongs to another book`));
          return;
        }
        remainingChecks -= 1;
        if (remainingChecks === 0) {
          commitWrite();
        }
      } catch (error) {
        abortWith(error);
      }
    };
  }
}

/**
 * Replace a media book's chapters with subtitle-derived blocks and persist.
 * Keeps the book meta (id/cover/progress) intact; RAG reindexes via pending flag.
 */
export async function saveMediaSubtitleChapters(
  bookId: string,
  chapters: ChapterData[],
): Promise<void> {
  assertChapterBookOwnership(bookId, chapters);
  invalidateBookChapterCache(bookId);
  if (isTauriApp()) {
    await queueNativeLibraryOperation(async () => {
      await invoke('db_save_book_with_chapters', {
        bookId,
        metadata: null,
        replaceExisting: true,
        chapters: chapters.map((c) => [c.id, c.index, JSON.stringify(c)]),
      });
    });
    // The chapter count and the table of contents live in the book record;
    // without them the reader still believes the book has a single
    // placeholder chapter.
    await syncBookChapterTotals(bookId, chapters);
    return;
  }
  const db = await openDB();
  let txError: unknown = null;
  const tx = db.transaction(STORES.CHAPTERS, 'readwrite');
  // Atomically verify cross-book chapter ID ownership, remove existing chapters
  // of this book, and insert the new set in one transaction.
  const store = tx.objectStore(STORES.CHAPTERS);
  replaceIndexedChaptersInTx(tx, store, bookId, chapters, undefined, (error) => {
    txError = error;
  });
  await txDone(tx).catch((error) => {
    throw txError ?? error ?? new Error('Transaction aborted');
  });
  invalidateBookChapterCache(bookId);
  await syncBookChapterTotals(bookId, chapters);
}

/**
 * Write chapters for a book that is already on the shelf.
 *
 * Import refuses to touch a published book. Synced books arrive with the
 * original file and an empty chapter table, so parsing has to fill that
 * table without creating a second copy of the book. Reading progress stays
 * where it is; only the chapter count and the table of contents follow the
 * parsed text. Pictures are stored beside the database, same as an import.
 */
export async function replaceBookChapters(bookId: string, chapters: ChapterData[]): Promise<{
  chapters: ChapterData[];
  book?: BookMeta;
}> {
  assertChapterBookOwnership(bookId, chapters);
  const { externalizeBookChaptersImages } = await import('../native/bookAssets');
  const stored = await externalizeBookChaptersImages(bookId, chapters);
  invalidateBookChapterCache(bookId);
  if (isTauriApp()) {
    const BATCH_SIZE = 4;
    await queueNativeLibraryOperation(async () => {
      for (let i = 0; i < stored.length; i += BATCH_SIZE) {
        const batch = stored.slice(i, i + BATCH_SIZE);
        await invoke('db_save_book_with_chapters', {
          bookId,
          metadata: null,
          replaceExisting: i === 0,
          chapters: batch.map((chapter) => [chapter.id, chapter.index, JSON.stringify(chapter)]),
        });
      }
    });
  } else {
    const db = await openDB();
    let txError: unknown = null;
    const tx = db.transaction(STORES.CHAPTERS, 'readwrite');
    const store = tx.objectStore(STORES.CHAPTERS);
    replaceIndexedChaptersInTx(tx, store, bookId, stored, undefined, (error) => {
      txError = error;
    });
    await txDone(tx).catch((error) => {
      throw txError ?? error ?? new Error('Transaction aborted');
    });
  }
  invalidateBookChapterCache(bookId);
  const book = await syncBookChapterTotals(bookId, stored);
  return { chapters: stored, book };
}

// Media books reuse the ORIGINAL_PDFS blob store on web (keyed by bookId, cleaned
// up by deleteIndexedBook together with the rest of the book's rows).
export async function putStoredMediaFile(bookId: string, file: Blob): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORES.ORIGINAL_PDFS, 'readwrite');
  tx.objectStore(STORES.ORIGINAL_PDFS).put(file, `media:${bookId}`);
  await txDone(tx);
}

export async function getStoredMediaFile(bookId: string): Promise<Blob | undefined> {
  const db = await openDB();
  const store = db.transaction(STORES.ORIGINAL_PDFS).objectStore(STORES.ORIGINAL_PDFS);
  const value = await reqToPromise<Blob | undefined>(store.get(`media:${bookId}`));
  return value;
}

export async function saveBookWithChapters(
  meta: BookMeta,
  chapters: ChapterData[],
  source?: File,
  onProgress?: (fraction: number) => void,
  importInboxId?: string,
): Promise<void> {
  invalidateBookChapterCache(meta.id);
  const original = meta.format === 'pdf' ? source : undefined;
  if (isTauriApp()) {
    // The pictures of a book live on the device, not in the database: a
    // comic holds thousands of them and base64 in the chapter records
    // would make the file enormous.
    const { externalizeBookChaptersImages } = await import('../native/bookAssets');
    const stored = await externalizeBookChaptersImages(meta.id, chapters);
    const metadata = {
      updatedAt: meta.lastReadAt ?? meta.addedAt,
      json: JSON.stringify(meta),
    };
    const BATCH_SIZE = 4;
    const batchCount = Math.max(1, Math.ceil(stored.length / BATCH_SIZE));
    const stepCount = batchCount + (original ? 1 : 0) + 1;
    await queueNativeLibraryOperation(async () => {
      let completedSteps = 0;
      try {
        for (let i = 0; i < Math.max(1, stored.length); i += BATCH_SIZE) {
          const batch = stored.slice(i, i + BATCH_SIZE);
          await invoke('db_save_book_with_chapters', {
            bookId: meta.id,
            metadata: i === 0 ? metadata : null,
            replaceExisting: i === 0,
            chapters: batch.map((c) => [c.id, c.index, JSON.stringify(c)]),
          });
          onProgress?.(++completedSteps / stepCount);
        }
        if (original) {
          await saveOriginalPdf(meta.id, original);
          onProgress?.(++completedSteps / stepCount);
        }
        if (source && ORIGINAL_FILE_FORMATS.has(meta.format)) {
          await saveOriginalFile(meta.id, meta.format, source);
        }
        await invoke('db_complete_book_import', {
          bookId: meta.id,
          chapterCount: chapters.length,
          requiresOriginal: Boolean(original),
          inboxId: importInboxId,
        });
      } catch (error) {
        await invoke('db_abort_book_import', { bookId: meta.id }).catch(cleanupError => {
          console.error('Could not clean up a partial book import', cleanupError);
        });
        throw error;
      }
      onProgress?.(1);
    });
    // Auto-build native SQLite RAG semantic index immediately in background
    invoke<number>('rag_index_book', { bookId: meta.id }).catch(() => {});
    notifyLocalLibraryMutation('book.created', meta.id);
    return;
  }

  assertChapterBookOwnership(meta.id, chapters);
  const db = await openDB();
  let txError: unknown = null;
  const tx = db.transaction([STORES.BOOKS, STORES.CHAPTERS, STORES.ORIGINAL_PDFS, STORES.ORIGINAL_FILES], 'readwrite');
  const chapterStore = tx.objectStore(STORES.CHAPTERS);
  // Check cross-book chapter ID ownership inside the same readwrite transaction
  // before writing metadata/chapters or deleting stale rows for this book.
  replaceIndexedChaptersInTx(
    tx,
    chapterStore,
    meta.id,
    chapters,
    () => {
      tx.objectStore(STORES.BOOKS).put(meta);
      if (original) tx.objectStore(STORES.ORIGINAL_PDFS).put(original, meta.id);
      if (source && ORIGINAL_FILE_FORMATS.has(meta.format)) {
        tx.objectStore(STORES.ORIGINAL_FILES).put({ bookId: meta.id, ext: meta.format, blob: source });
      }
    },
    (error) => {
      txError = error;
    },
  );
  await txDone(tx).catch((error) => {
    throw txError ?? error ?? new Error('Transaction aborted');
  });
  invalidateBookChapterCache(meta.id);
  onProgress?.(1);
  notifyLocalLibraryMutation('book.created', meta.id);
}

export async function getBook(bookId: string): Promise<BookMeta | undefined> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonBytes | string | null>('db_get_book', { bookId });
    return decodeNativeEntry<BookMeta>(raw);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKS, 'readonly');
  return reqToPromise<BookMeta | undefined>(tx.objectStore(STORES.BOOKS).get(bookId));
}

export async function getAllBooks(): Promise<BookMeta[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_all_books');
    return decodeNativeRows<BookMeta>(rows)
      .sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKS, 'readonly');
  const books = await reqToPromise<BookMeta[]>(tx.objectStore(STORES.BOOKS).getAll());
  return books.sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
}

export async function getAllCollections(): Promise<CollectionMeta[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_all_collections');
    return decodeNativeRows<CollectionMeta>(rows);
  }
  const db = await openDB();
  const tx = db.transaction(STORES.COLLECTIONS, 'readonly');
  const rows = await reqToPromise<CollectionMeta[]>(tx.objectStore(STORES.COLLECTIONS).getAll());
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveCollection(collection: CollectionMeta): Promise<void> {
  if (isTauriApp()) {
    await queueNativeLibraryOperation(() => invoke('db_save_collection', {
      collectionJson: JSON.stringify(collection),
    }));
    notifyLocalLibraryMutation('collection.updated');
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.COLLECTIONS, 'readwrite');
  tx.objectStore(STORES.COLLECTIONS).put(collection);
  await txDone(tx);
  notifyLocalLibraryMutation('collection.updated');
}

export async function deleteCollection(collectionId: string): Promise<void> {
  if (isTauriApp()) {
    await queueNativeLibraryOperation(() => invoke('db_delete_collection', { collectionId }));
    notifyLocalLibraryMutation('collection.updated');
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.COLLECTIONS, 'readwrite');
  tx.objectStore(STORES.COLLECTIONS).delete(collectionId);
  await txDone(tx);
  notifyLocalLibraryMutation('collection.updated');
}

export async function updateBookMeta(bookId: string, update: BookMetaUpdate): Promise<BookMeta | undefined> {
  const { readingSecondsDelta = 0, minimumProgressPercent, ...patch } = update;
  if (isTauriApp()) {
    const row = await invoke<string | null>('db_update_book', {
      bookId,
      patchJson: JSON.stringify(patch),
      readingSecondsDelta,
      minimumProgressPercent,
    });
    const updated = row ? JSON.parse(row) as BookMeta : undefined;
    if (updated && (Object.keys(patch).length || minimumProgressPercent !== undefined)) notifyLocalLibraryMutation('book.updated', bookId);
    return updated;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKS, 'readwrite');
  const store = tx.objectStore(STORES.BOOKS);
  const request = store.get(bookId);
  let updated: BookMeta | undefined;
  request.onsuccess = () => {
    const current = request.result as BookMeta | undefined;
    if (!current) return;

    const { coverDataUrl, progress, ...fields } = patch;
    updated = { ...current, ...fields };
    if (coverDataUrl === null) delete updated.coverDataUrl;
    else if (coverDataUrl !== undefined) updated.coverDataUrl = coverDataUrl;

    if (progress || minimumProgressPercent !== undefined) {
      const { pageIndex, ...position } = progress ?? {};
      updated.progress = { ...current.progress, ...position };
      if (pageIndex === null) delete updated.progress.pageIndex;
      else if (pageIndex !== undefined) updated.progress.pageIndex = pageIndex;
      if (minimumProgressPercent !== undefined) {
        updated.progress.percent = Math.max(current.progress.percent ?? 0, minimumProgressPercent);
      }
    }
    if (readingSecondsDelta !== 0) {
      updated.readingSeconds = (current.readingSeconds ?? 0) + readingSecondsDelta;
    }
    store.put(updated);
  };
  await txDone(tx);
  if (updated && (Object.keys(patch).length || minimumProgressPercent !== undefined)) notifyLocalLibraryMutation('book.updated', bookId);
  return updated;
}

export async function deleteBook(bookId: string): Promise<void> {
  invalidateBookChapterCache(bookId);
  if (isTauriApp()) {
    await queueNativeLibraryOperation(() => invoke('db_delete_book', { bookId }));
    mirrorBookGlossaryToLocalStorage(bookId, null);
    return;
  }

  const db = await openDB();
  const tx = db.transaction(syncStores, 'readwrite');
  deleteIndexedBook(tx, bookId);
  await txDone(tx);
  mirrorBookGlossaryToLocalStorage(bookId, null);
}

const syncStores = [
  STORES.BOOKS,
  STORES.CHAPTERS,
  STORES.COLLECTIONS,
  STORES.ANNOTATIONS,
  STORES.BOOKMARKS,
  STORES.AI_CHATS,
  STORES.ORIGINAL_PDFS,
  STORES.ORIGINAL_FILES,
  STORES.KV,
];

function deleteIndexedBook(tx: IDBTransaction, bookId: string) {
  tx.objectStore(STORES.BOOKS).delete(bookId);
  tx.objectStore(STORES.AI_CHATS).delete(bookId);
  tx.objectStore(STORES.ORIGINAL_PDFS).delete(bookId);
  tx.objectStore(STORES.ORIGINAL_PDFS).delete(`media:${bookId}`);
  tx.objectStore(STORES.ORIGINAL_FILES).delete(bookId);
  const translationKey = bookTranslationPrefix(bookId);
  tx.objectStore(STORES.KV).delete(IDBKeyRange.bound(translationKey, translationKey + '\uffff'));
  const studyKey = bookStudyPrefix(bookId);
  tx.objectStore(STORES.KV).delete(IDBKeyRange.bound(studyKey, studyKey + '\uffff'));
  tx.objectStore(STORES.KV).delete(bookGlossaryKey(bookId));

  const deleteByIndex = (storeName: string) => {
    const store = tx.objectStore(storeName);
    const index = store.index('bookId');
    const cursorReq = index.openKeyCursor(IDBKeyRange.only(bookId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
  };

  deleteByIndex(STORES.CHAPTERS);
  deleteByIndex(STORES.ANNOTATIONS);
  deleteByIndex(STORES.BOOKMARKS);
}

const readSyncStores = [STORES.BOOKS, STORES.CHAPTERS, STORES.ANNOTATIONS, STORES.BOOKMARKS, STORES.KV];

async function readIndexedLibrary(tx: IDBTransaction) {
  const [books, chapters, annotations, bookmarks, kvRows, studyRows, glossaryRows] = await Promise.all([
    reqToPromise<BookMeta[]>(tx.objectStore(STORES.BOOKS).getAll()),
    reqToPromise<ChapterData[]>(tx.objectStore(STORES.CHAPTERS).getAll()),
    reqToPromise<Annotation[]>(tx.objectStore(STORES.ANNOTATIONS).getAll()),
    reqToPromise<Bookmark[]>(tx.objectStore(STORES.BOOKMARKS).getAll()),
    reqToPromise<{ key: string; value: unknown }[]>(
      tx.objectStore(STORES.KV).getAll(IDBKeyRange.bound('book_translation_v1:', 'book_translation_v1:\uffff')),
    ),
    reqToPromise<{ key: string; value: unknown }[]>(
      tx.objectStore(STORES.KV).getAll(IDBKeyRange.bound('book_study_v1:', 'book_study_v1:\uffff')),
    ),
    reqToPromise<{ key: string; value: unknown }[]>(
      tx.objectStore(STORES.KV).getAll(IDBKeyRange.bound('book_glossary_v1:', 'book_glossary_v1:\uffff')),
    ),
  ]);
  const privateBooks = new Set(books.filter(book => book.isPrivate).map(book => book.id));
  const chaptersByBook = new Map<string, ChapterData[]>();
  for (const chapter of chapters) {
    if (privateBooks.has(chapter.bookId)) continue;
    const group = chaptersByBook.get(chapter.bookId);
    if (group) group.push(chapter);
    else chaptersByBook.set(chapter.bookId, [chapter]);
  }
  const entries: LibraryEntries = new Map();
  const add = (record: LibraryRecord) => entries.set(recordKey(record), record);
  for (const meta of books) {
    if (meta.isPrivate) continue;
    const content = chaptersByBook.get(meta.id) ?? [];
    if (meta.totalChapters !== content.length && !(content.length === 0 && (meta.originalAsset || meta.format === 'pdf'))) throw new Error('incomplete_cloud_library');
    add({ kind: 'book', meta, chapters: content });
  }
  for (const value of annotations) {
    if (entries.has('b:' + value.bookId)) add({ kind: 'annotation', value });
  }
  for (const value of bookmarks) {
    if (entries.has('b:' + value.bookId)) add({ kind: 'bookmark', value });
  }
  for (const row of kvRows) {
    if (typeof row?.key !== 'string') continue;
    if (row.key.startsWith('book_translation_v1:')) {
      const book = parseTranslationBookId(row.key);
      if (book && entries.has('b:' + book)) {
        add({ kind: 'translation', bookId: book, key: row.key, value: row.value });
      }
    }
  }
  for (const row of studyRows) {
    if (typeof row?.key !== 'string') continue;
    if (row.key.startsWith('book_study_v1:')) {
      const book = parseStudyBookId(row.key);
      if (book && entries.has('b:' + book)) {
        add({ kind: 'study', bookId: book, key: row.key, value: row.value });
      }
    }
  }
  for (const row of glossaryRows) {
    if (typeof row?.key !== 'string') continue;
    if (row.key.startsWith('book_glossary_v1:')) {
      const book = parseGlossaryBookId(row.key);
      if (book && entries.has('b:' + book)) {
        add({ kind: 'glossary', bookId: book, key: row.key, value: row.value });
      }
    }
  }
  return { entries, privateBooks };
}

type IndexedLibrary = Awaited<ReturnType<typeof readIndexedLibrary>>;

export async function readWebSyncLibrary(account: string) {
  const db = await openDB();
  const tx = db.transaction(readSyncStores, 'readonly');
  const done = txDone(tx);
  const kv = tx.objectStore(STORES.KV);
  const key = 'cloud-sync:baseline:' + account;
  const [library, row] = await Promise.all([
    readIndexedLibrary(tx),
    reqToPromise<{ value: SyncBaseline } | undefined>(kv.get(key)),
  ]);
  await done;
  return { ...library, key, baseline: row?.value ?? { records: {}, privateBooks: [] } };
}

export async function applyWebSyncLibrary(
  before: IndexedLibrary & { key: string; baseline: SyncBaseline },
  changes: LibraryChanges, next: SyncBaseline, sent: SyncFingerprints,
) {
  const db = await openDB();
  const tx = db.transaction(syncStores, 'readwrite');
  const done = txDone(tx);
  const current = await readIndexedLibrary(tx);
  const unchanged = current.entries.size === before.entries.size
    && current.privateBooks.size === before.privateBooks.size
    && [...current.privateBooks].every(id => before.privateBooks.has(id))
    && [...current.entries].every(([key, value]) => JSON.stringify(value) === JSON.stringify(before.entries.get(key)));
  const kv = tx.objectStore(STORES.KV);
  if (!unchanged) {
    if (Object.keys(sent).length) {
      kv.put({ key: before.key, value: { ...before.baseline, records: { ...before.baseline.records, ...sent } } });
    }
    await done;
    return false;
  }
  const glossaryMirrors: Array<{ bookId: string; value: unknown }> = [];
  for (const [key, value] of changes) {
    if (!value) {
      if (key.startsWith('b:')) {
        deleteIndexedBook(tx, key.slice(2));
        glossaryMirrors.push({ bookId: key.slice(2), value: null });
      }
      else if (key.startsWith('a:')) tx.objectStore(STORES.ANNOTATIONS).delete(key.slice(2));
      else if (key.startsWith('m:')) tx.objectStore(STORES.BOOKMARKS).delete(key.slice(2));
      else if (key.startsWith('t:') || key.startsWith('s:')) kv.delete(key.slice(2));
      else if (key.startsWith('g:')) {
        const kvKey = key.slice(2);
        kv.delete(kvKey);
        const bookId = parseGlossaryBookId(kvKey);
        if (bookId) glossaryMirrors.push({ bookId, value: null });
      }
    } else if (value.kind === 'book') {
      tx.objectStore(STORES.BOOKS).put(value.meta);
      const chapters = tx.objectStore(STORES.CHAPTERS);
      const previous = before.entries.get(key);
      if (previous?.kind === 'book' && !(value.chapters.length === 0 && (value.meta.originalAsset || value.meta.format === 'pdf'))) {
        const currentIds = new Set(value.chapters.map(chapter => chapter.id));
        for (const chapter of previous.chapters) {
          if (!currentIds.has(chapter.id)) chapters.delete(chapter.id);
        }
      }
      for (const chapter of value.chapters) chapters.put(chapter);
    } else if (value.kind === 'translation' || value.kind === 'study') {
      kv.put({ key: value.key, value: value.value });
    } else if (value.kind === 'glossary') {
      kv.put({ key: value.key, value: value.value });
      glossaryMirrors.push({ bookId: value.bookId, value: value.value });
    } else {
      tx.objectStore(value.kind === 'annotation' ? STORES.ANNOTATIONS : STORES.BOOKMARKS).put(value.value);
    }
  }
  kv.put({ key: before.key, value: next });
  await done;
  for (const { bookId, value } of glossaryMirrors) {
    mirrorBookGlossaryToLocalStorage(bookId, value);
  }
  for (const [key] of changes) {
    if (key.startsWith('b:')) invalidateBookChapterCache(key.slice(2));
  }
  return true;
}

export async function searchAllBooksText(
  query: string,
  maxHits = 80,
  bookIds?: string[],
  signal?: AbortSignal,
): Promise<GlobalSearchHit[]> {
  const q = query.trim();
  const cappedMaxHits = Math.min(200, Math.trunc(maxHits));
  if (signal?.aborted || !q || !(cappedMaxHits > 0) || bookIds?.length === 0) return [];
  if (isTauriApp()) {
    const hits = await invoke<GlobalSearchHit[]>('db_search_all_chapters', {
      query: q,
      limit: cappedMaxHits,
      bookIds,
    });
    return signal?.aborted ? [] : hits;
  }
  const ids = new Set(bookIds ?? (await getAllBooks()).map(book => book.id));
  if (signal?.aborted) return [];
  const foldedQuery = foldSearchText(q);
  const hits: GlobalSearchHit[] = [];
  let scannedBooks = 0;
  let scannedBlocks = 0;
  for (const bookId of ids) {
    if (signal?.aborted) return [];
    const chs = await readChaptersForSearch(bookId);
    if (signal?.aborted) return [];
    for (const ch of chs) {
      if (signal?.aborted) return [];
      for (let i = 0; i < ch.blocks.length; i++) {
        const blk = ch.blocks[i];
        if (!('text' in blk)) continue;
        const match = findSearchMatch(blk.text, foldedQuery);
        if (match) {
          hits.push({ bookId, chapterIndex: ch.index, chapterTitle: ch.title, blockIndex: i, ...match });
          if (hits.length >= cappedMaxHits) return hits;
        }
        scannedBlocks += 1;
        if (scannedBlocks % 2000 === 0) {
          await yieldToMain();
          if (signal?.aborted) return [];
        }
      }
    }
    scannedBooks += 1;
    if (scannedBooks % 8 === 0) {
      await yieldToMain();
    }
  }
  return signal?.aborted ? [] : hits;
}
