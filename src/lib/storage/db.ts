import { formatBookAuthor } from '../i18n/libraryLabels';
import { formatDate, translate } from '../i18n';
import { chapterTitle } from '../utils/chapterTitles.ts';
import { invoke } from '@tauri-apps/api/core';
import type {
  AgentMessage,
  Annotation,
  AiChatMessage,
  AiSettings,
  BookMeta,
  BookMetaUpdate,
  Bookmark,
  ChapterData,
  CollectionMeta,
  DailyReadingStats,
  GlobalSearchHit,
  ReaderSettings,
  TtsSettings,
} from '../../types/book';
import {
  DEFAULT_AI_SETTINGS,
  MAGPIE_CHAT_DEFAULTS,
  ACCENT_COLORS,
  DEFAULT_READER_SETTINGS,
  READER_PAPER,
  READER_THEMES,
  DEFAULT_TTS_SETTINGS,
} from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { bookConversionTool } from '../parsers/bookFormats';
import { IMAGE_PAGE_WEIGHT } from '../parsers/importedBook';
import { comicImagesInChapter } from './comicPageLayout';
import { getEdgeVoiceById } from '../audio/edgeVoices';
import { getLocalVoiceById, isEnglishLocalVoice } from '../audio/localVoices';
import { findSearchMatch, foldSearchText } from '../text/librarySearch';
import { getLocalDateKey } from '../utils';
import type { BookTranslationPreferences, ChapterTranslation, DefaultTranslationPreferences, TranslationLanguage } from '../ai/bookTranslation';
import { parseTranslationBookId, recordKey, type LibraryChanges, type LibraryEntries, type LibraryRecord, type SyncBaseline, type SyncFingerprints } from './cloudLibrary';

const DB_NAME = 'plip-db';
const DB_VERSION = 4;

const STORES = {
  BOOKS: 'books',
  CHAPTERS: 'chapters',
  COLLECTIONS: 'collections',
  ANNOTATIONS: 'annotations',
  BOOKMARKS: 'bookmarks',
  AI_CHATS: 'ai_chats',
  KV: 'kv',
  ORIGINAL_PDFS: 'original_pdfs',
  ORIGINAL_FILES: 'original_files',
} as const;

/**
 * Raised after a local library mutation has been committed. The cloud-sync
 * hook listens for this event so every import path uses the same sync trigger.
 * Cloud apply paths write their stores directly and therefore do not raise it.
 */
export const LOCAL_LIBRARY_MUTATION_EVENT = 'plip:library-local-mutation';

export type LocalLibraryMutationKind = 'book.created' | 'book.updated' | 'annotation.updated' | 'bookmark.updated' | 'translation.updated';

function notifyLocalLibraryMutation(
  kind: LocalLibraryMutationKind,
  bookId?: string,
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(LOCAL_LIBRARY_MUTATION_EVENT, {
    detail: { kind, bookId },
  }));
}

let dbPromise: Promise<IDBDatabase> | null = null;
let pendingNativeLibraryOperation: Promise<unknown> = Promise.resolve();
const utf8Decoder = new TextDecoder();

type NativeJsonBytes = ArrayBuffer | Uint8Array | number[];
type NativeJsonRows = NativeJsonBytes | string[];

function decodeNativeEntry<T>(raw: NativeJsonBytes | string | null): T | undefined {
  if (typeof raw === 'string') return raw ? JSON.parse(raw) as T : undefined;
  if (raw === null) return undefined;
  const bytes = Array.isArray(raw) ? new Uint8Array(raw) : raw;
  return bytes.byteLength ? JSON.parse(utf8Decoder.decode(bytes)) as T : undefined;
}

function decodeNativeRows<T>(raw: NativeJsonRows): T[] {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return [];
    if (typeof raw[0] === 'string') return (raw as string[]).map(row => JSON.parse(row) as T);
    return JSON.parse(utf8Decoder.decode(new Uint8Array(raw as number[]))) as T[];
  }
  return JSON.parse(utf8Decoder.decode(raw)) as T[];
}

