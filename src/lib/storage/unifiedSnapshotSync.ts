import { gunzipSync, gzipSync } from 'fflate';
import type { AiChatMessage, Annotation, Bookmark, BookMeta, ChapterData } from '../../types/book';
import { mergeDesktopComputeJobStores } from '../media/desktopComputeJobsCore.ts';
import {
  parseTranslationBookId,
  snapshotLimit,
  SYNCED_SETTING_KEYS,
  type LibraryChanges,
  type LibraryEntries,
  type LibraryRecord,
  type SyncBaseline,
  type SyncFingerprints,
} from './cloudLibrary.ts';

/**
 * Matches `src-tauri/src/credentials/local.rs::STATS_KEY` and
 * `src-tauri/src/cloud_library.rs::file_name` byte-for-byte so Web and all
 * native apps (macOS, Windows, iOS, Android) read and write the exact same
 * single gzipped library snapshot in Google Drive / Dropbox.
 */
export const UNIFIED_SNAPSHOT_STATS_KEY = 'daily_stats:local';
export const INLINE_CHAPTER_THRESHOLD = 32 * 1024;
export const INLINE_TRANSLATION_THRESHOLD = 16 * 1024;

const DESKTOP_COMPUTE_JOBS_KEY = 'desktop_compute_jobs_v1';
const DEVICE_BUS_SECRET_KEY = 'device_bus_secret_v1';
const ALLOWED_SETTINGS = new Set<string>(SYNCED_SETTING_KEYS);

export interface UnifiedChapter {
  id: string;
  index: number;
  json: string;
}

export type UnifiedPayload =
  | {
      kind: 'book';
      updated: number;
      meta: string;
      chapters: UnifiedChapter[];
      chapters_asset?: string;
      chapters_hash?: string;
    }
  | {
      kind: 'annotation';
      json: string;
    }
  | {
      kind: 'bookmark';
      json: string;
    };

export interface TranslationShardRef {
  asset: string;
  hash: string;
  revision: number;
}

export interface BookContentShard {
  version: 1;
  bookId: string;
  contentHash: string;
  chapters: UnifiedChapter[];
}

export interface BookTranslationsShard {
  version: 1;
  bookId: string;
  translationsHash: string;
  translations: Record<string, UnifiedBookScopedEntry>;
}

export interface UnifiedShardTransport {
  fetchShard: (assetName: string) => Promise<Uint8Array | null>;
  saveShard: (assetName: string, bytes: Uint8Array) => Promise<void>;
  deleteShard?: (assetName: string) => Promise<void>;
}

export interface UnifiedEntry {
  book: string;
  revision: number;
  data: UnifiedPayload | null;
}

export interface UnifiedBookScopedEntry {
  book: string;
  revision: number;
  value: string | null;
}

export interface UnifiedSettingEntry {
  revision: number;
  value: string | null;
}

export interface UnifiedCloudSnapshot {
  version: 1;
  entries: Record<string, UnifiedEntry>;
  reading: Record<string, Record<string, number>>;
  translations: Record<string, UnifiedBookScopedEntry>;
  translation_shards?: Record<string, TranslationShardRef>;
  ai_chats: Record<string, UnifiedBookScopedEntry>;
  settings: Record<string, UnifiedSettingEntry>;
}

export function createEmptyUnifiedSnapshot(): UnifiedCloudSnapshot {
  return {
    version: 1,
    entries: {},
    reading: {},
    translations: {},
    translation_shards: {},
    ai_chats: {},
    settings: {},
  };
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function unifiedSnapshotFileName(statsKey = UNIFIED_SNAPSHOT_STATS_KEY): Promise<string> {
  const hash = await sha256Hex(statsKey);
  return `plip-library-v1-${hash}.json.gz`;
}

export async function bookShardAssetName(bookId: string): Promise<string> {
  const hash = await sha256Hex(bookId);
  return `plip-book-v1-${hash.slice(0, 32)}.json.gz`;
}

export async function translationShardAssetName(bookId: string): Promise<string> {
  const hash = await sha256Hex(bookId);
  return `plip-trans-v1-${hash.slice(0, 32)}.json.gz`;
}

function encodeGzipJson(value: unknown): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(value));
  if (jsonBytes.byteLength > snapshotLimit) {
    throw new Error('cloud_too_large');
  }
  const gz = gzipSync(jsonBytes, { level: 6 });
  if (gz.byteLength > snapshotLimit) {
    throw new Error('cloud_too_large');
  }
  return gz;
}

