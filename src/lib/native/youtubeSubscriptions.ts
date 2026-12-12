import type { YoutubeSubscribedChannel } from './youtubeSource';

/**
 * The followed channels, cached on the device.
 *
 * Reading the list needs a signed-in YouTube session, which is slow and
 * rate-limited. The list rarely changes, so it is kept on the device and
 * only re-read when the user asks for it.
 */

const CACHE_KEY = 'plip.youtube.subscriptions';
const CACHE_VERSION = 1;

interface CachedSubscriptions {
  version: number;
  channels: YoutubeSubscribedChannel[];
  /** When the list was read, in epoch milliseconds. */
  fetchedAt: number;
}

function readCache(): CachedSubscriptions | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSubscriptions;
    if (parsed.version !== CACHE_VERSION || !Array.isArray(parsed.channels)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The channels from the last successful read, if there are any. */
export function loadCachedYoutubeSubscriptions(): YoutubeSubscribedChannel[] {
  return readCache()?.channels ?? [];
}

/** When the list was last read, or 0 when it was never read. */
export function cachedYoutubeSubscriptionsAt(): number {
  return readCache()?.fetchedAt ?? 0;
}

export function saveCachedYoutubeSubscriptions(channels: YoutubeSubscribedChannel[]): void {
  try {
    const payload: CachedSubscriptions = {
      version: CACHE_VERSION,
      channels,
      fetchedAt: Date.now(),
    };
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch {
    // A full or unavailable storage just means the list is read again.
  }
}

export function clearCachedYoutubeSubscriptions(): void {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // Nothing to clear.
  }
}
