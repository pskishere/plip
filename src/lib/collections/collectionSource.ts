import type { CollectionMeta } from '../../types/book';
import { bookMediaKey, collectionSourcePluginId } from '../media/mediaSourceIdentity';

/**
 * The collection that already holds a given YouTube source, if any.
 *
 * The same channel or playlist must not end up on the shelf twice: importing
 * it again refreshes the collection that is already there. A playlist and a
 * channel are addressed by their own id, so only one of the two is looked at.
 */
export function findCollectionForSource(
  collections: CollectionMeta[],
  playlistId?: string,
  channelId?: string,
): CollectionMeta | undefined {
  if (playlistId) {
    const match = collections.find((collection) => collection.youtubePlaylistId === playlistId);
    if (match) return match;
  }
  if (channelId) {
    return collections.find((collection) => collection.youtubeChannelId === channelId);
  }
  return undefined;
}

/**
 * The collection that already holds a given channel, if any.
 *
 * A channel that was imported from a handle link carries that handle as its
 * id, so a channel that arrives with its real id (UC…) has to be matched by
 * name as well — otherwise the same channel ends up on the shelf twice.
 */
export function findChannelCollection(
  collections: CollectionMeta[],
  channel: { channelId: string; title: string },
): CollectionMeta | undefined {
  const exact = collections.find((collection) => collection.youtubeChannelId === channel.channelId);
  if (exact) return exact;
  const title = channel.title.trim().toLowerCase();
  if (!title) return undefined;
  return collections.find((collection) => {
    if (collection.source !== 'youtube-channel') return false;
    const id = collection.youtubeChannelId ?? '';
    // A real channel id starts with UC; anything else came from a handle.
    if (id.startsWith('UC')) return false;
    return collection.title.trim().toLowerCase() === title;
  });
}

/**
 * The id both devices use for one YouTube channel or playlist.
 *
 * A collection created on the phone used to get a random id, and the Mac
 * created another. The videos then synced as books but landed in neither
 * collection. The source id is already unique, so the collection id is too.
 */
export function canonicalYoutubeCollectionId(
  collection: Pick<CollectionMeta, 'source' | 'youtubeChannelId' | 'youtubePlaylistId'>,
): string | null {
  if (collection.source === 'youtube-channel') {
    const id = collection.youtubeChannelId?.trim();
    return id ? `col_ytc_${id}` : null;
  }
  if (collection.source === 'youtube-playlist') {
    const id = collection.youtubePlaylistId?.trim();
    return id ? `col_ytp_${id}` : null;
  }
  return null;
}

export interface SharedVideoCollectionPlan {
  /** Collections whose id changed and must be written before the old row is removed. */
  save: CollectionMeta[];
  /** Random ids replaced by the shared YouTube id. */
  removeIds: string[];
  /** Books whose collection membership changed. */
  bookCollections: { bookId: string; collectionIds: string[] }[];
}

const collectionMediaScope = collectionSourcePluginId;
const bookMediaScopeKey = bookMediaKey;

/**
 * Make phone and Mac agree on which videos belong to a YouTube or plugin collection.
 *
 * Random collection ids are rewritten to the shared YouTube id, and a video
 * that is already on the shelf (imported on either device) joins the local
 * collection that lists it. Matching is scoped by `${pluginId}:${externalId}`
 * so multiple third-party media plugins never collide on identical item IDs.
 */
export function planSharedVideoCollections<
  T extends {
    id: string;
    youtubeVideoId?: string;
    mediaPluginId?: string;
    mediaExternalId?: string;
    collectionIds?: string[];
  },
>(
  collections: CollectionMeta[],
  books: T[],
): SharedVideoCollectionPlan {
  const remap = new Map<string, string>();
  const byCanonical = new Map<string, CollectionMeta>();
  const save: CollectionMeta[] = [];
  const removeIds: string[] = [];

  for (const collection of collections) {
    const canonical = canonicalYoutubeCollectionId(collection);
    if (!canonical) continue;
    const existing = byCanonical.get(canonical);
    if (collection.id === canonical) {
      if (!existing) byCanonical.set(canonical, collection);
      continue;
    }
    if (existing) {
      remap.set(collection.id, existing.id);
      removeIds.push(collection.id);
      // Keep the copy that actually listed the channel. A freshly created
      // collection can otherwise wipe the list the other device already had.
      if ((existing.pendingItems?.length ?? 0) === 0 && (collection.pendingItems?.length ?? 0) > 0) {
        const filled: CollectionMeta = {
          ...existing,
          pendingItems: collection.pendingItems,
          itemCount: collection.itemCount || existing.itemCount,
        };
        byCanonical.set(canonical, filled);
        const index = save.findIndex((item) => item.id === filled.id);
        if (index >= 0) save[index] = filled;
        else save.push(filled);
      }
      continue;
    }
    const rewritten: CollectionMeta = { ...collection, id: canonical };
    byCanonical.set(canonical, rewritten);
    remap.set(collection.id, canonical);
    save.push(rewritten);
    removeIds.push(collection.id);
  }

  const rewritten = new Map<string, CollectionMeta>();
  for (const collection of collections) {
    const nextId = remap.get(collection.id) ?? collection.id;
    const canonical = byCanonical.get(nextId);
    const next = canonical ?? collection;
    if (!rewritten.has(next.id)) rewritten.set(next.id, next);
  }

  const videoCollections = new Map<string, string[]>();
  for (const collection of rewritten.values()) {
    const scope = collectionMediaScope(collection);
    if (!scope) continue;
    for (const item of collection.pendingItems ?? []) {
      const scopedKey = `${scope}:${item.videoId}`;
      const list = videoCollections.get(scopedKey) ?? [];
      if (!list.includes(collection.id)) list.push(collection.id);
      videoCollections.set(scopedKey, list);
    }
  }

  const bookCollections: SharedVideoCollectionPlan['bookCollections'] = [];
  for (const book of books) {
    const current = book.collectionIds ?? [];
    const remapped = current.map((id) => remap.get(id) ?? id);
    const mediaKey = bookMediaScopeKey(book);
    const adopted = mediaKey ? videoCollections.get(mediaKey) ?? [] : [];
    const next: string[] = [];
    for (const id of [...remapped, ...adopted]) {
      if (id && !next.includes(id)) next.push(id);
    }
    if (next.length !== current.length || next.some((id, index) => id !== current[index])) {
      bookCollections.push({ bookId: book.id, collectionIds: next });
    }
  }

  return { save, removeIds, bookCollections };
}

/** The key a collection is filed under while it is being created. */
export function collectionCreationKey(kind: 'channel' | 'playlist', id: string): string {
  return `${kind}:${id}`;
}

/**
 * One creation per source, no matter how many imports overlap.
 *
 * Turning a channel into a collection takes a while — the channel's videos
 * are listed first — and the shelf is only written at the end. Two imports
 * that overlap would both find nothing on the shelf and both add a copy, so
 * the second one waits for the first instead of making a second collection.
 */
export class CollectionCreations {
  private readonly running = new Map<string, Promise<unknown>>();

  /** Run the creation for a source, or wait for the one already running. */
  run<T>(key: string, creation: () => Promise<T>): Promise<T> {
    const running = this.running.get(key);
    if (running) return running as Promise<T>;
    const promise = creation();
    this.running.set(key, promise);
    const forget = () => {
      if (this.running.get(key) === promise) this.running.delete(key);
    };
    promise.then(forget, forget);
    return promise;
  }
}
