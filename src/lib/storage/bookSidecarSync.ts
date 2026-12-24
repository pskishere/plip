import { sha256Hex } from '../bytes.ts';
import type { LibraryEntries, LibraryRecord } from './cloudLibrary.ts';
import {
  mergeDesktopComputeJobStores,
  normalizeDesktopComputeJobStore,
  type DesktopComputeJobStore,
} from '../media/desktopComputeJobsCore.ts';
import {
  mergeBookRecords,
  type TranslationShardRef,
  type BookScopedEntryWire,
  type BookState,
  type BookEntry,
} from './bookAssetSync.ts';

const SIDECAR_VERSION = 1;
const MAX_SIDECAR_BYTES = 128 * 1024 * 1024;

/** One cloud record for one book. There is no library-wide cloud file. */
export interface BookSidecar {
  version: 1;
  book_id: string;
  entries: Record<string, BookEntry>;
  translations: Record<string, BookScopedEntryWire>;
  translation_shards?: Record<string, TranslationShardRef>;
  tasks?: DesktopComputeJobStore;
  /** Plugin-scoped per-book namespaces preserved losslessly across unknown clients. */
  plugins?: Record<string, unknown>;
  /** Unknown top-level wire keys kept out-of-band so older clients do not drop future fields. */
  extra?: Record<string, unknown>;
}

export async function bookSidecarAssetName(bookId: string): Promise<string> {
  const hash = await sha256Hex(bookId);
  return `plip-book-v2-${hash.slice(0, 32)}.json`;
}

function encodeJson(value: unknown): Uint8Array {
  const raw = new TextEncoder().encode(JSON.stringify(value));
  if (raw.byteLength > MAX_SIDECAR_BYTES) throw new Error('cloud_too_large');
  return raw;
}

function decodeJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_SIDECAR_BYTES) throw new Error('invalid_cloud_library');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('invalid_cloud_library');
  }
}

export function encodeBookSidecar(sidecar: BookSidecar): Uint8Array {
  const wire: Record<string, unknown> = {
    ...(sidecar.extra ?? {}),
    version: sidecar.version,
    book_id: sidecar.book_id,
    entries: sidecar.entries,
    translations: sidecar.translations,
    ...(sidecar.translation_shards && Object.keys(sidecar.translation_shards).length
      ? { translation_shards: sidecar.translation_shards }
      : {}),
    ...(sidecar.tasks !== undefined ? { tasks: sidecar.tasks } : {}),
    ...(sidecar.plugins && Object.keys(sidecar.plugins).length
      ? { plugins: sidecar.plugins }
      : {}),
  };
  return encodeJson(wire);
}

const KNOWN_SIDECAR_KEYS = new Set([
  'version',
  'book_id',
  'entries',
  'translations',
  'translation_shards',
  'tasks',
  'plugins',
]);

function decodeTasks(raw: unknown): DesktopComputeJobStore | undefined {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { throw new Error('invalid_cloud_library'); }
  }
  return raw && typeof raw === 'object' ? normalizeDesktopComputeJobStore(raw) : undefined;
}