// Native book imports write chapters in batches to keep each IPC message small.
function queueNativeLibraryOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = pendingNativeLibraryOperation.then(operation);
  pendingNativeLibraryOperation = result.catch(() => {});
  return result;
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORES.BOOKS)) {
        db.createObjectStore(STORES.BOOKS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.CHAPTERS)) {
        const chapterStore = db.createObjectStore(STORES.CHAPTERS, { keyPath: 'id' });
        chapterStore.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.COLLECTIONS)) {
        db.createObjectStore(STORES.COLLECTIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.ANNOTATIONS)) {
        const annoStore = db.createObjectStore(STORES.ANNOTATIONS, { keyPath: 'id' });
        annoStore.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.BOOKMARKS)) {
        const bmStore = db.createObjectStore(STORES.BOOKMARKS, { keyPath: 'id' });
        bmStore.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.AI_CHATS)) {
        db.createObjectStore(STORES.AI_CHATS, { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains(STORES.KV)) {
        db.createObjectStore(STORES.KV, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORES.ORIGINAL_PDFS)) {
        db.createObjectStore(STORES.ORIGINAL_PDFS);
      }
      if (!db.objectStoreNames.contains(STORES.ORIGINAL_FILES)) {
        db.createObjectStore(STORES.ORIGINAL_FILES, { keyPath: 'bookId' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      blocked = true;
      reject(new Error(translate("书架正在更新，请稍后重试。")));
    };
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function sortAnnotations(items: Annotation[]): Annotation[] {
  return items.sort((a, b) => {
    if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
    if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
    return a.startOffset - b.startOffset;
  });
}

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

/**
 * Replace a media book's chapters with subtitle-derived blocks and persist.
 * Keeps the book meta (id/cover/progress) intact; RAG reindexes via pending flag.
 */
export async function saveMediaSubtitleChapters(
  bookId: string,
  chapters: ChapterData[],
): Promise<void> {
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
  const tx = db.transaction(STORES.CHAPTERS, 'readwrite');
  // Remove existing chapters of this book, then insert the new set.
  const store = tx.objectStore(STORES.CHAPTERS);
  const index = store.index('bookId');
  const cursorReq = index.openKeyCursor(IDBKeyRange.only(bookId));
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (cursor) {
      store.delete(cursor.primaryKey);
      cursor.continue();
    }
  };
  await txDone(tx);
  const tx2 = db.transaction(STORES.CHAPTERS, 'readwrite');
  for (const chapter of chapters) {
    tx2.objectStore(STORES.CHAPTERS).put(chapter);
  }
  await txDone(tx2);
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
  const { externalizeBookImages } = await import('../native/bookAssets');
  const stored = await Promise.all(chapters.map(async (chapter) => ({
    ...chapter,
    blocks: await externalizeBookImages(bookId, chapter.blocks),
  })));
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
    const clear = db.transaction(STORES.CHAPTERS, 'readwrite');
    const store = clear.objectStore(STORES.CHAPTERS);
    const cursorReq = store.index('bookId').openKeyCursor(IDBKeyRange.only(bookId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    await txDone(clear);
    const write = db.transaction(STORES.CHAPTERS, 'readwrite');
    for (const chapter of stored) write.objectStore(STORES.CHAPTERS).put(chapter);
    await txDone(write);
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
    const { externalizeBookImages } = await import('../native/bookAssets');
    const stored = await Promise.all(
      chapters.map((chapter) => externalizeBookImages(meta.id, chapter.blocks)
        .then((blocks) => ({ ...chapter, blocks }))),
    );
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
            replaceExisting: true,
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

  const db = await openDB();
  const tx = db.transaction([STORES.BOOKS, STORES.CHAPTERS, STORES.ORIGINAL_PDFS, STORES.ORIGINAL_FILES], 'readwrite');
  tx.objectStore(STORES.BOOKS).put(meta);
  if (original) tx.objectStore(STORES.ORIGINAL_PDFS).put(original, meta.id);
  if (source && ORIGINAL_FILE_FORMATS.has(meta.format)) {
    tx.objectStore(STORES.ORIGINAL_FILES).put({ bookId: meta.id, ext: meta.format, blob: source });
  }
  const chapterStore = tx.objectStore(STORES.CHAPTERS);
  for (const ch of chapters) chapterStore.put(ch);
  await txDone(tx);
  onProgress?.(1);
  notifyLocalLibraryMutation('book.created', meta.id);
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
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.COLLECTIONS, 'readwrite');
  tx.objectStore(STORES.COLLECTIONS).put(collection);
  await txDone(tx);
}

export async function deleteCollection(collectionId: string): Promise<void> {
  if (isTauriApp()) {
    await queueNativeLibraryOperation(() => invoke('db_delete_collection', { collectionId }));
    return;
  }
  const db = await openDB();
  const tx = db.transaction(STORES.COLLECTIONS, 'readwrite');
  tx.objectStore(STORES.COLLECTIONS).delete(collectionId);
  await txDone(tx);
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
    return;
  }

  const db = await openDB();
  const tx = db.transaction(syncStores, 'readwrite');
  deleteIndexedBook(tx, bookId);
  await txDone(tx);
}

const syncStores = [STORES.BOOKS, STORES.CHAPTERS, STORES.COLLECTIONS, STORES.ANNOTATIONS, STORES.BOOKMARKS,
  STORES.AI_CHATS, STORES.ORIGINAL_PDFS, STORES.ORIGINAL_FILES, STORES.KV];

function deleteIndexedBook(tx: IDBTransaction, bookId: string) {
  tx.objectStore(STORES.BOOKS).delete(bookId);
  tx.objectStore(STORES.AI_CHATS).delete(bookId);
  tx.objectStore(STORES.ORIGINAL_PDFS).delete(bookId);
  tx.objectStore(STORES.ORIGINAL_PDFS).delete(`media:${bookId}`);
  tx.objectStore(STORES.ORIGINAL_FILES).delete(bookId);
  const translationKey = bookTranslationPrefix(bookId);
  tx.objectStore(STORES.KV).delete(IDBKeyRange.bound(translationKey, translationKey + '\uffff'));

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

async function readIndexedLibrary(tx: IDBTransaction) {
  const [books, chapters, annotations, bookmarks, kvRows] = await Promise.all([
    reqToPromise<BookMeta[]>(tx.objectStore(STORES.BOOKS).getAll()),
    reqToPromise<ChapterData[]>(tx.objectStore(STORES.CHAPTERS).getAll()),
    reqToPromise<Annotation[]>(tx.objectStore(STORES.ANNOTATIONS).getAll()),
    reqToPromise<Bookmark[]>(tx.objectStore(STORES.BOOKMARKS).getAll()),
    reqToPromise<{ key: string; value: unknown }[]>(tx.objectStore(STORES.KV).getAll()),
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
  return { entries, privateBooks };
}

type IndexedLibrary = Awaited<ReturnType<typeof readIndexedLibrary>>;

export async function readWebSyncLibrary(account: string) {
  const db = await openDB();
  const tx = db.transaction(syncStores, 'readwrite');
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
  for (const [key, value] of changes) {
    if (!value) {
      if (key.startsWith('b:')) deleteIndexedBook(tx, key.slice(2));
      else if (key.startsWith('a:')) tx.objectStore(STORES.ANNOTATIONS).delete(key.slice(2));
      else if (key.startsWith('m:')) tx.objectStore(STORES.BOOKMARKS).delete(key.slice(2));
      else if (key.startsWith('t:')) kv.delete(key.slice(2));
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
    } else if (value.kind === 'translation') {
      kv.put({ key: value.key, value: value.value });
    } else {
      tx.objectStore(value.kind === 'annotation' ? STORES.ANNOTATIONS : STORES.BOOKMARKS).put(value.value);
    }
  }
  kv.put({ key: before.key, value: next });
  await done;
  for (const [key] of changes) {
    if (key.startsWith('b:')) invalidateBookChapterCache(key.slice(2));
  }
  return true;
}

const CHAPTER_CACHE_MAX = 48;
const CHAPTER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const chapterCache = new Map<string, { chapter: ChapterData; size: number }>();
let chapterCacheBytes = 0;
const chapterRequests = new Map<string, Promise<ChapterData | undefined>>();
const fullChapterRequests = new Map<string, Promise<ChapterData[]>>();
let fullChaptersCache: { bookId: string; chapters: ChapterData[] } | null = null;
export type ComicPageBlocks = number[][];
const comicLayoutCache = new Map<string, Promise<ComicPageBlocks | undefined>>();

function estimatedChapterSize(chapter: ChapterData) {
  // Imported images are data URLs. Their encoded strings are often much larger
  // than the rest of the chapter, even before image decoding.
  let size = 128 + chapter.blocks.length * 128;
  for (const block of chapter.blocks) {
    if (block.type === 'image' || block.type === 'video') size += block.src.length * 2;
    else if (block.type === 'table') {
      size += block.headers.reduce((a, b) => a + b.length * 2, 0);
      size += block.rows.reduce((a, row) => a + row.reduce((x, c) => x + c.length * 2, 0), 0);
    }
    else if ('text' in block) size += block.text.length * 2;
  }
  return size;
}

function forgetChapter(key: string) {
  const entry = chapterCache.get(key);
  if (entry) {
    chapterCacheBytes -= entry.size;
    chapterCache.delete(key);
  }
}

function rememberChapter(bookId: string, chapter: ChapterData) {
  const key = `${bookId}:${chapter.index}`;
  const size = estimatedChapterSize(chapter);
  forgetChapter(key);
  if (size > CHAPTER_CACHE_MAX_BYTES) return;
  chapterCache.set(key, { chapter, size });
  chapterCacheBytes += size;
  while (chapterCache.size > CHAPTER_CACHE_MAX || chapterCacheBytes > CHAPTER_CACHE_MAX_BYTES) {
    const oldest = chapterCache.keys().next().value;
    if (oldest === undefined) break;
    forgetChapter(oldest);
  }
}

function invalidateBookChapterCache(bookId?: string) {
  if (!bookId) {
    chapterCache.clear();
    chapterCacheBytes = 0;
    chapterRequests.clear();
    fullChapterRequests.clear();
    fullChaptersCache = null;
    comicLayoutCache.clear();
    return;
  }
  if (fullChaptersCache?.bookId === bookId) fullChaptersCache = null;
  comicLayoutCache.delete(bookId);
  fullChapterRequests.delete(bookId);
  const prefix = `${bookId}:`;
  for (const key of chapterCache.keys()) {
    if (key.startsWith(prefix)) forgetChapter(key);
  }
  for (const key of chapterRequests.keys()) {
    if (key.startsWith(prefix)) chapterRequests.delete(key);
  }
}

export function getCachedAllChaptersForBook(bookId: string): ChapterData[] | null {
  return fullChaptersCache?.bookId === bookId ? fullChaptersCache.chapters : null;
}

async function readIndexedComicPageBlocks(book: BookMeta): Promise<ComicPageBlocks | undefined> {
  const db = await openDB();
  const index = db.transaction(STORES.CHAPTERS, 'readonly').objectStore(STORES.CHAPTERS).index('bookId');
  return new Promise((resolve, reject) => {
    const request = index.openCursor(IDBKeyRange.only(book.id));
    const result: ComicPageBlocks = new Array(book.totalChapters);
    let chapters = 0;
    let pages = 0;
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(chapters === book.totalChapters && pages >= 2 ? result : undefined);
        return;
      }
      const chapter = cursor.value as ChapterData;
      const images = comicImagesInChapter(chapter, book.title);
      if (!images || !Number.isInteger(chapter.index) ||
          chapter.index < 0 || chapter.index >= book.totalChapters || result[chapter.index]) {
        resolve(undefined);
        return;
      }
      result[chapter.index] = images;
      chapters += 1;
      pages += images.length;
      cursor.continue();
    };
  });
}

export async function getComicPageBlocks(book: BookMeta): Promise<ComicPageBlocks | undefined> {
  // These formats can be either text ebooks or picture-only comics/scanned books. Skip the
  // storage scan for ordinary books using the already loaded contents metadata.
  if (book.format !== 'epub' && book.format !== 'mobi' && book.format !== 'fb2' &&
      book.format !== 'pdf' && bookConversionTool(book.format) !== 'calibre') return;
  if (book.totalChapters < 1 || book.toc.length !== book.totalChapters ||
    book.toc.some(chapter => chapter.charCount % IMAGE_PAGE_WEIGHT > 48)) return;

  const cached = comicLayoutCache.get(book.id);
  if (cached) return cached;
  const read = isTauriApp()
    ? invoke<ComicPageBlocks | null>('db_get_comic_page_blocks', {
      bookId: book.id, bookTitle: book.title, chapterCount: book.totalChapters,
    }).then(layout => layout ?? undefined)
    : readIndexedComicPageBlocks(book);
  const pending = read.catch(error => {
    if (comicLayoutCache.get(book.id) === pending) comicLayoutCache.delete(book.id);
    console.warn('Could not identify comic pages', error);
    return undefined;
  });
  comicLayoutCache.set(book.id, pending);
  if (comicLayoutCache.size > 8) {
    const oldest = comicLayoutCache.keys().next().value;
    if (oldest !== undefined) comicLayoutCache.delete(oldest);
  }
  return pending;
}

export async function getBookChapter(bookId: string, chapterIndex: number): Promise<ChapterData | undefined> {
  const cachedFull = getCachedAllChaptersForBook(bookId);
  if (cachedFull) {
    const found = cachedFull[chapterIndex]?.index === chapterIndex
      ? cachedFull[chapterIndex]
      : cachedFull.find(item => item.index === chapterIndex);
    if (found) return found;
  }
  const cacheKey = `${bookId}:${chapterIndex}`;
  const cached = chapterCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order.
    chapterCache.delete(cacheKey);
    chapterCache.set(cacheKey, cached);
    return cached.chapter;
  }

  const pending = chapterRequests.get(cacheKey);
  if (pending) return pending;
  const request = readBookChapter(bookId, chapterIndex, cacheKey).then(chapter => {
    if (chapter && chapterRequests.get(cacheKey) === request) rememberChapter(bookId, chapter);
    return chapter;
  }).finally(() => {
    if (chapterRequests.get(cacheKey) === request) chapterRequests.delete(cacheKey);
  });
  chapterRequests.set(cacheKey, request);
  return request;
}

async function readBookChapter(bookId: string, chapterIndex: number, cacheKey: string): Promise<ChapterData | undefined> {
  if (isTauriApp()) {
    const row = await invoke<NativeJsonBytes | string | null>('db_get_chapter', { bookId, chapterIndex });
    return decodeNativeEntry<ChapterData>(row);
  }
  const db = await openDB();
  const store = db.transaction(STORES.CHAPTERS, 'readonly').objectStore(STORES.CHAPTERS);
  const chapter = await reqToPromise<ChapterData | undefined>(store.get(cacheKey));
  if (chapter?.bookId === bookId && chapter.index === chapterIndex) {
    return chapter;
  }

  // Older chapter records may use a different primary key.
  return (await getAllChaptersForBook(bookId)).find(item => item.index === chapterIndex);
}

export async function getAllChaptersForBook(bookId: string): Promise<ChapterData[]> {
  const cached = getCachedAllChaptersForBook(bookId);
  if (cached) return cached;
  const pending = fullChapterRequests.get(bookId);
  if (pending) return pending;
  const request = readAllBookChapters(bookId).then(chapters => {
    if (fullChapterRequests.get(bookId) === request) {
      let size = 0;
      for (const chapter of chapters) {
        size += estimatedChapterSize(chapter);
        if (size > CHAPTER_CACHE_MAX_BYTES) return chapters;
      }
      fullChaptersCache = { bookId, chapters };
    }
    return chapters;
  }).finally(() => {
    if (fullChapterRequests.get(bookId) === request) fullChapterRequests.delete(bookId);
  });
  fullChapterRequests.set(bookId, request);
  return request;
}

async function readAllBookChapters(bookId: string): Promise<ChapterData[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonRows>('db_get_chapters_for_book', { bookId });
    return decodeNativeRows<ChapterData>(raw).sort((a, b) => a.index - b.index);
  }
  const db = await openDB();
  const tx = db.transaction(STORES.CHAPTERS, 'readonly');
  const index = tx.objectStore(STORES.CHAPTERS).index('bookId');
  return (await reqToPromise<ChapterData[]>(index.getAll(IDBKeyRange.only(bookId))))
    .sort((a, b) => a.index - b.index);
}

export async function getAnnotationsForBook(bookId: string): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_annotations', { bookId });
    return sortAnnotations(decodeNativeRows<Annotation>(rows));
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readonly');
  const index = tx.objectStore(STORES.ANNOTATIONS).index('bookId');
  const items = await reqToPromise<Annotation[]>(index.getAll(IDBKeyRange.only(bookId)));
  return sortAnnotations(items);
}

export async function getAllAnnotations(): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_annotations', { bookId: null });
    return decodeNativeRows<Annotation>(rows)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readonly');
  const items = await reqToPromise<Annotation[]>(tx.objectStore(STORES.ANNOTATIONS).getAll());
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveAnnotation(annotation: Annotation): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_annotation', {
      id: annotation.id,
      bookId: annotation.bookId,
      dataJson: JSON.stringify(annotation),
    });
    notifyLocalLibraryMutation('annotation.updated', annotation.bookId);
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).put(annotation);
  await txDone(tx);
  notifyLocalLibraryMutation('annotation.updated', annotation.bookId);
}

