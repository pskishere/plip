import type { PendingBookImport } from '../../../components/bookshelf/ShelfBookCards';
import type { ShelfMediaSourceHost } from '../shelfMediaSourceHost';
import type {
  PluginCollectionItemImportOutcome,
  PluginCollectionRefreshOutcome,
} from '../../../core/plugins/mediaBookBuilder';
import {
  canonicalYoutubeCollectionId,
  findCollectionForSource,
} from '../../collections/collectionSource';
import type { translate as TranslateFn } from '../../i18n';
import type { CollectionMeta, CollectionPendingItem, ParsedBookResult } from '../../../types/book';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../mediaSourceIdentity';

/**
 * A channel can have hundreds of videos. Only the most recent ones are kept
 * as pending items, so the collection stays light enough to store and show.
 */
export const COLLECTION_PENDING_LIMIT = 100;

/** One entry of a plugin-resolved playlist / channel listing. */
export interface CollectionListingItem {
  videoId: string;
  title: string;
  durationSeconds: number;
  thumbnail: string;
}

export function collectionPendingItems(
  items: ReadonlyArray<
    Pick<CollectionListingItem, 'videoId' | 'title' | 'thumbnail' | 'durationSeconds'> & { url?: string }
  >,
): CollectionPendingItem[] {
  return items.slice(0, COLLECTION_PENDING_LIMIT).map((item) => ({
    videoId: item.videoId,
    title: item.title,
    thumbnail: item.thumbnail,
    durationSeconds: item.durationSeconds,
    ...(item.url ? { url: item.url } : {}),
  }));
}

/**
 * The URL a YouTube collection's videos are listed from.
 * Channels and playlists are addressed differently, and the id lives in a
 * different field for each.
 */
export function collectionSourceUrl(collection: CollectionMeta): string | null {
  if (collection.sourceUrl) return collection.sourceUrl;
  if (collection.source === 'youtube-channel') {
    const id = collection.youtubeChannelId ?? collection.youtubePlaylistId;
    if (!id) return null;
    return id.startsWith('UC')
      ? `https://www.youtube.com/channel/${id}`
      : `https://www.youtube.com/@${id}`;
  }
  if (collection.source === 'youtube-playlist') {
    const id = collection.youtubePlaylistId;
    return id ? `https://www.youtube.com/playlist?list=${id}` : null;
  }
  return null;
}

export function isYoutubeUrl(rawUrl: string): boolean {
  return /^(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be)\//i.test(rawUrl.trim());
}

/**
 * Build or update a YouTube collection record imported via the `plip.youtube` `.plipx` plugin,
 * keeping canonical cross-device collection IDs (`col_ytc_*` / `col_ytp_*`).
 */
