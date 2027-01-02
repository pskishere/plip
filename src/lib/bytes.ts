const encoder = new TextEncoder();

/**
 * Bytes a Blob or WebCrypto call can read without an extra copy.
 *
 * An ArrayBuffer view is passed through: Blob snapshots that range itself.
 * A SharedArrayBuffer view is copied, because those calls reject it.
 */
export function blobPart(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.buffer instanceof ArrayBuffer) return data as Uint8Array<ArrayBuffer>;
  return new Uint8Array(data);
}

/**
 * An ArrayBuffer that contains exactly `data`.
 *
 * A view into a larger buffer, or a shared buffer, is copied. An array that
 * already owns its buffer is returned as-is, so hashing a PDF does not
 * allocate a second copy of it.
 */
export function exactArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (
    data.byteOffset === 0
    && data.byteLength === data.buffer.byteLength
    && data.buffer instanceof ArrayBuffer
  ) {
    return data.buffer;
  }
  return new Uint8Array(data).buffer;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', exactArrayBuffer(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Base64 of raw bytes.
 *
 * Spreading a whole buffer into `String.fromCharCode` blows the call stack in
 * WKWebView, and appending each chunk to one string copies the bytes so far.
 * Small chunks joined once stay under that limit and stay linear.
 */
export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x2000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
    reader.readAsDataURL(blob);
  });
}