export async function deleteAnnotation(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_annotation', { id });
    notifyLocalLibraryMutation('annotation.updated');
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).delete(id);
  await txDone(tx);
  notifyLocalLibraryMutation('annotation.updated');
}

export async function getBookmarksForBook(bookId: string): Promise<Bookmark[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_bookmarks', { bookId });
    return decodeNativeRows<Bookmark>(rows)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readonly');
  const index = tx.objectStore(STORES.BOOKMARKS).index('bookId');
  const items = await reqToPromise<Bookmark[]>(index.getAll(IDBKeyRange.only(bookId)));
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveBookmark(bookmark: Bookmark): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_bookmark', {
      id: bookmark.id,
      bookId: bookmark.bookId,
      dataJson: JSON.stringify(bookmark),
    });
    notifyLocalLibraryMutation('bookmark.updated', bookmark.bookId);
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).put(bookmark);
  await txDone(tx);
  notifyLocalLibraryMutation('bookmark.updated', bookmark.bookId);
}

export async function deleteBookmark(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_bookmark', { id });
    notifyLocalLibraryMutation('bookmark.updated');
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).delete(id);
  await txDone(tx);
  notifyLocalLibraryMutation('bookmark.updated');
}

export async function getAiChat(bookId: string): Promise<AiChatMessage[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonBytes | string | null>('db_get_ai_chat', { bookId });
    return decodeNativeEntry<AiChatMessage[]>(raw) ?? [];
  }

  const db = await openDB();
  const tx = db.transaction(STORES.AI_CHATS, 'readonly');
  const row = await reqToPromise<{ bookId: string; messages: AiChatMessage[] } | undefined>(
    tx.objectStore(STORES.AI_CHATS).get(bookId)
  );
  return row?.messages ?? [];
}