export function upsertYoutubePluginCollection(
  existingCollections: CollectionMeta[],
  input: {
    externalId: string;
    kind: 'channel' | 'playlist';
    title: string;
    author?: string;
    cover?: string;
    sourceUrl: string;
    items: ReadonlyArray<
      Pick<CollectionListingItem, 'videoId' | 'title' | 'thumbnail' | 'durationSeconds'> & { url?: string }
    >;
    now?: number;
  },
): CollectionMeta {
  const isChannel = input.kind === 'channel';
  const timestamp = input.now ?? Date.now();
  const existing = findCollectionForSource(
    existingCollections,
    isChannel ? undefined : input.externalId,
    isChannel ? input.externalId : undefined,
  );
  const source = isChannel ? 'youtube-channel' : 'youtube-playlist';
  const pendingItems = input.items.length > 0 ? collectionPendingItems(input.items) : existing?.pendingItems;
  if (existing) {
    return {
      ...existing,
      title: input.title || existing.title,
      author: input.author || existing.author,
      cover: input.cover || existing.cover,
      sourcePluginId: YOUTUBE_SOURCE_PLUGIN_ID,
      sourceUrl: input.sourceUrl,
      itemCount: input.items.length || existing.itemCount,
      ...(pendingItems ? { pendingItems } : {}),
      updatedAt: timestamp,
    };
  }
  return {
    id:
      canonicalYoutubeCollectionId({
        source,
        youtubeChannelId: isChannel ? input.externalId : undefined,
        youtubePlaylistId: isChannel ? undefined : input.externalId,
      }) ?? `col_${timestamp.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: input.title || input.author || input.externalId,
    source,
    sourcePluginId: YOUTUBE_SOURCE_PLUGIN_ID,
    sourceUrl: input.sourceUrl,
    youtubePlaylistId: isChannel ? undefined : input.externalId,
    youtubeChannelId: isChannel ? input.externalId : undefined,
    author: input.author || undefined,
    cover: input.cover || undefined,
    itemCount: input.items.length,
    ...(pendingItems ? { pendingItems } : {}),
    addedAt: timestamp,
    updatedAt: timestamp,
  };
}

export interface MediaCollectionPluginBridge {
  refreshCollection: (collection: CollectionMeta) => Promise<PluginCollectionRefreshOutcome>;
  importCollectionItem: (
    collection: CollectionMeta,
    itemId: string,
    itemUrl?: string,
    options?: { onStatus?: (status: string) => void },
  ) => Promise<PluginCollectionItemImportOutcome>;
}

export interface YoutubeMediaSourceHostDeps {
  getCollections: () => CollectionMeta[];
  updateCollections: (updater: (previous: CollectionMeta[]) => CollectionMeta[]) => void;
  saveCollection: (collection: CollectionMeta) => Promise<void>;
  createPendingImport: (name: string) => PendingBookImport;
  addPendingImport: (entry: PendingBookImport) => void;
  updatePendingImport: (id: string, patch: Partial<PendingBookImport>) => void;
  removePendingImports: (ids: readonly string[]) => void;
  savePendingBook: (id: string, parsed: ParsedBookResult) => Promise<void>;
  prepareTranscript: (
    importId: string,
    videoId: string,
    bookId: string,
    bookTitle?: string,
  ) => Promise<void>;
  refreshLibrary: () => Promise<void>;
  translate: typeof TranslateFn;
  /** External `.plipx` plugin bridge that handles collection refresh and item resolution. */
  pluginBridge?: MediaCollectionPluginBridge;
  /** Optional yield before heavy import work so pending cards paint first. */
  yieldFrame?: () => Promise<void>;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const defaultYieldFrame = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

export interface CollectionBatchImportResult {
  imported: number;
  failed: number;
  lastError?: string;
}

export type CollectionBatchProgressCallback = (
  done: number,
  total: number,
  failed: number,
) => void;

export type CollectionBatchImportFn = {
  (
    videoIds: string[],
    collectionId: string,
    onProgress?: CollectionBatchProgressCallback,
  ): Promise<CollectionBatchImportResult>;
  (videoIds: string[], collectionId: string): Promise<void>;
};

export interface YoutubeMediaSourceHost extends Omit<ShelfMediaSourceHost, 'importCollectionItems'> {
  readonly importCollectionItems: CollectionBatchImportFn;
}

/**
 * Pure plugin-driven shelf collection host.
 * Refreshes collections and imports pending collection items strictly through
 * the owning installed `.plipx` media plugin (no legacy built-in scrapers).
 */
export function createYoutubeMediaSourceHost(
  deps: YoutubeMediaSourceHostDeps,
): YoutubeMediaSourceHost {
  const yieldFrame = deps.yieldFrame ?? defaultYieldFrame;
  const now = deps.now ?? Date.now;

  const missingPluginError = () => {
    const err = new Error(
      import.meta.env?.MODE === 'app-store'
        ? deps.translate('暂不支持直接导入该链接，请改用本地视频或字幕文件。')
        : deps.translate('缺少对应插件，请先在设置中安装对应的媒体源插件。'),
    ) as Error & { code?: string };
    err.code = 'plugin_missing';
    return err;
  };

  const isFatalBatchError = (error: unknown): boolean => {
    if (error && typeof error === 'object' && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'plugin_tripped' || code === 'auth_required' || code === 'plugin_missing') {
        return true;
      }
    }
    const msg = error instanceof Error ? error.message : String(error ?? '');
    return (
      msg === 'plugin_tripped'
      || msg === 'auth_required'
      || msg === 'plugin_missing'
      || msg.includes('缺少对应插件')
    );
  };

  const importCollectionVideo: ShelfMediaSourceHost['importCollectionVideo'] = async (
    videoId: string,
    collectionId: string,
  ) => {
    const collection = deps.getCollections().find((item) => item.id === collectionId);
    if (!collection) return;
    if (!deps.pluginBridge) throw missingPluginError();
    const pendingMatch = collection.pendingItems?.find((item) => item.videoId === videoId);
    const entry = deps.createPendingImport(pendingMatch?.title || videoId);
    deps.addPendingImport({ ...entry, progress: null, status: deps.translate('正在通过插件解析媒体…') });
    try {
      await yieldFrame();
      const outcome = await deps.pluginBridge.importCollectionItem(
        collection,
        videoId,
        pendingMatch?.url,
        { onStatus: (status) => deps.updatePendingImport(entry.id, { status }) },
      );
      if (!outcome.handled) {
        throw missingPluginError();
      }
      if ('error' in outcome && outcome.error) {
        const err = new Error(
          deps.translate('插件无法解析该媒体链接，请检查链接格式。'),
        ) as Error & { code?: string };
        err.code = outcome.error;
        throw err;
      }
      outcome.parsed.meta.collectionIds = Array.from(
        new Set([...(outcome.parsed.meta.collectionIds ?? []), collectionId]),
      );
      await deps.savePendingBook(entry.id, outcome.parsed);
      if (outcome.cuesCount === 0 && outcome.parsed.meta.youtubeVideoId) {
        await deps.prepareTranscript(
          entry.id,
          outcome.parsed.meta.youtubeVideoId,
          outcome.parsed.meta.id,
          outcome.parsed.meta.title,
        );
      }
    } finally {
      deps.removePendingImports([entry.id]);
      await deps.refreshLibrary();
    }
  };

  const importCollectionItemsImpl = async (
    videoIds: string[],
    collectionId: string,
    onProgress?: CollectionBatchProgressCallback,
  ): Promise<CollectionBatchImportResult> => {
    const total = videoIds.length;
    let imported = 0;
    let failed = 0;
    let done = 0;
    let lastError: string | undefined;

    for (const videoId of videoIds) {
      try {
        await importCollectionVideo(videoId, collectionId);
        imported += 1;
        done += 1;
        onProgress?.(done, total, failed);
      } catch (error) {
        console.error('Could not import the collection item', videoId, error);
        failed += 1;
        done += 1;
        lastError = error instanceof Error ? error.message : String(error);
        onProgress?.(done, total, failed);
        if (isFatalBatchError(error)) {
          break;
        }
      }
    }
    await deps.refreshLibrary();
    return {
      imported,
      failed,
      ...(lastError !== undefined ? { lastError } : {}),
    };
  };

  const importCollectionItems = importCollectionItemsImpl as CollectionBatchImportFn;

  const refreshCollection: ShelfMediaSourceHost['refreshCollection'] = async (
    collectionId: string,
  ) => {
    const collection = deps.getCollections().find((item) => item.id === collectionId);
    if (!collection) return;
    if (!deps.pluginBridge) throw missingPluginError();
    const refreshed = await deps.pluginBridge.refreshCollection(collection);
    if (!refreshed.handled) {
      throw missingPluginError();
    }
    const updated: CollectionMeta = {
      ...collection,
      title: refreshed.collection.title || collection.title,
      author: refreshed.collection.author || collection.author,
      cover: refreshed.coverDataUrl ?? refreshed.collection.coverUrl ?? collection.cover,
      sourcePluginId: collection.sourcePluginId ?? refreshed.pluginId,
      sourceUrl: collection.sourceUrl ?? refreshed.sourceUrl,
      itemCount: refreshed.collection.items.length,
      pendingItems: collectionPendingItems(
        refreshed.collection.items.map((item) => ({
          videoId: item.externalId,
          title: item.title,
          thumbnail: item.thumbnail,
          durationSeconds: item.durationSeconds,
          url: item.url,
        })),
      ),
      updatedAt: now(),
    };
    await deps.saveCollection(updated);
    deps.updateCollections((previous) =>
      previous.map((item) => (item.id === collectionId ? updated : item)),
    );
  };

  return {
    importCollectionItems,
    importCollectionVideo,
    refreshCollection,
  };
}
