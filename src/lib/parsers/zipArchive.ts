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
  // Keep each spread small enough for WebKit/iOS WKWebView call-stack limits
  // and join once instead of quadratic string concatenation.
  const chunkSize = 0x2000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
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
      // Avoid an intermediate full-buffer copy when backed by a standard ArrayBuffer;
      // the Blob constructor already snapshots the view's bytes internally.
      const part: BlobPart = data.buffer instanceof ArrayBuffer
        ? (data as Uint8Array<ArrayBuffer>)
        : new Uint8Array(data);
      return new Blob([part], type ? { type } : undefined);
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