export async function saveAiChat(bookId: string, messages: AiChatMessage[]): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_ai_chat', {
      bookId,
      dataJson: JSON.stringify(messages),
    });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.AI_CHATS, 'readwrite');
  tx.objectStore(STORES.AI_CHATS).put({ bookId, messages });
  await txDone(tx);
}

const GLOBAL_AGENT_CHAT_KEY = '__global_agent__';

export async function getAgentHistory(): Promise<AgentMessage[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonBytes | string | null>('db_get_ai_chat', { bookId: GLOBAL_AGENT_CHAT_KEY });
    return decodeNativeEntry<AgentMessage[]>(raw) ?? [];
  }
  const saved = await getKV<AgentMessage[]>(GLOBAL_AGENT_CHAT_KEY);
  return saved ?? [];
}

/**
 * Test seam for the key-value store.
 *
 * The desktop task queue lives entirely in one KV entry that every device
 * syncs through the cloud, so an end-to-end test needs two devices that share
 * a cloud but not a local database. Tests install a backend here and let the
 * production code path run unchanged; without it, every test of the task
 * flow would have to re-implement the queue by hand and would therefore
 * prove nothing about the code the app actually runs.
 */
export interface KvBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

let kvBackendOverride: KvBackend | null = null;

export function setKvBackendOverride(backend: KvBackend | null): void {
  kvBackendOverride = backend;
}

