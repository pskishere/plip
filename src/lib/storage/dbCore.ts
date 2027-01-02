import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { isTauriApp } from '../native/tauriBridge';

const DB_NAME = 'plip-db';
const DB_VERSION = 4;

export const STORES = {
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

export type LocalLibraryMutationKind =
  | 'book.created'
  | 'book.updated'
  | 'collection.updated'
  | 'annotation.updated'
  | 'bookmark.updated'
  | 'translation.updated'
  | 'study.updated'
  | 'glossary.updated';

export function notifyLocalLibraryMutation(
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
const dbVersionChangeListeners = new Set<() => void>();
const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

export type NativeJsonBytes = ArrayBuffer | Uint8Array | number[];
export type NativeJsonRows = NativeJsonBytes | string[];

export function registerDbVersionChangeListener(listener: () => void): () => void {
  dbVersionChangeListeners.add(listener);
  return () => {
    dbVersionChangeListeners.delete(listener);
  };
}

export function decodeNativeEntry<T>(raw: NativeJsonBytes | string | null): T | undefined {
  if (typeof raw === 'string') return raw ? JSON.parse(raw) as T : undefined;
  if (raw === null) return undefined;
  const bytes = Array.isArray(raw) ? new Uint8Array(raw) : raw;
  return bytes.byteLength ? JSON.parse(utf8Decoder.decode(bytes)) as T : undefined;
}

export function decodeNativeRows<T>(raw: NativeJsonRows): T[] {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return [];
    if (typeof raw[0] === 'string') return (raw as string[]).map(row => JSON.parse(row) as T);
    return JSON.parse(utf8Decoder.decode(new Uint8Array(raw as number[]))) as T[];
  }
  return JSON.parse(utf8Decoder.decode(raw)) as T[];
}

// Native book imports write chapters in batches to keep each IPC message small.
export function queueNativeLibraryOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = pendingNativeLibraryOperation.then(operation);
  pendingNativeLibraryOperation = result.catch(() => {});
  return result;
}

export function openDB(): Promise<IDBDatabase> {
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
        for (const listener of dbVersionChangeListeners) {
          listener();
        }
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

export function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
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
  listPrefix?(prefix: string): Promise<Array<{ key: string; value: unknown }>>;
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
    tx.objectStore(STORES.KV).get(key),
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

/**
 * Atomically write multiple KV entries in a single native SQLite transaction
 * or single IndexedDB transaction, avoiding per-entry IPC and commit overhead.
 */
export async function setKvBatch(
  entries: ReadonlyArray<{ key: string; value: unknown }>,
): Promise<void> {
  if (entries.length === 0) return;
  if (entries.length === 1) {
    await setKV(entries[0].key, entries[0].value);
    return;
  }

  if (kvBackendOverride) {
    for (const entry of entries) {
      await kvBackendOverride.set(entry.key, entry.value);
    }
    return;
  }

  if (isTauriApp()) {
    const serialized: Array<[string, string]> = entries.map((entry) => [
      entry.key,
      JSON.stringify(entry.value),
    ]);
    await invoke('db_set_kv_batch', { entries: serialized });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.KV, 'readwrite');
  const store = tx.objectStore(STORES.KV);
  for (const entry of entries) {
    store.put({ key: entry.key, value: entry.value });
  }
  await txDone(tx);
}

export interface KvPrefixEntryStat {
  key: string;
  bytes: number;
}

export async function getKvPrefixStats(prefix: string): Promise<KvPrefixEntryStat[]> {
  if (!prefix) return [];
  if (kvBackendOverride) {
    if (!kvBackendOverride.listPrefix) return [];
    const entries = await kvBackendOverride.listPrefix(prefix);
    return entries.map(({ key, value }) => {
      const serialized = value === undefined ? '' : JSON.stringify(value);
      return { key, bytes: utf8Encoder.encode(serialized).byteLength };
    });
  }
  if (isTauriApp()) {
    try {
      return await invoke<KvPrefixEntryStat[]>('db_kv_prefix_stats', { prefix });
    } catch {
      return [];
    }
  }
  const db = await openDB();
  const tx = db.transaction(STORES.KV, 'readonly');
  const store = tx.objectStore(STORES.KV);
  const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, true);
  return new Promise<KvPrefixEntryStat[]>((resolve, reject) => {
    const out: KvPrefixEntryStat[] = [];
    const req = store.openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(out);
        return;
      }
      const key = String(cursor.key);
      const val = (cursor.value as { value?: unknown } | undefined)?.value;
      const serialized = val === undefined ? '' : JSON.stringify(val);
      out.push({ key, bytes: utf8Encoder.encode(serialized).byteLength });
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}
