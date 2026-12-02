import type { Annotation, Bookmark, BookMeta, ChapterData } from '../../types/book';

export type LibraryRecord =
  | { kind: 'book'; meta: BookMeta; chapters: ChapterData[] }
  | { kind: 'annotation'; value: Annotation }
  | { kind: 'bookmark'; value: Bookmark };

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

export const snapshotPrefix = 'plip-library-v1-';
export const snapshotLimit = 128 * 1024 * 1024;
const idPattern = /^[\w-]{1,160}$/;
const chapterIdPattern = /^[\w:-]{1,180}$/;

function validId(value: unknown, pattern = idPattern): value is string {
  return typeof value === 'string' && pattern.test(value);
}

export function recordKey(record: LibraryRecord) {
  return record.kind === 'book' ? 'b:' + record.meta.id
    : (record.kind === 'annotation' ? 'a:' : 'm:') + record.value.id;
}

function bookId(record: LibraryRecord) {
  return record.kind === 'book' ? record.meta.id : record.value.bookId;
}

function lastEdit(record: LibraryRecord) {
  return record.kind === 'book' ? record.meta.lastReadAt ?? record.meta.addedAt
    : 'updatedAt' in record.value ? record.value.updatedAt : record.value.createdAt;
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
    if (!/^[bam]:[\w-]{1,160}$/.test(key) || !Number.isSafeInteger(change?.revision)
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
    if (previous && !wasPrivate.has(bookId(record))) {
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
    if (privateBooks.has(bookId(change.value))) publish(key, null);
  }
  for (const [key, change] of Object.entries(changes)) {
    if (!change.value) continue;
    if (privateBooks.has(bookId(change.value))) publish(key, null);
  }

  const merged: LibraryEntries = new Map();
  for (const [key, { change }] of winning) {
    if (change.value?.kind === 'book') merged.set(key, change.value);
  }
  for (const [key, { change }] of winning) {
    const record = change.value;
    if (record && record.kind !== 'book' && merged.has('b:' + record.value.bookId)) merged.set(key, record);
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
