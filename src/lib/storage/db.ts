import { formatBookAuthor } from '../i18n/libraryLabels';
import { formatDate, translate } from '../i18n';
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
  DailyReadingStats,
  GlobalSearchHit,
  ReaderSettings,
  TtsSettings,
} from '../../types/book';
import {
  DEFAULT_AI_SETTINGS,
  MAGPIE_CHAT_DEFAULTS,
  DEFAULT_READER_SETTINGS,
  READER_PAPER,
  READER_THEMES,
  DEFAULT_TTS_SETTINGS,
} from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { getEdgeVoiceById } from '../audio/edgeVoices';
import { getLocalVoiceById } from '../audio/localVoices';
import { findSearchMatch, foldSearchText } from '../text/librarySearch';
import { getLocalDateKey } from '../utils';
import type { BookTranslationPreferences, ChapterTranslation, DefaultTranslationPreferences, TranslationLanguage } from '../ai/bookTranslation';
import { recordKey, type LibraryChanges, type LibraryEntries, type LibraryRecord, type SyncBaseline, type SyncFingerprints } from './cloudLibrary';

const DB_NAME = 'plip-db';
const DB_VERSION = 2;

const STORES = {
  BOOKS: 'books',
  CHAPTERS: 'chapters',
  ANNOTATIONS: 'annotations',
  BOOKMARKS: 'bookmarks',
  AI_CHATS: 'ai_chats',
  KV: 'kv',
  ORIGINAL_PDFS: 'original_pdfs',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;
let pendingNativeLibraryOperation: Promise<unknown> = Promise.resolve();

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

export async function saveBookWithChapters(meta: BookMeta, chapters: ChapterData[], source?: File): Promise<void> {
  invalidateBookChapterCache(meta.id);
  const original = meta.format === 'pdf' ? source : undefined;
  if (isTauriApp()) {
    const metadata = {
      updatedAt: meta.lastReadAt ?? meta.addedAt,
      json: JSON.stringify(meta),
    };
    const BATCH_SIZE = 4;
    await queueNativeLibraryOperation(async () => {
      let saved = false;
      try {
        for (let i = 0; i < Math.max(1, chapters.length); i += BATCH_SIZE) {
          const batch = chapters.slice(i, i + BATCH_SIZE);
          await invoke('db_save_book_with_chapters', {
            bookId: meta.id,
            metadata: i === 0 ? metadata : null,
            chapters: batch.map((c) => [c.id, c.index, JSON.stringify(c)]),
          });
          saved = true;
        }
        if (original) await saveOriginalPdf(meta.id, original);
      } catch (error) {
        if (saved) {
          await invoke('db_delete_book', { bookId: meta.id }).catch(cleanupError => {
            console.error('Could not clean up a partial book import', cleanupError);
          });
        }
        throw error;
      }
    });
    // Auto-build native SQLite RAG semantic index immediately in background
    invoke<number>('rag_index_book', { bookId: meta.id }).catch(() => {});
    return;
  }

  const db = await openDB();
  const tx = db.transaction([STORES.BOOKS, STORES.CHAPTERS, STORES.ORIGINAL_PDFS], 'readwrite');
  tx.objectStore(STORES.BOOKS).put(meta);
  if (original) tx.objectStore(STORES.ORIGINAL_PDFS).put(original, meta.id);
  const chapterStore = tx.objectStore(STORES.CHAPTERS);
  for (const ch of chapters) chapterStore.put(ch);
  await txDone(tx);
}

export async function getAllBooks(): Promise<BookMeta[]> {
  if (isTauriApp()) {
    const rows = await invoke<string[]>('db_get_all_books');
    return rows
      .map((s) => JSON.parse(s) as BookMeta)
      .sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKS, 'readonly');
  const books = await reqToPromise<BookMeta[]>(tx.objectStore(STORES.BOOKS).getAll());
  return books.sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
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
    return row ? JSON.parse(row) as BookMeta : undefined;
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

const syncStores = [STORES.BOOKS, STORES.CHAPTERS, STORES.ANNOTATIONS, STORES.BOOKMARKS,
  STORES.AI_CHATS, STORES.ORIGINAL_PDFS, STORES.KV];

function deleteIndexedBook(tx: IDBTransaction, bookId: string) {
  tx.objectStore(STORES.BOOKS).delete(bookId);
  tx.objectStore(STORES.AI_CHATS).delete(bookId);
  tx.objectStore(STORES.ORIGINAL_PDFS).delete(bookId);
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
  const [books, chapters, annotations, bookmarks] = await Promise.all([
    reqToPromise<BookMeta[]>(tx.objectStore(STORES.BOOKS).getAll()),
    reqToPromise<ChapterData[]>(tx.objectStore(STORES.CHAPTERS).getAll()),
    reqToPromise<Annotation[]>(tx.objectStore(STORES.ANNOTATIONS).getAll()),
    reqToPromise<Bookmark[]>(tx.objectStore(STORES.BOOKMARKS).getAll()),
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
    if (meta.totalChapters !== content.length) throw new Error('incomplete_cloud_library');
    add({ kind: 'book', meta, chapters: content });
  }
  for (const value of annotations) {
    if (entries.has('b:' + value.bookId)) add({ kind: 'annotation', value });
  }
  for (const value of bookmarks) {
    if (entries.has('b:' + value.bookId)) add({ kind: 'bookmark', value });
  }
  return { entries, privateBooks };
}

type IndexedLibrary = Awaited<ReturnType<typeof readIndexedLibrary>>;
const syncDeviceKey = 'cloud-sync:device';

export async function readWebSyncLibrary(account: string) {
  const db = await openDB();
  const tx = db.transaction(syncStores, 'readwrite');
  const done = txDone(tx);
  const kv = tx.objectStore(STORES.KV);
  const key = 'cloud-sync:baseline:' + account;
  const deviceRequest = kv.get(syncDeviceKey);
  const device = await new Promise<string>((resolve, reject) => {
    deviceRequest.onerror = () => reject(deviceRequest.error);
    deviceRequest.onsuccess = () => {
      const value: string = deviceRequest.result?.value ?? crypto.randomUUID();
      if (!deviceRequest.result) kv.put({ key: syncDeviceKey, value });
      resolve(value);
    };
  });
  const [library, row] = await Promise.all([
    readIndexedLibrary(tx),
    reqToPromise<{ value: SyncBaseline } | undefined>(kv.get(key)),
  ]);
  await done;
  return { ...library, key, device, baseline: row?.value ?? { records: {}, privateBooks: [] } };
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
      else tx.objectStore(key.startsWith('a:') ? STORES.ANNOTATIONS : STORES.BOOKMARKS).delete(key.slice(2));
    } else if (value.kind === 'book') {
      tx.objectStore(STORES.BOOKS).put(value.meta);
      const chapters = tx.objectStore(STORES.CHAPTERS);
      const previous = before.entries.get(key);
      if (previous?.kind === 'book') {
        const currentIds = new Set(value.chapters.map(chapter => chapter.id));
        for (const chapter of previous.chapters) {
          if (!currentIds.has(chapter.id)) chapters.delete(chapter.id);
        }
      }
      for (const chapter of value.chapters) chapters.put(chapter);
    } else {
      tx.objectStore(value.kind === 'annotation' ? STORES.ANNOTATIONS : STORES.BOOKMARKS).put(value.value);
    }
  }
  kv.put({ key: before.key, value: next });
  await done;
  return true;
}

const CHAPTER_CACHE_MAX = 48;
const chapterCache = new Map<string, ChapterData>();
let fullChaptersCache: { bookId: string; chapters: ChapterData[] } | null = null;
const utf8Decoder = new TextDecoder();

function rememberChapter(bookId: string, chapter: ChapterData) {
  const key = `${bookId}:${chapter.index}`;
  if (chapterCache.has(key)) chapterCache.delete(key);
  chapterCache.set(key, chapter);
  if (chapterCache.size > CHAPTER_CACHE_MAX) {
    const oldest = chapterCache.keys().next().value;
    if (oldest !== undefined) chapterCache.delete(oldest);
  }
}

export function invalidateBookChapterCache(bookId?: string) {
  if (!bookId) {
    chapterCache.clear();
    fullChaptersCache = null;
    return;
  }
  if (fullChaptersCache?.bookId === bookId) fullChaptersCache = null;
  const prefix = `${bookId}:`;
  for (const key of Array.from(chapterCache.keys())) {
    if (key.startsWith(prefix)) chapterCache.delete(key);
  }
}

export function getCachedAllChaptersForBook(bookId: string): ChapterData[] | null {
  return fullChaptersCache?.bookId === bookId ? fullChaptersCache.chapters : null;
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
    return cached;
  }

  if (isTauriApp()) {
    const row = await invoke<string | null>('db_get_chapter', { bookId, chapterIndex });
    const parsed = row ? JSON.parse(row) as ChapterData : undefined;
    if (parsed) rememberChapter(bookId, parsed);
    return parsed;
  }
  const db = await openDB();
  const store = db.transaction(STORES.CHAPTERS, 'readonly').objectStore(STORES.CHAPTERS);
  const chapter = await reqToPromise<ChapterData | undefined>(store.get(`${bookId}:${chapterIndex}`));
  if (chapter?.bookId === bookId && chapter.index === chapterIndex) {
    rememberChapter(bookId, chapter);
    return chapter;
  }

  // Older chapter records may use a different primary key.
  return (await getAllChaptersForBook(bookId)).find(item => item.index === chapterIndex);
}