function decodeGzipJson<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > snapshotLimit) throw new Error('cloud_too_large');
  const rawBytes =
    bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
      ? (() => {
          try {
            return gunzipSync(bytes);
          } catch {
            throw new Error('invalid_cloud_library');
          }
        })()
      : bytes;
  if (rawBytes.byteLength > snapshotLimit) throw new Error('cloud_too_large');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)) as T;
  } catch {
    throw new Error('invalid_cloud_library');
  }
}

export function encodeUnifiedSnapshot(snapshot: UnifiedCloudSnapshot): Uint8Array {
  const wire: Record<string, unknown> = {
    version: snapshot.version,
    entries: snapshot.entries,
    reading: snapshot.reading,
    translations: snapshot.translations,
    ai_chats: snapshot.ai_chats,
    settings: snapshot.settings,
  };
  if (snapshot.translation_shards && Object.keys(snapshot.translation_shards).length > 0) {
    wire.translation_shards = snapshot.translation_shards;
  }
  return encodeGzipJson(wire);
}

export function decodeUnifiedSnapshot(bytes: Uint8Array): UnifiedCloudSnapshot {
  if (bytes.byteLength === 0) return createEmptyUnifiedSnapshot();
  const parsed = decodeGzipJson<Partial<UnifiedCloudSnapshot>>(bytes);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('invalid_cloud_library');
  }
  if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
    throw new Error('invalid_cloud_library');
  }
  return {
    version: 1,
    entries: { ...parsed.entries },
    reading: parsed.reading && typeof parsed.reading === 'object' ? { ...parsed.reading } : {},
    translations: parsed.translations && typeof parsed.translations === 'object' ? { ...parsed.translations } : {},
    translation_shards:
      parsed.translation_shards && typeof parsed.translation_shards === 'object'
        ? { ...parsed.translation_shards }
        : {},
    ai_chats: parsed.ai_chats && typeof parsed.ai_chats === 'object' ? { ...parsed.ai_chats } : {},
    settings: parsed.settings && typeof parsed.settings === 'object' ? { ...parsed.settings } : {},
  };
}

function chaptersSerializedLen(chapters: UnifiedChapter[]): number {
  return chapters.reduce((sum, ch) => sum + ch.id.length + ch.json.length + 24, 0);
}

function translationsGroupLen(entries: Record<string, UnifiedBookScopedEntry>): number {
  let sum = 0;
  for (const [k, v] of Object.entries(entries)) {
    sum += k.length + (v.value?.length ?? 0) + 32;
  }
  return sum;
}

async function translationsGroupHash(entries: Record<string, UnifiedBookScopedEntry>): Promise<string> {
  const pairs = Object.keys(entries)
    .sort()
    .map((k) => [k, entries[k].value] as const);
  return sha256Hex(JSON.stringify(pairs));
}

