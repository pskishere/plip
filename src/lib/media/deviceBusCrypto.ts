/**
 * End-to-end AES-256-GCM encryption for device-bus payloads (such as live
 * paragraph translation requests and responses) using the user's cloud-stored
 * `busSecret`. The relay server never sees book text or translations.
 */

export interface EncryptedBusEnvelope {
  iv: string;
  ct: string;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const normalized = secret.trim();
  let cached = keyCache.get(normalized);
  if (!cached) {
    cached = (async () => {
      const material = new TextEncoder().encode(`plip-device-bus-e2e-v1:${normalized}`);
      const digest = await crypto.subtle.digest('SHA-256', material);
      return crypto.subtle.importKey(
        'raw',
        digest,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    if (keyCache.size >= 8) {
      const oldest = keyCache.keys().next().value;
      if (oldest !== undefined) keyCache.delete(oldest);
    }
    keyCache.set(normalized, cached);
    cached.catch(() => {
      if (keyCache.get(normalized) === cached) keyCache.delete(normalized);
    });
  }
  return cached;
}

export async function encryptBusPayload(
  secret: string,
  payload: unknown,
): Promise<EncryptedBusEnvelope | null> {
  const trimmed = secret.trim();
  if (!trimmed || typeof crypto === 'undefined' || !crypto.subtle) return null;
  try {
    const key = await deriveAesKey(trimmed);
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      plaintext,
    );
    return {
      iv: encodeBase64(iv),
      ct: encodeBase64(new Uint8Array(ciphertext)),
    };
  } catch {
    return null;
  }
}

export async function decryptBusPayload<T>(
  secret: string,
  envelope: { iv?: unknown; ct?: unknown } | null | undefined,
): Promise<T | null> {
  const trimmed = secret.trim();
  if (!trimmed || !envelope || typeof envelope.iv !== 'string' || typeof envelope.ct !== 'string') {
    return null;
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const iv = decodeBase64(envelope.iv);
  const ct = decodeBase64(envelope.ct);
  if (!iv || iv.byteLength !== 12 || !ct || ct.byteLength < 16) return null;
  try {
    const key = await deriveAesKey(trimmed);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ct as BufferSource,
    );
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decrypted)) as T;
  } catch {
    return null;
  }
}