export async function getAllChaptersForBook(bookId: string): Promise<ChapterData[]> {
  const cached = getCachedAllChaptersForBook(bookId);
  if (cached) return cached;

  let chapters: ChapterData[];
  if (isTauriApp()) {
    const raw = await invoke<ArrayBuffer | Uint8Array | string[]>('db_get_chapters_for_book', { bookId });
    if (Array.isArray(raw)) {
      chapters = raw.map((s) => JSON.parse(s) as ChapterData);
    } else {
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      chapters = JSON.parse(utf8Decoder.decode(bytes)) as ChapterData[];
    }
    chapters.sort((a, b) => a.index - b.index);
  } else {
    const db = await openDB();
    const tx = db.transaction(STORES.CHAPTERS, 'readonly');
    const index = tx.objectStore(STORES.CHAPTERS).index('bookId');
    chapters = (await reqToPromise<ChapterData[]>(index.getAll(IDBKeyRange.only(bookId))))
      .sort((a, b) => a.index - b.index);
  }
  fullChaptersCache = { bookId, chapters };
  return chapters;
}

export async function getAnnotationsForBook(bookId: string): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<string[]>('db_get_annotations', { bookId });
    return sortAnnotations(rows.map((s) => JSON.parse(s) as Annotation));
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readonly');
  const index = tx.objectStore(STORES.ANNOTATIONS).index('bookId');
  const items = await reqToPromise<Annotation[]>(index.getAll(IDBKeyRange.only(bookId)));
  return sortAnnotations(items);
}

