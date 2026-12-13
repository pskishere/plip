import type { AiChatMessage, Annotation, Bookmark, BookMeta, ChapterData, CollectionMeta } from '../../types/book';

export const SYNCED_SETTING_KEYS = [
  'reader_settings',
  'ai_settings',
  'tts_settings',
  'default_translation_preferences_v1',
  'plip.reader.agent-conversations.v1',
  'desktop_compute_jobs_v1',
  'device_bus_secret_v1',
  '__global_agent__',
] as const;

export type LibraryRecord =
  | { kind: 'book'; meta: BookMeta; chapters: ChapterData[] }
  | { kind: 'collection'; value: CollectionMeta }
  | { kind: 'annotation'; value: Annotation }
  | { kind: 'bookmark'; value: Bookmark }
  | { kind: 'translation'; bookId: string; key: string; value: unknown }
  | { kind: 'ai_chat'; bookId: string; messages: AiChatMessage[] }
  | { kind: 'setting'; key: string; value: unknown };

export type LibraryEntries = Map<string, LibraryRecord>;
export type LibraryChanges = Map<string, LibraryRecord | null>;
export type SyncFingerprints = Record<string, string>;
export type SyncBaseline = { records: SyncFingerprints; privateBooks: string[] };

type Change = { revision: number; value: LibraryRecord | null };

export type DeviceSnapshot = {
  version: 1;
  device: string;
  changes: Record<string, Change>;
};

const snapshotPrefix = 'plip-library-v1-';
export const snapshotLimit = 128 * 1024 * 1024;
const idPattern = /^[\w-]{1,160}$/;
const chapterIdPattern = /^[\w:-]{1,180}$/;

function validId(value: unknown, pattern = idPattern): value is string {
  return typeof value === 'string' && pattern.test(value);
}