export async function getKV<T>(key: string): Promise<T | undefined> {
  // The override wins over the native path: a test that pretends to be the
  // desktop still needs its own storage, not the machine's real database.
  if (kvBackendOverride) {
    return (await kvBackendOverride.get(key)) as T | undefined;
  }

  if (isTauriApp()) {
    const raw = await invoke<string | null>('db_get_kv', { key });
    return raw ? (JSON.parse(raw) as T) : undefined;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.KV, 'readonly');
  const row = await reqToPromise<{ key: string; value: T } | undefined>(
    tx.objectStore(STORES.KV).get(key)
  );
  return row?.value;
}

export async function setKV<T>(key: string, value: T): Promise<void> {
  if (kvBackendOverride) {
    await kvBackendOverride.set(key, value);
    return;
  }

  if (isTauriApp()) {
    await invoke('db_set_kv', { key, value: JSON.stringify(value) });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.KV, 'readwrite');
  tx.objectStore(STORES.KV).put({ key, value });
  await txDone(tx);
}

const DEFAULT_TRANSLATION_PREFERENCES_KEY = 'default_translation_preferences_v1';
const DESKTOP_COMPUTE_JOBS_KEY = 'desktop_compute_jobs_v1';

export function getDefaultTranslationPreferences() {
  return getKV<DefaultTranslationPreferences>(DEFAULT_TRANSLATION_PREFERENCES_KEY);
}