export async function getAllAnnotations(): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<string[]>('db_get_annotations', { bookId: null });
    return rows
      .map((s) => JSON.parse(s) as Annotation)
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
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).put(annotation);
  await txDone(tx);
}

export async function deleteAnnotation(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_annotation', { id });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).delete(id);
  await txDone(tx);
}

export async function getBookmarksForBook(bookId: string): Promise<Bookmark[]> {
  if (isTauriApp()) {
    const rows = await invoke<string[]>('db_get_bookmarks', { bookId });
    return rows
      .map((s) => JSON.parse(s) as Bookmark)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readonly');
  const index = tx.objectStore(STORES.BOOKMARKS).index('bookId');
  const items = await reqToPromise<Bookmark[]>(index.getAll(IDBKeyRange.only(bookId)));
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getAllBookmarks(): Promise<Bookmark[]> {
  if (isTauriApp()) {
    const rows = await invoke<string[]>('db_get_bookmarks', { bookId: null });
    return rows.map((s) => JSON.parse(s) as Bookmark);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readonly');
  return reqToPromise<Bookmark[]>(tx.objectStore(STORES.BOOKMARKS).getAll());
}

export async function saveBookmark(bookmark: Bookmark): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_bookmark', {
      id: bookmark.id,
      bookId: bookmark.bookId,
      dataJson: JSON.stringify(bookmark),
    });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).put(bookmark);
  await txDone(tx);
}