export async function hydrateUnifiedSnapshotShards(params: {
  remoteSnapshot: UnifiedCloudSnapshot;
  localEntries: LibraryEntries;
  shards?: UnifiedShardTransport;
}): Promise<{
  hydrated: UnifiedCloudSnapshot;
  remoteBookHashes: Map<string, string>;
  remoteTransHashes: Map<string, string>;
}> {
  const { remoteSnapshot, localEntries, shards } = params;
  const remoteBookHashes = new Map<string, string>();
  const remoteTransHashes = new Map<string, string>();

  const entries: Record<string, UnifiedEntry> = {};
  for (const [key, entry] of Object.entries(remoteSnapshot.entries)) {
    if (entry.data?.kind === 'book' && entry.data.chapters_asset && entry.data.chapters_hash) {
      const asset = entry.data.chapters_asset;
      const hash = entry.data.chapters_hash;
      remoteBookHashes.set(entry.book, hash);
      let chapters = entry.data.chapters;
      if (chapters.length === 0) {
        const localRec = localEntries.get(key);
        let reused = false;
        if (localRec?.kind === 'book') {
          const localChapters = [...localRec.chapters]
            .sort((a, b) => a.index - b.index)
            .map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) }));
          if ((await sha256Hex(JSON.stringify(localChapters))) === hash) {
            chapters = localChapters;
            reused = true;
          }
        }
        if (!reused && shards) {
          const bytes = await shards.fetchShard(asset);
          if (!bytes) throw new Error('invalid_cloud_library');
          const decoded = decodeGzipJson<BookContentShard>(bytes);
          if (decoded.version !== 1 || decoded.bookId !== entry.book || !Array.isArray(decoded.chapters)) {
            throw new Error('invalid_cloud_library');
          }
          chapters = decoded.chapters;
        }
      }
      entries[key] = {
        ...entry,
        data: {
          kind: 'book',
          updated: entry.data.updated,
          meta: entry.data.meta,
          chapters,
        },
      };
    } else {
      entries[key] = entry;
    }
  }

  const translations: Record<string, UnifiedBookScopedEntry> = { ...remoteSnapshot.translations };
  for (const [bookId, ref] of Object.entries(remoteSnapshot.translation_shards ?? {})) {
    remoteTransHashes.set(bookId, ref.hash);
    const localGroup: Record<string, UnifiedBookScopedEntry> = {};
    for (const [, rec] of localEntries) {
      if (rec.kind === 'translation' && rec.bookId === bookId) {
        const value = JSON.stringify(rec.value);
        localGroup[rec.key] = { book: bookId, revision: jsonRevisionHint(value), value };
      }
    }
    const sortedLocalKeys = Object.keys(localGroup).sort();
    const sortedLocalObj: Record<string, UnifiedBookScopedEntry> = {};
    for (const k of sortedLocalKeys) sortedLocalObj[k] = localGroup[k];
    if (sortedLocalKeys.length > 0 && (await translationsGroupHash(sortedLocalObj)) === ref.hash) {
      for (const [k, v] of Object.entries(sortedLocalObj)) {
        if (!(k in translations)) translations[k] = v;
      }
      continue;
    }
    if (shards) {
      const bytes = await shards.fetchShard(ref.asset);
      if (!bytes) continue;
      const decoded = decodeGzipJson<BookTranslationsShard>(bytes);
      if (decoded.version !== 1 || decoded.bookId !== bookId || !decoded.translations) {
        throw new Error('invalid_cloud_library');
      }
      for (const [k, v] of Object.entries(decoded.translations)) {
        if (!(k in translations)) translations[k] = v;
      }
    }
  }

  return {
    hydrated: {
      version: 1,
      entries,
      reading: { ...remoteSnapshot.reading },
      translations,
      translation_shards: {},
      ai_chats: { ...remoteSnapshot.ai_chats },
      settings: { ...remoteSnapshot.settings },
    },
    remoteBookHashes,
    remoteTransHashes,
  };
}

