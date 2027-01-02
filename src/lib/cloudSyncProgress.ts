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

// Store sync intent and its last successful time separately from memory-only credentials.
// The intent survives a new tab or a reopened PWA window in IndexedDB, so a
// queued sync still runs after the app restarts; lastSync stays per-tab in the
// session storage of whichever tab performed the sync.
type CloudAccount = Pick<CloudSession, 'provider' | 'account'>;
const syncProgressKey = (session: CloudAccount) => 'plip-cloud-sync:' + session.provider + ':' + session.account;
const queuedKey = (session: CloudAccount) => 'plip-cloud-queued:' + session.provider + ':' + session.account;

export function readCloudSyncProgress(session: CloudAccount): CloudSyncProgress {
  try {
    const progress = JSON.parse(sessionStorage.getItem(syncProgressKey(session)) ?? 'null');
    return {
      queued: progress?.queued === true,
      lastSync: Number.isSafeInteger(progress?.lastSync) && progress.lastSync > 0 ? progress.lastSync : undefined,
    };
  } catch {
    return { queued: false };
  }
}

export function writeCloudSyncProgress(session: CloudAccount, progress: CloudSyncProgress) {
  try {
    sessionStorage.setItem(syncProgressKey(session), JSON.stringify(progress));
  } catch {
    // Sync still works for the current page when the browser blocks session storage.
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