export async function deleteBookmark(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_bookmark', { id });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).delete(id);
  await txDone(tx);
}

export async function getAiChat(bookId: string): Promise<AiChatMessage[]> {
  if (isTauriApp()) {
    const raw = await invoke<string | null>('db_get_ai_chat', { bookId });
    return raw ? (JSON.parse(raw) as AiChatMessage[]) : [];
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
    const raw = await invoke<string | null>('db_get_ai_chat', { bookId: GLOBAL_AGENT_CHAT_KEY });
    return raw ? (JSON.parse(raw) as AgentMessage[]) : [];
  }
  const saved = await getKV<AgentMessage[]>(GLOBAL_AGENT_CHAT_KEY);
  return saved ?? [];
}

export async function saveAgentHistory(messages: AgentMessage[]): Promise<void> {
  const trimmed = messages.slice(-40);
  if (isTauriApp()) {
    await invoke('db_save_ai_chat', {
      bookId: GLOBAL_AGENT_CHAT_KEY,
      dataJson: JSON.stringify(trimmed),
    });
    return;
  }
  await setKV(GLOBAL_AGENT_CHAT_KEY, trimmed);
}

async function getKV<T>(key: string): Promise<T | undefined> {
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

async function setKV<T>(key: string, value: T): Promise<void> {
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

export function getDefaultTranslationPreferences() {
  return getKV<DefaultTranslationPreferences>(DEFAULT_TRANSLATION_PREFERENCES_KEY);
}

export async function saveDefaultTranslationPreferences(preferences: DefaultTranslationPreferences) {
  await setKV(DEFAULT_TRANSLATION_PREFERENCES_KEY, preferences);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('plip:translation-defaults-changed'));
  }
}

function bookTranslationPrefix(bookId: string) {
  return `book_translation_v1:${Array.from(bookId).length}:${bookId}:`;
}

export function getBookTranslationPreferences(bookId: string) {
  return getKV<BookTranslationPreferences>(bookTranslationPrefix(bookId) + 'preferences');
}

export function saveBookTranslationPreferences(bookId: string, preferences: BookTranslationPreferences) {
  return setKV(bookTranslationPrefix(bookId) + 'preferences', preferences);
}

export function getChapterTranslation(bookId: string, chapterIndex: number, language: TranslationLanguage) {
  return getKV<ChapterTranslation>(bookTranslationPrefix(bookId) + language + ':' + chapterIndex);
}

export function saveChapterTranslation(bookId: string, chapterIndex: number, language: TranslationLanguage, translation: ChapterTranslation) {
  return setKV(bookTranslationPrefix(bookId) + language + ':' + chapterIndex, translation);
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
  return { ...DEFAULT_READER_SETTINGS, ...saved, theme, appAppearance };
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
  return {
    engine: saved?.engine === 'local_zipvoice' ? 'local_zipvoice' : defaults.engine,
    edgeVoice: getEdgeVoiceById(saved?.edgeVoice ?? defaults.edgeVoice).id,
    localVoice: getLocalVoiceById(saved?.localVoice ?? defaults.localVoice).id,
    localPromptText: typeof saved?.localPromptText === 'string' ? saved.localPromptText : defaults.localPromptText,
    localPromptName: typeof saved?.localPromptName === 'string' ? saved.localPromptName : defaults.localPromptName,
    rate: saved?.rate ?? defaults.rate,
    ambientType: saved?.ambientType ?? defaults.ambientType,
    ambientVolume: saved?.ambientVolume ?? defaults.ambientVolume,
  };
}

export async function saveTtsSettings(settings: TtsSettings): Promise<void> {
  await setKV('tts_settings', settings);
}

export async function getDailyStats(key: string): Promise<DailyReadingStats[]> {
  return (await getKV<DailyReadingStats[]>(key)) ?? [];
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
      title: anno.chapterTitle || translate("第 {value1} 章", { value1: anno.chapterIndex + 1 }),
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
