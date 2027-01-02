import { blobPart, uint8ToBase64 } from './bytes';
import type { CloudProvider } from './cloudProviders';
import { getKV, setKV } from './storage/db';

export interface WebDavConfig {
  url: string;
  remotePath?: string;
  username: string;
  password: string;
  bypassProxy?: boolean;
}

export interface CloudSession {
  provider: CloudProvider;
  account: string;
  url: string;
  username: string;
  password: string;
  displayAccount?: string;
}

export type CloudSyncProgress = { queued: boolean; lastSync?: number };

// Store sync intent and its last successful time alongside an encrypted
// IndexedDB WebDAV session so page refreshes and reopened PWA windows stay
// signed in without keeping raw passwords in localStorage.
type CloudAccount = Pick<CloudSession, 'provider' | 'account'>;
const syncProgressKey = (session: CloudAccount) => 'plip-cloud-sync:' + session.provider + ':' + session.account;
const lastSyncKey = (session: CloudAccount) => 'plip-cloud-last-sync:' + session.provider + ':' + session.account;
const queuedKey = (session: CloudAccount) => 'plip-cloud-queued:' + session.provider + ':' + session.account;
const WEB_CLOUD_SESSION_KEY = 'plip-web-cloud-session-v1';
const WEB_CLOUD_SESSION_CRYPTO_KEY = 'plip-web-cloud-session-key-v1';

interface EncryptedWebSessionEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

interface PlainWebSessionEnvelope {
  v: 1;
  plain: CloudSession;
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

function normalizeWebCloudSession(raw: unknown): CloudSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Partial<CloudSession>;
  if (
    item.provider !== 'webdav'
    || typeof item.account !== 'string' || !item.account.trim()
    || typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url.trim())
    || typeof item.username !== 'string'
    || typeof item.password !== 'string'
  ) {
    return null;
  }
  return {
    provider: 'webdav',
    account: item.account.trim(),
    url: item.url.trim(),
    username: item.username,
    password: item.password,
    ...(typeof item.displayAccount === 'string' && item.displayAccount.trim()
      ? { displayAccount: item.displayAccount.trim() }
      : {}),
  };
}

async function getOrCreateWebSessionCryptoKey(): Promise<CryptoKey | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  try {
    const existing = await getKV<unknown>(WEB_CLOUD_SESSION_CRYPTO_KEY);
    if (isCryptoKey(existing)) return existing;
    const generated = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    await setKV(WEB_CLOUD_SESSION_CRYPTO_KEY, generated);
    // Verify the storage backend preserved the CryptoKey via structured clone.
    const verified = await getKV<unknown>(WEB_CLOUD_SESSION_CRYPTO_KEY);
    return isCryptoKey(verified) ? verified : null;
  } catch {
    return null;
  }
}

/** Persist the active web WebDAV session in IndexedDB (AES-256-GCM with a non-extractable key). */
export async function writeWebCloudSession(session: CloudSession): Promise<void> {
  const normalized = normalizeWebCloudSession(session);
  if (!normalized) return;
  try {
    const key = await getOrCreateWebSessionCryptoKey();
    if (key && typeof crypto !== 'undefined' && crypto.subtle) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plaintext = new TextEncoder().encode(JSON.stringify(normalized));
      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, blobPart(plaintext)),
      );
      const envelope: EncryptedWebSessionEnvelope = {
        v: 1,
        iv: uint8ToBase64(iv),
        ct: uint8ToBase64(ciphertext),
      };
      await setKV(WEB_CLOUD_SESSION_KEY, envelope);
      return;
    }
    const fallback: PlainWebSessionEnvelope = { v: 1, plain: normalized };
    await setKV(WEB_CLOUD_SESSION_KEY, fallback);
  } catch {
    // Non-fatal: the current tab remains signed in even if IndexedDB blocks writes.
  }
}

/** Restore a persisted web WebDAV session after a page reload or PWA relaunch. */
export async function readWebCloudSession(): Promise<CloudSession | null> {
  try {
    const raw = await getKV<unknown>(WEB_CLOUD_SESSION_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Partial<EncryptedWebSessionEnvelope & PlainWebSessionEnvelope>;
    if (typeof record.iv === 'string' && typeof record.ct === 'string') {
      if (typeof crypto === 'undefined' || !crypto.subtle) return null;
      const key = await getKV<unknown>(WEB_CLOUD_SESSION_CRYPTO_KEY);
      if (!isCryptoKey(key)) return null;
      const iv = base64ToUint8(record.iv);
      const ct = base64ToUint8(record.ct);
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: blobPart(iv) },
        key,
        blobPart(ct),
      );
      const parsed: unknown = JSON.parse(new TextDecoder().decode(decrypted));
      return normalizeWebCloudSession(parsed);
    }
    if (record.plain) {
      return normalizeWebCloudSession(record.plain);
    }
    return null;
  } catch {
    return null;
  }
}

/** Clear the persisted web WebDAV session and its encryption key on disconnect or auth expiry. */
export async function clearWebCloudSession(): Promise<void> {
  try {
    await Promise.all([
      setKV(WEB_CLOUD_SESSION_KEY, null),
      setKV(WEB_CLOUD_SESSION_CRYPTO_KEY, null),
    ]);
  } catch {
    // Ignore storage cleanup errors when disconnected.
  }
}

export function readCloudSyncProgress(session: CloudAccount): CloudSyncProgress {
  let queued = false;
  let lastSync: number | undefined;
  try {
    const progress = JSON.parse(sessionStorage.getItem(syncProgressKey(session)) ?? 'null');
    queued = progress?.queued === true;
    if (Number.isSafeInteger(progress?.lastSync) && progress.lastSync > 0) {
      lastSync = progress.lastSync;
    }
  } catch {
    // Ignore blocked sessionStorage.
  }
  if (lastSync === undefined) {
    try {
      const stored = Number(localStorage.getItem(lastSyncKey(session)));
      if (Number.isSafeInteger(stored) && stored > 0) {
        lastSync = stored;
      }
    } catch {
      // Ignore blocked localStorage.
    }
  }
  return { queued, lastSync };
}

export function writeCloudSyncProgress(session: CloudAccount, progress: CloudSyncProgress) {
  try {
    sessionStorage.setItem(syncProgressKey(session), JSON.stringify(progress));
  } catch {
    // Sync still works for the current page when the browser blocks session storage.
  }
  if (Number.isSafeInteger(progress.lastSync) && (progress.lastSync ?? 0) > 0) {
    try {
      localStorage.setItem(lastSyncKey(session), String(progress.lastSync));
    } catch {
      // Non-essential timestamp cache.
    }
  }
}

/** The queued intent outlives the tab, so the web reader syncs on its own after a restart. */
export async function readCloudSyncQueued(session: CloudAccount): Promise<boolean> {
  try {
    return Boolean(await getKV<boolean>(queuedKey(session)));
  } catch {
    return false;
  }
}

export async function writeCloudSyncQueued(session: CloudAccount, queued: boolean): Promise<void> {
  try {
    await setKV(queuedKey(session), queued);
  } catch {
    // Same as above: a blocked store only delays the next automatic sync.
  }
}

export function isCloudSyncRetryable(reason: unknown): boolean {
  return reason instanceof Error && (reason.message === 'cloud_unavailable'
    || reason.message === 'cloud_conflict');
}
