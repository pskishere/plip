import { strFromU8, unzip, type Unzipped } from 'fflate';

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

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function makeEntry(name: string, data: Uint8Array): ZipEntry {
  return {
    name,
    data,
    string: () => strFromU8(data),
    uint8array: () => data,
    arrayBuffer: () => {
      if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) {
        return data.buffer;
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      return copy.buffer;
    },
    blob: (type?: string) => {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      return new Blob([copy], type ? { type } : undefined);
    },
    base64: () => uint8ToBase64(data),
  };
}

export async function openZipArchive(buffer: ArrayBuffer): Promise<ZipArchive> {
  const unzipped = await new Promise<Unzipped>((resolve, reject) => {
    unzip(new Uint8Array(buffer), (error, files) => {
      if (error) reject(error);
      else resolve(files);
    });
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