export async function saveDefaultTranslationPreferences(preferences: DefaultTranslationPreferences) {
  await setKV(DEFAULT_TRANSLATION_PREFERENCES_KEY, preferences);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('plip:translation-defaults-changed'));
  }
}

export function getDesktopComputeJobsStore() {
  return getKV<unknown>(DESKTOP_COMPUTE_JOBS_KEY);
}

export async function saveDesktopComputeJobsStore(store: unknown) {
  await setKV(DESKTOP_COMPUTE_JOBS_KEY, store);
}

function bookTranslationPrefix(bookId: string) {
  return `book_translation_v1:${Array.from(bookId).length}:${bookId}:`;
}

export function getBookTranslationPreferences(bookId: string) {
  return getKV<BookTranslationPreferences>(bookTranslationPrefix(bookId) + 'preferences');
}

export async function saveBookTranslationPreferences(bookId: string, preferences: BookTranslationPreferences) {
  await setKV(bookTranslationPrefix(bookId) + 'preferences', preferences);
  notifyLocalLibraryMutation('translation.updated', bookId);
}

export function getChapterTranslation(bookId: string, chapterIndex: number, language: TranslationLanguage) {
  return getKV<ChapterTranslation>(bookTranslationPrefix(bookId) + language + ':' + chapterIndex);
}

export async function saveChapterTranslation(
  bookId: string,
  chapterIndex: number,
  language: TranslationLanguage,
  translation: ChapterTranslation,
  options?: { silent?: boolean },
) {
  await setKV(bookTranslationPrefix(bookId) + language + ':' + chapterIndex, translation);
  if (!options?.silent) notifyLocalLibraryMutation('translation.updated', bookId);
}