export async function externalizeUnifiedSnapshotShards(params: {
  mergedSnapshot: UnifiedCloudSnapshot;
  remoteBookHashes: Map<string, string>;
  remoteTransHashes: Map<string, string>;
  shards?: UnifiedShardTransport;
  chapterThreshold?: number;
  translationThreshold?: number;
}): Promise<UnifiedCloudSnapshot> {
  const {
    mergedSnapshot,
    remoteBookHashes,
    remoteTransHashes,
    shards,
    chapterThreshold = INLINE_CHAPTER_THRESHOLD,
    translationThreshold = INLINE_TRANSLATION_THRESHOLD,
  } = params;
  if (!shards) return mergedSnapshot;

  const entries: Record<string, UnifiedEntry> = {};
  const deletedBooks = new Set<string>();

  for (const [key, entry] of Object.entries(mergedSnapshot.entries)) {
    if (key.startsWith('b:') && entry.data === null) {
      deletedBooks.add(entry.book);
      entries[key] = entry;
      continue;
    }
    if (key.startsWith('b:') && entry.data?.kind === 'book') {
      if (chaptersSerializedLen(entry.data.chapters) >= chapterThreshold) {
        const hash = await sha256Hex(JSON.stringify(entry.data.chapters));
        const asset = await bookShardAssetName(entry.book);
        if (remoteBookHashes.get(entry.book) !== hash) {
          const shard: BookContentShard = {
            version: 1,
            bookId: entry.book,
            contentHash: hash,
            chapters: entry.data.chapters,
          };
          await shards.saveShard(asset, encodeGzipJson(shard));
        }
        entries[key] = {
          ...entry,
          data: {
            kind: 'book',
            updated: entry.data.updated,
            meta: entry.data.meta,
            chapters: [],
            chapters_asset: asset,
            chapters_hash: hash,
          },
        };
        continue;
      }
    }
    entries[key] = entry;
  }

  const byBook = new Map<string, Record<string, UnifiedBookScopedEntry>>();
  for (const [k, v] of Object.entries(mergedSnapshot.translations)) {
    const group = byBook.get(v.book) ?? {};
    group[k] = v;
    byBook.set(v.book, group);
  }
  const inlineTranslations: Record<string, UnifiedBookScopedEntry> = {};
  const translationShards: Record<string, TranslationShardRef> = {};
  for (const [bookId, group] of byBook) {
    if (translationsGroupLen(group) >= translationThreshold) {
      const sortedObj: Record<string, UnifiedBookScopedEntry> = {};
      for (const k of Object.keys(group).sort()) sortedObj[k] = group[k];
      const hash = await translationsGroupHash(sortedObj);
      const asset = await translationShardAssetName(bookId);
      const maxRev = Object.values(sortedObj).reduce((m, e) => Math.max(m, e.revision), 1);
      if (remoteTransHashes.get(bookId) !== hash) {
        const shard: BookTranslationsShard = {
          version: 1,
          bookId,
          translationsHash: hash,
          translations: sortedObj,
        };
        await shards.saveShard(asset, encodeGzipJson(shard));
      }
      translationShards[bookId] = { asset, hash, revision: maxRev };
    } else {
      Object.assign(inlineTranslations, group);
    }
  }

  for (const bookId of deletedBooks) {
    if (remoteBookHashes.has(bookId) && shards.deleteShard) {
      await shards.deleteShard(await bookShardAssetName(bookId)).catch(() => {});
    }
    if (remoteTransHashes.has(bookId) && shards.deleteShard) {
      await shards.deleteShard(await translationShardAssetName(bookId)).catch(() => {});
    }
  }

  return {
    version: 1,
    entries,
    reading: mergedSnapshot.reading,
    translations: inlineTranslations,
    translation_shards: translationShards,
    ai_chats: mergedSnapshot.ai_chats,
    settings: mergedSnapshot.settings,
  };
}

function stripAiApiKeys(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const next = { ...parsed };
      delete next.apiKey;
      delete next.embeddingApiKey;
      return JSON.stringify(next);
    }
  } catch {
    // leave malformed json untouched
  }
  return raw;
}

function preserveLocalAiApiKeys(incoming: unknown, existingLocal: unknown): unknown {
  if (
    !incoming ||
    typeof incoming !== 'object' ||
    Array.isArray(incoming) ||
    !existingLocal ||
    typeof existingLocal !== 'object' ||
    Array.isArray(existingLocal)
  ) {
    return incoming;
  }
  const next = { ...(incoming as Record<string, unknown>) };
  const localObj = existingLocal as Record<string, unknown>;
  for (const field of ['apiKey', 'embeddingApiKey']) {
    const val = next[field];
    const incomingEmpty = typeof val !== 'string' || val.trim().length === 0;
    const localVal = localObj[field];
    if (incomingEmpty && typeof localVal === 'string' && localVal.trim().length > 0) {
      next[field] = localVal;
    }
  }
  return next;
}

function mergeDeviceBusSecretJson(a: string, b: string): string | null {
  const parse = (raw: string) => {
    try {
      const val = JSON.parse(raw) as { secret?: unknown; createdAt?: unknown };
      const secret = typeof val?.secret === 'string' ? val.secret.trim() : '';
      if (secret.length < 16) return null;
      const createdAt =
        typeof val.createdAt === 'number' && Number.isFinite(val.createdAt)
          ? val.createdAt
          : Number.MAX_SAFE_INTEGER;
      return { createdAt, secret, val };
    } catch {
      return null;
    }
  };
  const left = parse(a);
  const right = parse(b);
  if (left && right) {
    const winner =
      left.createdAt < right.createdAt ||
      (left.createdAt === right.createdAt && left.secret <= right.secret)
        ? left.val
        : right.val;
    return JSON.stringify(winner);
  }
  if (left) return JSON.stringify(left.val);
  if (right) return JSON.stringify(right.val);
  return null;
}

