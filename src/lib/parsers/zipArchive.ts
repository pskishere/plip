import { strFromU8, unzip, type Unzipped } from 'fflate';
import { blobPart, exactArrayBuffer, uint8ToBase64 } from '../bytes';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  string(): string;
  uint8array(): Uint8Array;
  arrayBuffer(): ArrayBuffer;
  blob(type?: string): Blob;
  base64(): string;
}

export interface ZipArchive {
  entries: ZipEntry[];
  file(path: string): ZipEntry | null;
  fileCaseInsensitive(path: string): ZipEntry | null;
  paths(): string[];
}

function makeEntry(name: string, data: Uint8Array): ZipEntry {
  return {
    name,
    data,
    string: () => strFromU8(data),
    uint8array: () => data,
    arrayBuffer: () => exactArrayBuffer(data),
    // Blob snapshots an ArrayBuffer view itself, so a shared buffer is the only case that needs a copy.
    blob: (type?: string) => new Blob([blobPart(data)], type ? { type } : undefined),
    base64: () => uint8ToBase64(data),
  };
}

export async function openZipArchive(
  buffer: ArrayBuffer,
  filter?: (file: { name: string; originalSize: number }) => boolean,
): Promise<ZipArchive> {
  const unzipped = await new Promise<Unzipped>((resolve, reject) => {
    const callback = (error: Error | null, files: Unzipped) => {
      if (error) reject(error);
      else resolve(files);
    };
    if (filter) {
      unzip(new Uint8Array(buffer), { filter }, callback);
    } else {
      unzip(new Uint8Array(buffer), callback);
    }
  });

  const byExact = new Map<string, ZipEntry>();
  const byLower = new Map<string, ZipEntry>();
  const entries: ZipEntry[] = [];

  for (const [name, data] of Object.entries(unzipped)) {
    if (name.endsWith('/')) continue;
    const entry = makeEntry(name, data);
    entries.push(entry);
    byExact.set(name, entry);
    const lower = name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, entry);
  }

  return {
    entries,
    file: (path: string) => byExact.get(path) ?? null,
    fileCaseInsensitive: (path: string) => byExact.get(path) ?? byLower.get(path.toLowerCase()) ?? null,
    paths: () => entries.map((e) => e.name),
  };
}
