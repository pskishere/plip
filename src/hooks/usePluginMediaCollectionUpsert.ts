import { useCallback, type MutableRefObject } from 'react';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../lib/media/mediaSourceIdentity';
import { collectionPendingItems, upsertYoutubePluginCollection } from '../lib/media/youtube/mediaSourceHost';
import { saveCollection } from '../lib/storage/db';
import type { CollectionMeta } from '../types/book';

export interface PluginMediaCollectionInput {
  pluginId: string;
  sourceUrl: string;
  coverDataUrl?: string;
  collection: {
    externalId: string;
    kind?: string;
    title: string;
    author?: string;
    coverUrl?: string;
    items: Array<{
      externalId: string;
      title: string;
      thumbnail?: string;
      durationSeconds?: number;
      url?: string;
    }>;
  };
}

/**
 * Shared optimistic upsert + rollback persistence for media collections imported
 * via URL import or an external media source plugin drawer.
 */
export function usePluginMediaCollectionUpsert(
  collectionsRef: MutableRefObject<CollectionMeta[]>,
  updateCollections: (updater: (previous: CollectionMeta[]) => CollectionMeta[]) => void,
) {
  return useCallback(async ({
    pluginId,
    sourceUrl,
    coverDataUrl,
    collection,
  }: PluginMediaCollectionInput): Promise<string> => {
    const mappedItems = collection.items.map((item) => ({
      videoId: item.externalId,
      title: item.title,
      thumbnail: item.thumbnail ?? '',
      durationSeconds: item.durationSeconds ?? 0,
      url: item.url,
    }));

    let nextCollection: CollectionMeta;
    let existed: boolean;

    if (pluginId === YOUTUBE_SOURCE_PLUGIN_ID) {
      const kind = collection.kind === 'channel' ? ('channel' as const) : ('playlist' as const);
      nextCollection = upsertYoutubePluginCollection(collectionsRef.current, {
        externalId: collection.externalId,
        kind,
        title: collection.title,
        author: collection.author,
        cover: coverDataUrl ?? collection.coverUrl,
        sourceUrl,
        items: mappedItems,
      });
      existed = collectionsRef.current.some((item) => item.id === nextCollection.id);
    } else {
      const { canonicalPluginCollectionId } = await import('../core/plugins/mediaBookBuilder');
      const now = Date.now();
      const canonicalId = canonicalPluginCollectionId(pluginId, collection.externalId);
      const existing = collectionsRef.current.find((item) => item.id === canonicalId);
      existed = Boolean(existing);
      nextCollection = {
        ...(existing ?? { addedAt: now }),
        id: canonicalId,
        title: collection.title || existing?.title || collection.externalId,
        source: 'plugin',
        sourcePluginId: pluginId,
        sourceUrl,
        author: collection.author || existing?.author || undefined,
        cover: coverDataUrl ?? collection.coverUrl ?? existing?.cover ?? undefined,
        itemCount: collection.items.length,
        pendingItems: collectionPendingItems(mappedItems),
        updatedAt: now,
      };
    }

    const savedId = nextCollection.id;
    updateCollections((previous) =>
      existed
        ? previous.map((item) => (item.id === savedId ? nextCollection : item))
        : [nextCollection, ...previous],
    );
    try {
      await saveCollection(nextCollection);
    } catch (error) {
      if (!existed) {
        updateCollections((previous) => previous.filter((item) => item.id !== savedId));
      }
      throw error;
    }
    return savedId;
  }, [collectionsRef, updateCollections]);
}