function jsonRevisionHint(raw: string): number {
  try {
    const val = JSON.parse(raw) as unknown;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as { updatedAt?: unknown; createdAt?: unknown };
      const ts =
        typeof obj.updatedAt === 'number'
          ? obj.updatedAt
          : typeof obj.createdAt === 'number'
            ? obj.createdAt
            : 1;
      return Math.max(1, Math.trunc(ts));
    }
    if (Array.isArray(val)) {
      let maxTs = 1;
      for (const item of val) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as { updatedAt?: unknown; createdAt?: unknown };
        const ts =
          typeof obj.updatedAt === 'number'
            ? obj.updatedAt
            : typeof obj.createdAt === 'number'
              ? obj.createdAt
              : 1;
        if (ts > maxTs) maxTs = Math.trunc(ts);
      }
      return maxTs;
    }
  } catch {
    // ignore
  }
  return 1;
}

function entryRevisionHint(record: LibraryRecord): number {
  switch (record.kind) {
    case 'book':
      return Math.max(1, Math.trunc(record.meta.lastReadAt ?? record.meta.addedAt ?? 1));
    case 'annotation':
      return Math.max(1, Math.trunc(record.value.updatedAt || record.value.createdAt || 1));
    case 'bookmark':
      return Math.max(1, Math.trunc(record.value.createdAt || 1));
    case 'translation':
      return jsonRevisionHint(JSON.stringify(record.value));
    case 'ai_chat':
      return jsonRevisionHint(JSON.stringify(record.messages));
    case 'setting':
      return jsonRevisionHint(JSON.stringify(record.value));
    case 'collection':
      return Math.max(1, Math.trunc(record.value.updatedAt || record.value.addedAt || 1));
  }
}

function toUnifiedEntry(record: LibraryRecord): UnifiedEntry | null {
  if (record.kind === 'book') {
    if (record.meta.isPrivate || record.meta.localComicArchive) return null;
    const updated = Math.trunc(record.meta.lastReadAt ?? record.meta.addedAt ?? Date.now());
    return {
      book: record.meta.id,
      revision: Math.max(1, updated),
      data: {
        kind: 'book',
        updated,
        meta: JSON.stringify(record.meta),
        chapters: [...record.chapters]
          .sort((a, b) => a.index - b.index)
          .map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
      },
    };
  }
  if (record.kind === 'annotation') {
    return {
      book: record.value.bookId,
      revision: entryRevisionHint(record),
      data: { kind: 'annotation', json: JSON.stringify(record.value) },
    };
  }
  if (record.kind === 'bookmark') {
    return {
      book: record.value.bookId,
      revision: entryRevisionHint(record),
      data: { kind: 'bookmark', json: JSON.stringify(record.value) },
    };
  }
  return null;
}

function fromUnifiedEntry(key: string, entry: UnifiedEntry): LibraryRecord | null {
  if (!entry.data) return null;
  try {
    if (entry.data.kind === 'book' && key.startsWith('b:')) {
      const meta = JSON.parse(entry.data.meta) as BookMeta;
      if (!meta?.id || meta.isPrivate || meta.localComicArchive) return null;
      const chapters = entry.data.chapters.map((ch) => JSON.parse(ch.json) as ChapterData);
      if (meta.totalChapters !== chapters.length) return null;
      return { kind: 'book', meta, chapters };
    }
    if (entry.data.kind === 'annotation' && key.startsWith('a:')) {
      const value = JSON.parse(entry.data.json) as Annotation;
      if (!value?.id || !value.bookId) return null;
      return { kind: 'annotation', value };
    }
    if (entry.data.kind === 'bookmark' && key.startsWith('m:')) {
      const value = JSON.parse(entry.data.json) as Bookmark;
      if (!value?.id || !value.bookId) return null;
      return { kind: 'bookmark', value };
    }
  } catch {
    return null;
  }
  return null;
}

function stableEntryFingerprintInput(entry: UnifiedEntry | null): string {
  return JSON.stringify(entry?.data ?? null);
}

export interface UnifiedMergeResult {
  mergedSnapshot: UnifiedCloudSnapshot;
  changedRemote: boolean;
  apply: LibraryChanges;
  nextBaseline: SyncBaseline;
  sent: SyncFingerprints;
}

