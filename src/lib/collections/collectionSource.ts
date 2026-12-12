import type { CollectionMeta } from '../../types/book';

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
