import { uid } from '../utils';

export interface CustomFontMeta {
  id: string;
  name: string;
  fileName: string;
  family: string;
  size: number;
  addedAt: number;
}

export interface CustomFontRecord extends CustomFontMeta {
  data: ArrayBuffer;
}

const FONT_DB_NAME = 'plip-custom-fonts-v1';
const FONT_STORE = 'fonts';
const MAX_FONT_BYTES = 50 * 1024 * 1024;
const SUPPORTED_FONT_RE = /\.(ttf|otf|woff2?)$/i;

let fontDbPromise: Promise<IDBDatabase> | null = null;
const loadedFamilyPromises = new Map<string, Promise<string | null>>();
const registeredFaces = new Map<string, FontFace>();
const changeListeners = new Set<() => void>();

function notifyCustomFontsChanged() {
  for (const listener of changeListeners) listener();
}

export function subscribeCustomFonts(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function isSupportedFontFileName(fileName: string): boolean {
  return SUPPORTED_FONT_RE.test(fileName.trim());
}

function deriveCustomFontName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return base.slice(0, 48) || 'Custom Font';
}

function openFontDb(): Promise<IDBDatabase> {
  if (fontDbPromise) return fontDbPromise;
  fontDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(FONT_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FONT_STORE)) {
        db.createObjectStore(FONT_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      fontDbPromise = null;
      reject(req.error ?? new Error('Failed to open custom fonts database'));
    };
  });
  return fontDbPromise;
}

function toMeta(record: CustomFontRecord): CustomFontMeta {
  return {
    id: record.id,
    name: record.name,
    fileName: record.fileName,
    family: record.family,
    size: record.size,
    addedAt: record.addedAt,
  };
}

async function registerFontFace(family: string, data: ArrayBuffer): Promise<void> {
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) return;
  const existing = registeredFaces.get(family);
  if (existing) return;
  const face = new FontFace(family, data.slice(0));
  await face.load();
  document.fonts.add(face);
  registeredFaces.set(family, face);
}

export async function listCustomFonts(): Promise<CustomFontMeta[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openFontDb();
  return new Promise<CustomFontMeta[]>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readonly');
    const req = tx.objectStore(FONT_STORE).getAll();
    req.onsuccess = () => {
      const records = (req.result as CustomFontRecord[] | undefined) ?? [];
      resolve(records.map(toMeta).sort((a, b) => b.addedAt - a.addedAt));
    };
    req.onerror = () => reject(req.error);
  });
}

async function getCustomFontRecord(id: string): Promise<CustomFontRecord | null> {
  if (typeof indexedDB === 'undefined' || !id) return null;
  const db = await openFontDb();
  return new Promise<CustomFontRecord | null>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readonly');
    const req = tx.objectStore(FONT_STORE).get(id);
    req.onsuccess = () => resolve((req.result as CustomFontRecord | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function ensureCustomFontLoaded(id: string | undefined): Promise<string | null> {
  if (!id) return null;
  const existing = loadedFamilyPromises.get(id);
  if (existing) return existing;
  const task = (async () => {
    const record = await getCustomFontRecord(id);
    if (!record) {
      loadedFamilyPromises.delete(id);
      return null;
    }
    await registerFontFace(record.family, record.data);
    return record.family;
  })().catch(() => {
    loadedFamilyPromises.delete(id);
    return null;
  });
  loadedFamilyPromises.set(id, task);
  return task;
}

export async function importCustomFontFile(
  input: File | { name: string; data: ArrayBuffer },
): Promise<CustomFontMeta> {
  const fileName = input.name;
  if (!isSupportedFontFileName(fileName)) {
    throw new Error('UNSUPPORTED_FONT_FORMAT');
  }
  const data = input instanceof File ? await input.arrayBuffer() : input.data;
  if (!data || data.byteLength === 0) {
    throw new Error('EMPTY_FONT_FILE');
  }
  if (data.byteLength > MAX_FONT_BYTES) {
    throw new Error('FONT_TOO_LARGE');
  }

  const id = uid('font');
  const family = `plip-user-font-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const name = deriveCustomFontName(fileName);

  // Validate font binary by actually loading the FontFace before persisting.
  await registerFontFace(family, data);

  const record: CustomFontRecord = {
    id,
    name,
    fileName,
    family,
    size: data.byteLength,
    addedAt: Date.now(),
    data: data.slice(0),
  };

  const db = await openFontDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readwrite');
    tx.objectStore(FONT_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  loadedFamilyPromises.set(id, Promise.resolve(family));
  notifyCustomFontsChanged();
  return toMeta(record);
}

export async function deleteCustomFont(id: string): Promise<void> {
  if (typeof indexedDB === 'undefined' || !id) return;
  const record = await getCustomFontRecord(id).catch(() => null);
  const db = await openFontDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readwrite');
    tx.objectStore(FONT_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  loadedFamilyPromises.delete(id);
  if (record && typeof document !== 'undefined' && document.fonts) {
    const face = registeredFaces.get(record.family);
    if (face) {
      document.fonts.delete(face);
      registeredFaces.delete(record.family);
    }
  }
  notifyCustomFontsChanged();
}

export async function exportAllCustomFonts(): Promise<CustomFontRecord[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openFontDb();
  return new Promise<CustomFontRecord[]>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readonly');
    const req = tx.objectStore(FONT_STORE).getAll();
    req.onsuccess = () => resolve((req.result as CustomFontRecord[] | undefined) ?? []);
    req.onerror = () => reject(req.error);
  });
}

export async function restoreCustomFontsBatch(records: CustomFontRecord[]): Promise<number> {
  if (typeof indexedDB === 'undefined' || records.length === 0) return 0;
  const db = await openFontDb();
  let restored = 0;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readwrite');
    const store = tx.objectStore(FONT_STORE);
    for (const record of records) {
      if (!record?.id || !record.family || !(record.data instanceof ArrayBuffer)) continue;
      store.put(record);
      loadedFamilyPromises.delete(record.id);
      restored += 1;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  if (restored > 0) notifyCustomFontsChanged();
  return restored;
}