export async function mergeUnifiedSnapshot(params: {
  localEntries: LibraryEntries;
  localPrivateBooks: Set<string>;
  localBaseline: SyncBaseline;
  remoteSnapshot: UnifiedCloudSnapshot;
  syncApiKeys?: boolean;
  now?: number;
}): Promise<UnifiedMergeResult> {
  const {
    localEntries,
    localPrivateBooks,
    localBaseline,
    remoteSnapshot,
    syncApiKeys = false,
    now = Date.now(),
  } = params;

  const baseRecords = localBaseline.records ?? {};
  const previousPrivate = new Set(localBaseline.privateBooks ?? []);
  const apply: LibraryChanges = new Map();
  const nextRecords: SyncFingerprints = {};
  const sent: SyncFingerprints = {};

  // Snapshot copy we mutate into the merged remote state.
  const merged: UnifiedCloudSnapshot = {
    version: 1,
    entries: { ...remoteSnapshot.entries },
    reading: { ...remoteSnapshot.reading },
    translations: { ...remoteSnapshot.translations },
    ai_chats: { ...remoteSnapshot.ai_chats },
    settings: { ...remoteSnapshot.settings },
  };

  // Partition local entries into the exact 4 buckets matching Rust library_sync.rs.
  const localMain = new Map<string, UnifiedEntry>();
  const localTranslations = new Map<string, UnifiedBookScopedEntry>();
  const localAiChats = new Map<string, UnifiedBookScopedEntry>();
  const localSettings = new Map<string, UnifiedSettingEntry>();

  for (const [key, record] of localEntries) {
    if (record.kind === 'book' || record.kind === 'annotation' || record.kind === 'bookmark') {
      const unified = toUnifiedEntry(record);
      if (unified && !localPrivateBooks.has(unified.book)) {
        localMain.set(key, unified);
      }
    } else if (record.kind === 'translation') {
      if (!localPrivateBooks.has(record.bookId) && localEntries.has('b:' + record.bookId)) {
        const value = JSON.stringify(record.value);
        localTranslations.set(record.key, {
          book: record.bookId,
          revision: jsonRevisionHint(value),
          value,
        });
      }
    } else if (record.kind === 'ai_chat') {
      if (!localPrivateBooks.has(record.bookId) && localEntries.has('b:' + record.bookId)) {
        const value = JSON.stringify(record.messages);
        localAiChats.set(record.bookId, {
          book: record.bookId,
          revision: jsonRevisionHint(value),
          value,
        });
      }
    } else if (record.kind === 'setting') {
      if (ALLOWED_SETTINGS.has(record.key)) {
        const raw = JSON.stringify(record.value);
        const value = record.key === 'ai_settings' && !syncApiKeys ? stripAiApiKeys(raw) : raw;
        localSettings.set(record.key, {
          revision: jsonRevisionHint(value),
          value,
        });
      }
    }
  }

  // 1. Main entries (books, annotations, bookmarks)
  const mainKeys = new Set<string>([
    ...Object.keys(merged.entries),
    ...localMain.keys(),
    ...Object.keys(baseRecords).filter((k) => k.startsWith('b:') || k.startsWith('a:') || k.startsWith('m:')),
  ]);
  for (const key of mainKeys) {
    const remoteEntry = merged.entries[key];
    const localEntry = localMain.get(key);
    const bookId = localEntry?.book ?? remoteEntry?.book ?? (key.startsWith('b:') ? key.slice(2) : '');
    if (bookId && localPrivateBooks.has(bookId)) continue;

    if (localEntry) {
      const localFp = await sha256Hex(stableEntryFingerprintInput(localEntry));
      const baseFp = baseRecords[key];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry) {
        if (!baseFp || localChanged || previousPrivate.has(bookId)) {
          merged.entries[key] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[key] = localFp;
        }
      } else if (remoteEntry.data === null) {
        // Tombstone in cloud wins unless local was freshly created/edited after deletion.
        if (!baseFp && localEntry.revision > remoteEntry.revision) {
          merged.entries[key] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[key] = localFp;
        }
      } else if (localChanged && (!baseFp ? localEntry.revision >= remoteEntry.revision : true)) {
        const remoteFp = await sha256Hex(stableEntryFingerprintInput(remoteEntry));
        if (remoteFp !== localFp && (!baseFp || baseFp === remoteFp || localEntry.revision >= remoteEntry.revision)) {
          merged.entries[key] = { ...localEntry, revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now) };
          sent[key] = localFp;
        }
      }
    } else if (baseRecords[key] && remoteEntry && remoteEntry.data !== null) {
      // Deleted locally since last baseline -> write tombstone unless remote was updated more recently.
      const remoteFp = await sha256Hex(stableEntryFingerprintInput(remoteEntry));
      if (remoteFp === baseRecords[key]) {
        merged.entries[key] = {
          book: remoteEntry.book,
          revision: Math.max(remoteEntry.revision + 1, now),
          data: null,
        };
      }
    }
  }

  // Cascade tombstones: if a book is deleted, tombstone its child annotations/bookmarks/translations/chats.
  const deletedBooks = new Set<string>();
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (key.startsWith('b:') && entry.data === null) {
      deletedBooks.add(entry.book);
    }
  }
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (!key.startsWith('b:') && deletedBooks.has(entry.book) && entry.data !== null) {
      merged.entries[key] = { ...entry, revision: Math.max(entry.revision + 1, now), data: null };
    }
  }

  // Apply merged main entries back to local changes.
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (localPrivateBooks.has(entry.book)) continue;
    if (entry.data === null) {
      if (localEntries.has(key)) {
        apply.set(key, null);
      }
      continue;
    }
    const fp = await sha256Hex(stableEntryFingerprintInput(entry));
    nextRecords[key] = fp;
    const localEntry = localMain.get(key);
    const localFp = localEntry ? await sha256Hex(stableEntryFingerprintInput(localEntry)) : null;
    if (localFp !== fp) {
      const record = fromUnifiedEntry(key, entry);
      if (record) apply.set(key, record);
    }
  }

  // 2. Book-scoped translations
  const transKeys = new Set<string>([
    ...Object.keys(merged.translations),
    ...localTranslations.keys(),
  ]);
  for (const transKey of transKeys) {
    const syncKey = 't:' + transKey;
    const remoteEntry = merged.translations[transKey];
    const localEntry = localTranslations.get(transKey);
    const bookId = localEntry?.book ?? remoteEntry?.book ?? parseTranslationBookId(transKey) ?? '';
    if (!bookId || localPrivateBooks.has(bookId) || deletedBooks.has(bookId)) {
      if (remoteEntry && deletedBooks.has(bookId) && remoteEntry.value !== null) {
        merged.translations[transKey] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
      }
      continue;
    }
    if (localEntry?.value != null) {
      const localFp = await sha256Hex(localEntry.value);
      const baseFp = baseRecords[syncKey];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry || remoteEntry.value === null) {
        if (!remoteEntry || !baseFp || localChanged) {
          merged.translations[transKey] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[syncKey] = localFp;
        }
      } else if (localChanged) {
        const remoteFp = await sha256Hex(remoteEntry.value);
        const localWins = !baseFp
          ? localEntry.revision >= remoteEntry.revision
          : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
        if (remoteFp !== localFp && localWins) {
          merged.translations[transKey] = { ...localEntry, revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now) };
          sent[syncKey] = localFp;
        }
      }
    }
    const finalEntry = merged.translations[transKey];
    if (!finalEntry) continue;
    if (finalEntry.value === null) {
      if (localEntries.has(syncKey)) apply.set(syncKey, null);
    } else {
      const fp = await sha256Hex(finalEntry.value);
      nextRecords[syncKey] = fp;
      const localFp = localEntry?.value != null ? await sha256Hex(localEntry.value) : null;
      if (localFp !== fp) {
        try {
          apply.set(syncKey, {
            kind: 'translation',
            bookId: finalEntry.book,
            key: transKey,
            value: JSON.parse(finalEntry.value),
          });
        } catch {
          // ignore invalid json
        }
      }
    }
  }

  // 3. Per-book AI chats
  const chatKeys = new Set<string>([
    ...Object.keys(merged.ai_chats),
    ...localAiChats.keys(),
  ]);
  for (const bookId of chatKeys) {
    const syncKey = 'c:' + bookId;
    const remoteEntry = merged.ai_chats[bookId];
    const localEntry = localAiChats.get(bookId);
    if (localPrivateBooks.has(bookId) || deletedBooks.has(bookId)) {
      if (remoteEntry && deletedBooks.has(bookId) && remoteEntry.value !== null) {
        merged.ai_chats[bookId] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
      }
      continue;
    }
    if (localEntry?.value != null) {
      const localFp = await sha256Hex(localEntry.value);
      const baseFp = baseRecords[syncKey];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry || remoteEntry.value === null) {
        if (!remoteEntry || !baseFp || localChanged) {
          merged.ai_chats[bookId] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[syncKey] = localFp;
        }
      } else if (localChanged) {
        const remoteFp = await sha256Hex(remoteEntry.value);
        const localWins = !baseFp
          ? localEntry.revision >= remoteEntry.revision
          : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
        if (remoteFp !== localFp && localWins) {
          merged.ai_chats[bookId] = { ...localEntry, revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now) };
          sent[syncKey] = localFp;
        }
      }
    }
    const finalEntry = merged.ai_chats[bookId];
    if (!finalEntry) continue;
    if (finalEntry.value === null) {
      if (localEntries.has(syncKey)) apply.set(syncKey, null);
    } else {
      const fp = await sha256Hex(finalEntry.value);
      nextRecords[syncKey] = fp;
      const localFp = localEntry?.value != null ? await sha256Hex(localEntry.value) : null;
      if (localFp !== fp) {
        try {
          const messages = JSON.parse(finalEntry.value) as AiChatMessage[];
          if (Array.isArray(messages)) {
            apply.set(syncKey, { kind: 'ai_chat', bookId, messages });
          }
        } catch {
          // ignore invalid json
        }
      }
    }
  }

  // 4. Global settings (including per-job merge for desktop_compute_jobs_v1 and deterministic merge for device_bus_secret_v1)
  const settingKeys = new Set<string>([
    ...Object.keys(merged.settings).filter((k) => ALLOWED_SETTINGS.has(k)),
    ...localSettings.keys(),
  ]);
  for (const settingKey of settingKeys) {
    const syncKey = 's:' + settingKey;
    const remoteEntry = merged.settings[settingKey];
    const localEntry = localSettings.get(settingKey);

    if (settingKey === DESKTOP_COMPUTE_JOBS_KEY && remoteEntry?.value && localEntry?.value) {
      try {
        const combined = JSON.stringify(
          mergeDesktopComputeJobStores(JSON.parse(remoteEntry.value), JSON.parse(localEntry.value), now),
        );
        const rev = Math.max(remoteEntry.revision, localEntry.revision, now);
        merged.settings[settingKey] = { revision: rev, value: combined };
      } catch {
        // fallback below
      }
    } else if (settingKey === DEVICE_BUS_SECRET_KEY && remoteEntry?.value && localEntry?.value) {
      const chosen = mergeDeviceBusSecretJson(remoteEntry.value, localEntry.value);
      if (chosen) {
        merged.settings[settingKey] = {
          revision: Math.max(remoteEntry.revision, localEntry.revision),
          value: chosen,
        };
      }
    } else if (localEntry?.value != null) {
      const localFp = await sha256Hex(localEntry.value);
      const baseFp = baseRecords[syncKey];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry || remoteEntry.value === null) {
        merged.settings[settingKey] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
        sent[syncKey] = localFp;
      } else if (localChanged) {
        const remoteFp = await sha256Hex(remoteEntry.value);
        const localWins = !baseFp
          ? localEntry.revision >= remoteEntry.revision
          : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
        if (remoteFp !== localFp && localWins) {
          merged.settings[settingKey] = { ...localEntry, revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now) };
          sent[syncKey] = localFp;
        }
      }
    }

    const finalEntry = merged.settings[settingKey];
    if (!finalEntry) continue;
    if (finalEntry.value === null) {
      if (localEntries.has(syncKey)) apply.set(syncKey, null);
    } else {
      const fp = await sha256Hex(finalEntry.value);
      nextRecords[syncKey] = fp;
      const localFp = localEntry?.value != null ? await sha256Hex(localEntry.value) : null;
      if (localFp !== fp) {
        try {
          let parsedValue: unknown = JSON.parse(finalEntry.value);
          if (settingKey === 'ai_settings') {
            const existingLocalRecord = localEntries.get(syncKey);
            if (existingLocalRecord?.kind === 'setting') {
              parsedValue = preserveLocalAiApiKeys(parsedValue, existingLocalRecord.value);
            }
          }
          apply.set(syncKey, { kind: 'setting', key: settingKey, value: parsedValue });
        } catch {
          // ignore invalid json
        }
      }
    }
  }

  const changedRemote = JSON.stringify(merged) !== JSON.stringify(remoteSnapshot);
  return {
    mergedSnapshot: merged,
    changedRemote,
    apply,
    nextBaseline: {
      records: nextRecords,
      privateBooks: [...localPrivateBooks].sort(),
    },
    sent,
  };
}