export async function getReaderSettings(): Promise<ReaderSettings> {
  type StoredSettings = Omit<Partial<ReaderSettings>, 'theme'> & { theme?: string; customPaperBg?: string };
  const { theme: previous, customPaperBg, ...saved } = await getKV<StoredSettings>('reader_settings') ?? {};
  const wasDark = previous === 'dark' || previous === 'amoled';
  const appAppearance = saved.appAppearance === 'light' || saved.appAppearance === 'dark'
    ? saved.appAppearance : wasDark ? 'dark' : 'light';
  let theme: ReaderSettings['theme'] = wasDark ? 'dark'
    : previous === 'sepia' || previous === 'green' ? 'sepia' : 'light';
  if (customPaperBg && /^#[0-9a-f]{6}$/i.test(customPaperBg)) {
    const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const target = rgb(customPaperBg);
    const distance = (id: ReaderSettings['theme']) =>
      rgb(READER_PAPER[id].bg).reduce((sum, channel, i) => sum + (channel - target[i]) ** 2, 0);
    theme = READER_THEMES.reduce((best, id) => distance(id) < distance(best) ? id : best, theme);
  }
  const accent = ACCENT_COLORS.find(color => color.id === saved.accent)?.id ?? 'blue';
  return { ...DEFAULT_READER_SETTINGS, ...saved, theme, appAppearance, accent };
}

export async function saveReaderSettings(settings: ReaderSettings): Promise<void> {
  await setKV('reader_settings', settings);
}

export async function getAiSettings(): Promise<AiSettings> {
  const saved = await getKV<Partial<AiSettings> & { mode?: string }>('ai_settings');
  const { mode: _oldMode, ...settings } = saved ?? {};
  if (!settings.embeddingEnabled && (!settings.embeddingPreset || settings.embeddingPreset === 'none') &&
      !settings.embeddingApiKey && settings.embeddingBaseUrl === 'https://api.siliconflow.cn/v1' &&
      settings.embeddingModel === 'BAAI/bge-m3') {
    settings.embeddingBaseUrl = '';
    settings.embeddingModel = '';
  }
  const chat = { baseUrl: settings.baseUrl ?? '', model: settings.model ?? '', apiKey: settings.apiKey ?? '' };
  const configured = Object.values(chat).some(value => value.trim());
  return { ...DEFAULT_AI_SETTINGS, ...settings, ...(configured ? chat : MAGPIE_CHAT_DEFAULTS) };
}

export async function saveAiSettings(settings: AiSettings): Promise<void> {
  await setKV('ai_settings', settings);
}

export async function getTtsSettings(): Promise<TtsSettings> {
  const saved = await getKV<Partial<TtsSettings>>('tts_settings');
  const defaults = DEFAULT_TTS_SETTINGS;
  const customLocalVoices = Array.isArray(saved?.customLocalVoices) ? saved.customLocalVoices : undefined;
  const localQuality = saved?.localQuality === 'fast' || saved?.localQuality === 'balanced' || saved?.localQuality === 'high'
    ? saved.localQuality
    : defaults.localQuality;
  const sentencePauseMs = saved?.sentencePauseMs === 0 || saved?.sentencePauseMs === 120 || saved?.sentencePauseMs === 300
    ? saved.sentencePauseMs
    : defaults.sentencePauseMs;
  const resolvedLocalVoice = getLocalVoiceById(saved?.localVoice ?? defaults.localVoice, customLocalVoices).id;
  const migratedFromEn = isEnglishLocalVoice(resolvedLocalVoice);
  const localVoice = migratedFromEn ? defaults.localVoice : resolvedLocalVoice;
  const rawLocalEnglishVoice = saved?.localEnglishVoice ?? (migratedFromEn ? resolvedLocalVoice : defaults.localEnglishVoice);
  const localEnglishVoice = isEnglishLocalVoice(rawLocalEnglishVoice)
    ? rawLocalEnglishVoice
    : (defaults.localEnglishVoice ?? 'british-male');
  return {
    engine: saved?.engine === 'local_zipvoice' ? 'local_zipvoice' : defaults.engine,
    edgeVoice: getEdgeVoiceById(saved?.edgeVoice ?? defaults.edgeVoice).id,
    localVoice,
    localEnglishVoice,
    localPromptText: typeof saved?.localPromptText === 'string' ? saved.localPromptText : defaults.localPromptText,
    localPromptName: typeof saved?.localPromptName === 'string' ? saved.localPromptName : defaults.localPromptName,
    localQuality,
    customLocalVoices,
    rate: saved?.rate ?? defaults.rate,
    sentencePauseMs,
  };
}