export function decodeBookSidecar(bytes: Uint8Array): BookSidecar {
  const value = decodeJson(bytes) as (Partial<BookSidecar> & Record<string, unknown>) | null;
  if (
    !value ||
    value.version !== SIDECAR_VERSION ||
    typeof value.book_id !== 'string' ||
    !value.book_id ||
    !value.entries ||
    typeof value.entries !== 'object' ||
    !value.translations ||
    typeof value.translations !== 'object'
  ) {
    throw new Error('invalid_cloud_library');
  }
  const extra: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!KNOWN_SIDECAR_KEYS.has(key)) extra[key] = item;
  }
  const plugins =
    value.plugins && typeof value.plugins === 'object' && !Array.isArray(value.plugins)
      ? { ...(value.plugins as Record<string, unknown>) }
      : undefined;
  return {
    version: 1,
    book_id: value.book_id,
    entries: { ...value.entries },
    translations: { ...value.translations },
    translation_shards:
      value.translation_shards && typeof value.translation_shards === 'object'
        ? { ...value.translation_shards }
        : {},
    tasks: decodeTasks(value.tasks),
    ...(plugins && Object.keys(plugins).length ? { plugins } : {}),
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

function emptyBookState(): BookState {
  return {
    version: 1,
    entries: {},
    translations: {},
    translation_shards: {},
  };
}

export function sidecarToBookState(sidecar: BookSidecar): BookState {
  return {
    ...emptyBookState(),
    entries: { ...sidecar.entries },
    translations: { ...sidecar.translations },
    translation_shards: { ...sidecar.translation_shards },
  };
}

export function bookStateToSidecar(state: BookState, bookId: string): BookSidecar {
  return {
    version: 1,
    book_id: bookId,
    entries: { ...state.entries },
    translations: { ...state.translations },
    translation_shards: { ...state.translation_shards },
  };
}

/**
 * Rebuild a sidecar from merged core state while preserving unknown plugin namespaces
 * and future top-level fields. Deleted or newly private books drop plugin data explicitly.
 */
export function mergeIntoBookSidecar(
  base: BookSidecar,
  state: BookState,
  bookId: string,
  options?: { tasks?: DesktopComputeJobStore; clearPlugins?: boolean },
): BookSidecar {
  const next = bookStateToSidecar(state, bookId);
  if (options?.tasks !== undefined) next.tasks = options.tasks;
  if (!options?.clearPlugins) {
    if (base.plugins && Object.keys(base.plugins).length) next.plugins = { ...base.plugins };
    if (base.extra && Object.keys(base.extra).length) next.extra = { ...base.extra };
  }
  return next;
}

function bookKeys(entries: LibraryEntries, bookId: string): LibraryEntries {
  const selected: LibraryEntries = new Map();
  for (const [key, record] of entries) {
    const recordBookId = recordBook(record);
    if (recordBookId === bookId) selected.set(key, record);
  }
  return selected;
}

function recordBook(record: LibraryRecord): string | null {
  switch (record.kind) {
    case 'book': return record.meta.id;
    case 'annotation':
    case 'bookmark': return record.value.bookId;
    case 'translation': return record.bookId;
    default: return null;
  }
}

export async function mergeBookSidecar(params: {
  bookId: string;
  localEntries: LibraryEntries;
  localPrivate: boolean;
  localBaseline: { records: Record<string, string>; privateBooks: string[] };
  remote: BookSidecar;
  now?: number;
}) {
  const { bookId, localEntries, localPrivate, localBaseline, remote, now } = params;
  const local = bookKeys(localEntries, bookId);
  const baselineRecords: Record<string, string> = {};
  for (const [key, fingerprint] of Object.entries(localBaseline.records ?? {})) {
    if (key === `b:${bookId}` || key.startsWith(`a:`) || key.startsWith(`m:`) || key.startsWith(`t:`)) {
      const record = localEntries.get(key);
      if (!record || recordBook(record) === bookId || key === `b:${bookId}`) baselineRecords[key] = fingerprint;
    }
  }
  return mergeBookRecords({
    localEntries: local,
    localPrivateBooks: localPrivate ? new Set([bookId]) : new Set(),
    localBaseline: { records: baselineRecords, privateBooks: localBaseline.privateBooks ?? [] },
    remoteState: sidecarToBookState(remote),
    now,
  });
}

export function emptyBookSidecar(bookId: string): BookSidecar {
  return {
    version: 1,
    book_id: bookId,
    entries: {},
    translations: {},
    translation_shards: {},
  };
}

export function bookIdFromTaskId(id: string): string | undefined {
  const separator = id.indexOf(':');
  if (separator < 0) return undefined;
  const kind = id.slice(0, separator);
  const rest = id.slice(separator + 1);
  if (kind === 'youtube_transcript' || kind === 'youtube_download') return rest || undefined;
  if (kind === 'book_translation' || kind === 'book_audiobook') {
    const last = rest.lastIndexOf(':');
    return last > 0 ? rest.slice(0, last) : undefined;
  }
  return undefined;
}

export function tasksForBook(raw: unknown, bookId: string, now = Date.now()): DesktopComputeJobStore {
  const store = normalizeDesktopComputeJobStore(raw, now);
  const jobs = store.jobs.filter((job) => job.bookId === bookId);
  const ids = new Set(jobs.map((job) => job.id));
  const removedJobs = Object.fromEntries(
    Object.entries(store.removedJobs ?? {}).filter(([id]) => ids.has(id) || bookIdFromTaskId(id) === bookId),
  );
  return normalizeDesktopComputeJobStore({
    updatedAt: Math.max(0, ...jobs.map(job => job.updatedAt), ...Object.values(removedJobs)),
    jobs,
    ...(Object.keys(removedJobs).length ? { removedJobs } : {}),
  }, now);
}

export function mergeBookTasks(
  remote: DesktopComputeJobStore | undefined,
  local: DesktopComputeJobStore,
  now = Date.now(),
): DesktopComputeJobStore {
  return mergeDesktopComputeJobStores(remote ?? { updatedAt: 0, jobs: [] }, local, now);
}

export function clearBookTasks(tasks: DesktopComputeJobStore, now = Date.now()): DesktopComputeJobStore {
  if (tasks.jobs.length === 0) return tasks;
  const removedJobs = { ...(tasks.removedJobs ?? {}) };
  for (const job of tasks.jobs) removedJobs[job.id] = Math.max(now, job.updatedAt);
  return normalizeDesktopComputeJobStore({
    updatedAt: now,
    jobs: [],
    removedJobs,
  }, now);
}
