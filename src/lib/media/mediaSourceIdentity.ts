import type { CollectionMeta } from '../../types/book';

/**
 * Host-side identity rules for media that came from source plugins.
 *
 * Every plugin-imported book carries `mediaPluginId` + `mediaExternalId` and every
 * plugin-owned collection carries `sourcePluginId`. `YOUTUBE_SOURCE_PLUGIN_ID` is
 * defined here once for YouTube-specific host presentation and the yt-dlp engine.
 */
export const YOUTUBE_SOURCE_PLUGIN_ID = 'plip.youtube';

/** Source plugin that owns a collection, or `null` for manual collections. */
export function collectionSourcePluginId(
  collection: Pick<CollectionMeta, 'source' | 'sourcePluginId'>,
): string | null {
  if (collection.source === 'manual') return null;
  const explicit = collection.sourcePluginId?.trim();
  if (explicit) return explicit;
  // Legacy YouTube collections created/synced before `sourcePluginId` was
  // persisted still carry `source: 'youtube-channel' | 'youtube-playlist'`.
  if (collection.source === 'youtube-channel' || collection.source === 'youtube-playlist') {
    return YOUTUBE_SOURCE_PLUGIN_ID;
  }
  return null;
}

export interface MediaBookIdentity {
  mediaPluginId?: string;
  mediaExternalId?: string;
  youtubeVideoId?: string;
}

/** Source plugin a media book depends on, or `null` for non-plugin books. */
export function bookMediaPluginId(book: MediaBookIdentity): string | null {
  const explicit = book.mediaPluginId?.trim();
  if (explicit) return explicit;
  return book.youtubeVideoId?.trim() ? YOUTUBE_SOURCE_PLUGIN_ID : null;
}

export function mediaItemKey(pluginId: string, externalId: string): string {
  return `${pluginId}:${externalId}`;
}

/** Canonical `<pluginId>:<externalId>` key of a plugin media book, or `null`. */
export function bookMediaKey(book: MediaBookIdentity): string | null {
  const pluginId = bookMediaPluginId(book);
  const externalId = book.mediaExternalId?.trim() || book.youtubeVideoId?.trim();
  return pluginId && externalId ? mediaItemKey(pluginId, externalId) : null;
}

/** Key(s) a media book answers to for "already imported" checks. */
export function bookMediaKeys(book: MediaBookIdentity): string[] {
  const keys: string[] = [];
  const canonical = bookMediaKey(book);
  if (canonical) keys.push(canonical);
  const ytId = book.youtubeVideoId?.trim();
  if (ytId) {
    const ytKey = mediaItemKey(YOUTUBE_SOURCE_PLUGIN_ID, ytId);
    if (!keys.includes(ytKey)) keys.push(ytKey);
  }
  const extId = book.mediaExternalId?.trim();
  if (extId && !book.mediaPluginId?.trim()) {
    const bareKey = mediaItemKey('', extId);
    if (!keys.includes(bareKey)) keys.push(bareKey);
  }
  return keys;
}