export async function saveTtsSettings(settings: TtsSettings): Promise<void> {
  await setKV('tts_settings', settings);
}

// The reading history belongs to the device now that no account keys it.
export const LOCAL_READING_STATS_KEY = 'daily_stats:local';

export async function getDailyStats(key: string): Promise<DailyReadingStats[]> {
  return (await getKV<DailyReadingStats[]>(key)) ?? [];
}

// The history lived under a single key before it followed the account. Move it
// to the local key once, so the streak survives the switch.
export async function migrateLegacyDailyStats(): Promise<void> {
  const local = await getKV<DailyReadingStats[]>(LOCAL_READING_STATS_KEY);
  if (local) return;
  const legacy = await getKV<DailyReadingStats[]>('daily_stats');
  if (!legacy) return;
  await setKV(LOCAL_READING_STATS_KEY, legacy);
}

let pendingReadingStatsUpdate: Promise<unknown> = Promise.resolve();

export function addTodayReadingSeconds(key: string, seconds: number): Promise<DailyReadingStats[]> {
  const today = getLocalDateKey();
  if (isTauriApp()) return invoke('db_add_reading_seconds', { key, date: today, seconds });
  const update = pendingReadingStatsUpdate.then(async () => {
    const stats = await getDailyStats(key);
    if (seconds <= 0) return stats;
    const existing = stats.find((day) => day.date === today);
    if (existing) {
      existing.seconds += seconds;
    } else {
      stats.push({ date: today, seconds });
    }
    await setKV(key, stats);
    return stats;
  });
  pendingReadingStatsUpdate = update.catch(() => {});
  return update;
}

export function formatNotesAsMarkdown(
  book: BookMeta,
  annotations: Annotation[],
  bookmarks: Bookmark[]
): string {
  const lines: string[] = [];
  lines.push(translate("# 《{title}》读书笔记", { title: book.title }));
  lines.push('');
  lines.push(translate("- **作者**：{author}", { author: formatBookAuthor(book.author) }));
  lines.push(translate("- **阅读进度**：{value1}%", { value1: Math.round(book.progress.percent) }));
  lines.push(translate("- **划线与想法**：{length} 条", { length: annotations.length }));
  lines.push(translate("- **导出时间**：{value1}", { value1: formatDate(Date.now(), { dateStyle: "medium", timeStyle: "short" }) }));
  lines.push('');
  lines.push('---');
  lines.push('');

  const byChapter = new Map<number, { title: string; items: Annotation[] }>();
  for (const anno of sortAnnotations([...annotations])) {
    const entry = byChapter.get(anno.chapterIndex) ?? {
      title: anno.chapterTitle || chapterTitle(anno.chapterIndex),
      items: [],
    };
    entry.items.push(anno);
    byChapter.set(anno.chapterIndex, entry);
  }

  for (const [, group] of [...byChapter.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`## ${group.title}`);
    lines.push('');
    for (const item of group.items) {
      lines.push(`> ${item.quote.replace(/\n/g, '\n> ')}`);
      lines.push('');
      for (const t of item.thoughts) {
        const tag = t.isAi ? translate("AI 伴读") : translate("想法");
        lines.push(`**${tag}**：${t.content}`);
        lines.push('');
      }
    }
  }

  if (bookmarks.length > 0) {
    lines.push(translate("## 书签"));
    lines.push('');
    for (const bm of bookmarks) {
      lines.push(`- **${bm.chapterTitle}**：${bm.excerpt}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function searchAllBooksText(query: string, limit = 80, bookIds?: string[]): Promise<GlobalSearchHit[]> {
  const q = query.trim();
  const maxHits = Math.min(200, Math.trunc(limit));
  if (!q || !(maxHits > 0) || bookIds?.length === 0) return [];
  if (isTauriApp()) {
    return invoke<GlobalSearchHit[]>('db_search_all_chapters', { query: q, limit: maxHits, bookIds });
  }
  const ids = new Set(bookIds ?? (await getAllBooks()).map(book => book.id));
  const foldedQuery = foldSearchText(q);
  const hits: GlobalSearchHit[] = [];
  for (const bookId of ids) {
    const chs = await getAllChaptersForBook(bookId);
    for (const ch of chs) {
      for (let i = 0; i < ch.blocks.length; i++) {
        const blk = ch.blocks[i];
        if (!('text' in blk)) continue;
        const match = findSearchMatch(blk.text, foldedQuery);
        if (!match) continue;
        hits.push({ bookId, chapterIndex: ch.index, chapterTitle: ch.title, blockIndex: i, ...match });
        if (hits.length >= maxHits) return hits;
      }
    }
  }
  return hits;
}
