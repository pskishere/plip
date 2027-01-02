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
  return collection.sourcePluginId?.trim() || null;
}

export interface MediaBookIdentity {
  mediaPluginId?: string;
  mediaExternalId?: string;
}

/** Source plugin a media book depends on, or `null` for non-plugin books. */
export function bookMediaPluginId(book: MediaBookIdentity): string | null {
  return book.mediaPluginId?.trim() || null;
}

export function mediaItemKey(pluginId: string, externalId: string): string {
  return `${pluginId}:${externalId}`;
}

/** Canonical `<pluginId>:<externalId>` key of a plugin media book, or `null`. */
export function bookMediaKey(book: MediaBookIdentity): string | null {
  const pluginId = book.mediaPluginId?.trim();
  const externalId = book.mediaExternalId?.trim();
  return pluginId && externalId ? mediaItemKey(pluginId, externalId) : null;
}

/** Key(s) a media book answers to for "already imported" checks. */
export function bookMediaKeys(book: MediaBookIdentity): string[] {
  const externalId = book.mediaExternalId?.trim();
  if (!externalId) return [];
  const pluginId = book.mediaPluginId?.trim() ?? '';
  return [mediaItemKey(pluginId, externalId)];
}