export function parseTranslationBookId(key: string): string | null {
  if (!key.startsWith('book_translation_v1:')) return null;
  const rest = key.slice('book_translation_v1:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const len = Number(rest.slice(0, sep));
  if (!Number.isSafeInteger(len) || len <= 0) return null;
  const afterLen = rest.slice(sep + 1);
  const chars = Array.from(afterLen);
  if (chars.length <= len + 1 || chars[len] !== ':') return null;
  const bookId = chars.slice(0, len).join('');
  const suffix = chars.slice(len + 1).join('');
  return bookId && suffix ? bookId : null;
}

export function recordKey(record: LibraryRecord) {
  switch (record.kind) {
    case 'book': return 'b:' + record.meta.id;
    case 'collection': return 'x:' + record.value.id;
    case 'annotation': return 'a:' + record.value.id;
    case 'bookmark': return 'm:' + record.value.id;
    case 'translation': return 't:' + record.key;
    case 'ai_chat': return 'c:' + record.bookId;
    case 'setting': return 's:' + record.key;
  }
}

function bookId(record: LibraryRecord): string | null {
  switch (record.kind) {
    case 'book': return record.meta.id;
    case 'collection': return null;
    case 'annotation':
    case 'bookmark': return record.value.bookId;
    case 'translation':
    case 'ai_chat': return record.bookId;
    case 'setting': return null;
  }
}

function lastEdit(record: LibraryRecord): number {
  switch (record.kind) {
    case 'book': return record.meta.lastReadAt ?? record.meta.addedAt;
    case 'collection': return record.value.updatedAt;
    case 'annotation': return record.value.updatedAt;
    case 'bookmark': return record.value.createdAt;
    case 'translation': {
      const val = record.value as { updatedAt?: number } | null;
      return typeof val?.updatedAt === 'number' ? val.updatedAt : 1;
    }
    case 'ai_chat': {
      let maxTs = 1;
      for (const msg of record.messages) {
        if (typeof msg?.createdAt === 'number' && msg.createdAt > maxTs) maxTs = msg.createdAt;
      }
      return maxTs;
    }
    case 'setting': {
      if (Array.isArray(record.value)) {
        let maxTs = 1;
        for (const item of record.value as { updatedAt?: number; createdAt?: number }[]) {
          const ts = typeof item?.updatedAt === 'number' ? item.updatedAt : item?.createdAt;
          if (typeof ts === 'number' && ts > maxTs) maxTs = ts;
        }
        return maxTs;
      }
      return 1;
    }
  }
}

export function snapshotName(device: string) {
  return snapshotPrefix + device + '.json';
}

export function snapshotDevice(name: string) {
  if (!name.startsWith(snapshotPrefix) || !name.endsWith('.json')) return null;
  const device = name.slice(snapshotPrefix.length, -5);
  return /^[a-f0-9-]{36}$/.test(device) ? device : null;
}

function validRecord(record: LibraryRecord) {
  if (record.kind === 'book') {
    const { meta, chapters } = record;
    if (!meta || !validId(meta.id) || meta.isPrivate || typeof meta.title !== 'string'
      || typeof meta.author !== 'string' || !Array.isArray(meta.toc) || !meta.progress
      || typeof meta.progress.percent !== 'number' || !Array.isArray(chapters)
      || meta.totalChapters !== chapters.length) return false;
    const indexes = new Set<number>();
    const ids = new Set<string>();
    for (const chapter of chapters) {
      if (!chapter || !validId(chapter.id, chapterIdPattern) || chapter.bookId !== meta.id
        || !Number.isSafeInteger(chapter.index) || !Array.isArray(chapter.blocks)
        || indexes.has(chapter.index) || ids.has(chapter.id)) return false;
      indexes.add(chapter.index);
      ids.add(chapter.id);
    }
    return true;
  }
  if (record.kind === 'collection') {
    const { value } = record;
    return Boolean(value && validId(value.id) && typeof value.title === 'string'
      && (value.source === 'youtube-playlist' || value.source === 'youtube-channel' || value.source === 'manual')
      && typeof value.itemCount === 'number' && typeof value.addedAt === 'number'
      && typeof value.updatedAt === 'number');
  }
  if (record.kind === 'translation') {
    const parsedBook = parseTranslationBookId(record.key);
    return Boolean(parsedBook && validId(record.bookId) && parsedBook === record.bookId && record.value !== undefined);
  }
  if (record.kind === 'ai_chat') {
    return validId(record.bookId) && Array.isArray(record.messages);
  }
  if (record.kind === 'setting') {
    return (SYNCED_SETTING_KEYS as readonly string[]).includes(record.key) && record.value !== undefined;
  }
  if (record.kind !== 'annotation' && record.kind !== 'bookmark') return false;
  const { value } = record;
  return value && validId(value.id) && validId(value.bookId)
    && (record.kind !== 'annotation' || Array.isArray(record.value.thoughts));
}

export function parseDeviceSnapshot(text: string, device: string): DeviceSnapshot {
  const snapshot = JSON.parse(text) as DeviceSnapshot;
  if (snapshot?.version !== 1 || snapshot.device !== device || !snapshot.changes
    || typeof snapshot.changes !== 'object' || Array.isArray(snapshot.changes)) {
    throw new Error('invalid_cloud_library');
  }
  for (const [key, change] of Object.entries(snapshot.changes)) {
    if (!/^[bamtcsx]:.{1,260}$/.test(key) || !Number.isSafeInteger(change?.revision)
      || change.revision < 0 || (change.value !== null &&
        (!change.value || !validRecord(change.value) || recordKey(change.value) !== key))) {
      throw new Error('invalid_cloud_library');
    }
  }
  return snapshot;
}

async function fingerprint(record: LibraryRecord) {
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function libraryFingerprints(entries: LibraryEntries) {
  return Object.fromEntries(await Promise.all([...entries].map(async ([key, record]) => [key, await fingerprint(record)])));
}

export async function planLibrarySync(
  device: string, local: LibraryEntries, baseline: SyncBaseline, remote: DeviceSnapshot[],
  privateBooks: Set<string>, now = Date.now(),
) {
  const winning = new Map<string, { change: Change; device: string }>();
  let latest = 0;
  for (const snapshot of remote) {
    for (const [key, change] of Object.entries(snapshot.changes)) {
      latest = Math.max(latest, change.revision);
      const current = winning.get(key);
      if (!current || change.revision > current.change.revision
        || (change.revision === current.change.revision && snapshot.device > current.device)) {
        winning.set(key, { change, device: snapshot.device });
      }
    }
  }
  if (latest >= Number.MAX_SAFE_INTEGER) throw new Error('invalid_cloud_library');
  const seen = await libraryFingerprints(local);
  const revision = Math.max(now, latest + 1);
  const changes = { ...remote.find(snapshot => snapshot.device === device)?.changes };
  const wasPrivate = new Set(baseline.privateBooks);
  const sent: SyncFingerprints = {};
  const publish = (key: string, value: LibraryRecord | null) => {
    const change = { revision, value };
    changes[key] = change;
    winning.set(key, { change, device });
  };
  for (const [key, record] of local) {
    const previous = winning.get(key)?.change;
    const recordBook = bookId(record);
    if (previous && (!recordBook || !wasPrivate.has(recordBook))) {
      if (previous.value === null) continue;
      if (Object.hasOwn(baseline.records, key) ? baseline.records[key] === seen[key]
        : lastEdit(record) <= lastEdit(previous.value)) continue;
    }
    publish(key, record);
    sent[key] = seen[key];
  }
  for (const key of Object.keys(baseline.records)) {
    if (!local.has(key) && winning.get(key)?.change.value) publish(key, null);
  }
  for (const [key, { change }] of winning) {
    if (!change.value) continue;
    const recordBook = bookId(change.value);
    if (recordBook && privateBooks.has(recordBook)) publish(key, null);
  }
  for (const [key, change] of Object.entries(changes)) {
    if (!change.value) continue;
    const recordBook = bookId(change.value);
    if (recordBook && privateBooks.has(recordBook)) publish(key, null);
  }

  const merged: LibraryEntries = new Map();
  for (const [key, { change }] of winning) {
    if (change.value?.kind === 'book' || change.value?.kind === 'setting' || change.value?.kind === 'collection') merged.set(key, change.value);
  }
  for (const [key, { change }] of winning) {
    const record = change.value;
    const recordBook = record ? bookId(record) : null;
    if (record && record.kind !== 'book' && record.kind !== 'setting' && recordBook && merged.has('b:' + recordBook)) {
      merged.set(key, record);
    }
  }

  const next = await libraryFingerprints(merged);
  const apply: LibraryChanges = new Map();
  for (const key of local.keys()) {
    if (!merged.has(key)) apply.set(key, null);
  }
  for (const [key, record] of merged) {
    if (seen[key] !== next[key]) apply.set(key, record);
  }
  const hasOutgoing = Object.values(changes).some(change => change.revision === revision);
  const outgoing: DeviceSnapshot | null = hasOutgoing ? { version: 1, device, changes } : null;
  return { outgoing, apply, next: { records: next, privateBooks: [...privateBooks] }, sent };
}
