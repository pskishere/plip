import type { PendingBookImport } from '../../components/bookshelf/ShelfBookCards';
import type { ShelfMediaSourceHost } from '../../core/plugins/mediaSourceHost';
import {
  canonicalYoutubeCollectionId,
  collectionCreationKey,
  findChannelCollection,
  findCollectionForSource,
  type CollectionCreations,
} from '../../lib/collections/collectionSource';
import type { translate as TranslateFn } from '../../lib/i18n';
import type { YoutubeCaptionTrack } from '../../lib/native/youtube';
import type {
  YoutubePlaylistInfo,
  YoutubePlaylistItem,
  YoutubeSourceKind,
  YoutubeSubscribedChannel,
} from '../../lib/native/youtubeSource';
import type { CollectionMeta, ParsedBookResult } from '../../types/book';

/**
 * A channel can have hundreds of videos. Only the most recent ones are kept
 * as pending items, so the collection stays light enough to store and show.
 */
export const COLLECTION_PENDING_LIMIT = 100;

export function collectionPendingItems(
  items: ReadonlyArray<Pick<YoutubePlaylistItem, 'videoId' | 'title' | 'thumbnail' | 'durationSeconds'>>,
): YoutubePlaylistItem[] {
  return items.slice(0, COLLECTION_PENDING_LIMIT).map((item) => ({
    videoId: item.videoId,
    title: item.title,
    thumbnail: item.thumbnail,
    durationSeconds: item.durationSeconds,
  }));
}

/**
 * The URL a YouTube collection's videos are listed from.
 * Channels and playlists are addressed differently, and the id lives in a
 * different field for each.
 */
export function collectionSourceUrl(collection: CollectionMeta): string | null {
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

export type YoutubeNativeModule = Pick<
  typeof import('../../lib/native/youtube'),
  | 'fetchYoutubeInfo'
  | 'fetchYoutubeCues'
  | 'buildYoutubeBook'
  | 'pickYoutubeCaptionTrack'
  | 'fetchYoutubePlaylist'
  | 'fetchYoutubeSubscriptions'
>;

export interface YoutubeMediaSourceHostDeps {
  getCollections: () => CollectionMeta[];
  updateCollections: (updater: (previous: CollectionMeta[]) => CollectionMeta[]) => void;
  saveCollection: (collection: CollectionMeta) => Promise<void>;
  collectionCreations: CollectionCreations;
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
  showToast: (message: string) => void;
  translate: typeof TranslateFn;
  /** Optional yield before heavy import work so pending cards paint first. */
  yieldFrame?: () => Promise<void>;
  /** Injectable native YouTube loader for testing. */
  loadYoutube?: () => Promise<YoutubeNativeModule>;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const defaultYieldFrame = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

const defaultLoadYoutube = (): Promise<YoutubeNativeModule> =>
  import('../../lib/native/youtube');

/**
 * Build the host-side media source adapter backed by Plip's YouTube bridge.
 * Keeps collection deduplication, optimistic shelf updates, transcript prep,
 * and legacy channel-title repair out of the root app shell.
 */
export function createYoutubeMediaSourceHost(
  deps: YoutubeMediaSourceHostDeps,
): ShelfMediaSourceHost {
  const yieldFrame = deps.yieldFrame ?? defaultYieldFrame;
  const loadYoutube = deps.loadYoutube ?? defaultLoadYoutube;
  const now = deps.now ?? Date.now;

  const importVideo: ShelfMediaSourceHost['importVideo'] = async (
    url: string,
    track: YoutubeCaptionTrack | null,
    onStage: (status: string) => void,
  ) => {
    const { fetchYoutubeInfo, fetchYoutubeCues, buildYoutubeBook } = await loadYoutube();
    const entry = deps.createPendingImport('youtube');
    deps.addPendingImport({ ...entry, progress: null, status: deps.translate('正在获取视频信息…') });
    try {
      await yieldFrame();
      const info = await fetchYoutubeInfo(url);
      deps.updatePendingImport(entry.id, { status: deps.translate('正在抓取字幕…') });
      let cues: { start: number; end: number; text: string }[] = [];
      if (track) {
        try {
          cues = await fetchYoutubeCues(track);
        } catch (error) {
          console.warn('YouTube captions unavailable, importing without subtitles', error);
        }
      }
      const parsed = await buildYoutubeBook(info, cues);
      await deps.savePendingBook(entry.id, parsed);
      // A video without captions needs the local recogniser. It runs here,
      // on the shelf, so the user does not have to open the reader first.
      if (!cues.length && info.videoId) {
        await deps.prepareTranscript(entry.id, info.videoId, parsed.meta.id, parsed.meta.title);
      }
    } finally {
      onStage('');
      deps.removePendingImports([entry.id]);
    }
  };

  const importCollectionVideo: ShelfMediaSourceHost['importCollectionVideo'] = async (
    videoId: string,
    collectionId: string,
  ) => {
    const {
      fetchYoutubeInfo,
      fetchYoutubeCues,
      buildYoutubeBook,
      pickYoutubeCaptionTrack,
    } = await loadYoutube();
    const entry = deps.createPendingImport('youtube');
    deps.addPendingImport({ ...entry, progress: null, status: deps.translate('正在获取视频信息…') });
    try {
      await yieldFrame();
      const info = await fetchYoutubeInfo(`https://www.youtube.com/watch?v=${videoId}`);
      deps.updatePendingImport(entry.id, { status: deps.translate('正在抓取字幕…') });
      let cues: { start: number; end: number; text: string }[] = [];
      try {
        const track = pickYoutubeCaptionTrack(info.captionTracks);
        if (track) cues = await fetchYoutubeCues(track);
      } catch (error) {
        console.warn('YouTube captions unavailable, importing without subtitles', error);
      }
      const parsed = await buildYoutubeBook(info, cues);
      parsed.meta.collectionIds = Array.from(
        new Set([...(parsed.meta.collectionIds ?? []), collectionId]),
      );
      await deps.savePendingBook(entry.id, parsed);
      // A video without captions needs the local recogniser. It runs here,
      // on the shelf, so the user does not have to open the reader first.
      if (!cues.length && info.videoId) {
        await deps.prepareTranscript(entry.id, info.videoId, parsed.meta.id, parsed.meta.title);
      }
    } finally {
      deps.removePendingImports([entry.id]);
    }
    // The shelf counts the collection's members, so it has to re-read them.
    await deps.refreshLibrary();
  };

  const importCollectionItems: ShelfMediaSourceHost['importCollectionItems'] = async (
    videoIds: string[],
    collectionId: string,
  ) => {
    for (const videoId of videoIds) {
      try {
        await importCollectionVideo(videoId, collectionId);
      } catch (error) {
        console.error('Could not import the collection item', videoId, error);
      }
    }
    await deps.refreshLibrary();
  };

  const refreshCollection: ShelfMediaSourceHost['refreshCollection'] = async (
    collectionId: string,
  ) => {
    const collection = deps.getCollections().find((item) => item.id === collectionId);
    if (!collection) return;
    const { fetchYoutubePlaylist, fetchYoutubeSubscriptions } = await loadYoutube();
    let url = collectionSourceUrl(collection);
    let channelId = collection.youtubeChannelId;
    if (!url) {
      // Collections made before the channel id was recorded can still be
      // repaired: the subscription list knows every channel by name.
      const channels = await fetchYoutubeSubscriptions();
      const match =
        channels.find((channel) => channel.title === collection.title)
        ?? channels.find((channel) => channel.title.toLowerCase() === collection.title.toLowerCase());
      if (!match) {
        throw new Error(deps.translate('这个合集没有记录来源地址，无法重新读取视频。'));
      }
      channelId = match.channelId;
      url = collectionSourceUrl({ ...collection, youtubeChannelId: match.channelId });
      if (!url) {
        throw new Error(deps.translate('这个合集没有记录来源地址，无法重新读取视频。'));
      }
    }
    const info = await fetchYoutubePlaylist(url);
    const updated: CollectionMeta = {
      ...collection,
      youtubeChannelId: channelId,
      itemCount: info.items.length,
      pendingItems: collectionPendingItems(info.items),
      updatedAt: now(),
    };
    await deps.saveCollection(updated);
    deps.updateCollections((previous) =>
      previous.map((item) => (item.id === collectionId ? updated : item)),
    );
  };

  const createCollection: ShelfMediaSourceHost['createCollection'] = async (
    info: Pick<YoutubePlaylistInfo, 'title' | 'author' | 'playlistId' | 'thumbnail' | 'itemCount'>,
    kind: YoutubeSourceKind,
  ) => {
    const isChannel = kind === 'channel';
    // Two imports of the same source that overlap must not both create a
    // collection: the second one waits for the first.
    const key = collectionCreationKey(isChannel ? 'channel' : 'playlist', info.playlistId);
    return deps.collectionCreations.run(key, async () => {
      const timestamp = now();
      // The same playlist or channel must not end up on the shelf twice:
      // an existing collection for the same source is reused instead.
      const existing = findCollectionForSource(
        deps.getCollections(),
        isChannel ? undefined : info.playlistId,
        isChannel ? info.playlistId : undefined,
      );
      if (existing) {
        const refreshed: CollectionMeta = {
          ...existing,
          title: info.title || existing.title,
          author: info.author || existing.author,
          cover: info.thumbnail || existing.cover,
          itemCount: info.itemCount,
          updatedAt: timestamp,
        };
        await deps.saveCollection(refreshed);
        deps.updateCollections((previous) =>
          previous.map((item) => (item.id === refreshed.id ? refreshed : item)),
        );
        return refreshed.id;
      }
      const source = isChannel ? 'youtube-channel' : 'youtube-playlist';
      const collection: CollectionMeta = {
        id:
          canonicalYoutubeCollectionId({
            source,
            youtubeChannelId: isChannel ? info.playlistId : undefined,
            youtubePlaylistId: isChannel ? undefined : info.playlistId,
          }) ?? `col_${timestamp.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        title: info.title || (isChannel ? info.author : info.playlistId),
        source,
        youtubePlaylistId: isChannel ? undefined : info.playlistId,
        youtubeChannelId: isChannel ? info.playlistId : undefined,
        author: info.author || undefined,
        cover: info.thumbnail || undefined,
        itemCount: info.itemCount,
        addedAt: timestamp,
        updatedAt: timestamp,
      };
      // The collection goes on the shelf before it is written, so an
      // import that overlaps sees it instead of making a second one.
      deps.updateCollections((previous) => [collection, ...previous]);
      try {
        await deps.saveCollection(collection);
      } catch (error) {
        // The shelf must not keep a collection that was never written:
        // it would be there until the next reload, and gone after it.
        deps.updateCollections((previous) => previous.filter((item) => item.id !== collection.id));
        throw error;
      }
      return collection.id;
    });
  };

  const createChannelCollection: ShelfMediaSourceHost['createChannelCollection'] = async (
    channel: YoutubeSubscribedChannel,
  ) => {
    // Two clicks on the same channel must not make two collections: the
    // second one waits for the first.
    const key = collectionCreationKey('channel', channel.channelId);
    await deps.collectionCreations.run(key, async () => {
      const timestamp = now();
      // Turning the same channel into a collection twice must not put two
      // copies on the shelf: the existing one is refreshed instead.
      const existing = findChannelCollection(deps.getCollections(), channel);
      const draft: CollectionMeta = existing
        ? {
            ...existing,
            title: channel.title || existing.title,
            cover: channel.thumbnail || existing.cover,
            updatedAt: timestamp,
          }
        : {
            id:
              canonicalYoutubeCollectionId({
                source: 'youtube-channel',
                youtubeChannelId: channel.channelId,
              }) ?? `col_${timestamp.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            title: channel.title || channel.handle,
            source: 'youtube-channel',
            youtubeChannelId: channel.channelId,
            author: channel.title || undefined,
            cover: channel.thumbnail || undefined,
            itemCount: 0,
            addedAt: timestamp,
            updatedAt: timestamp,
          };
      // The collection goes on the shelf before the slow work starts, so an
      // import that overlaps finds it instead of making a second one.
      if (!existing) deps.updateCollections((previous) => [draft, ...previous]);
      // Pull the channel's uploads straight away: a collection the user cannot
      // fill would just look empty on the shelf.
      let collection = draft;
      let listingFailed = false;
      try {
        const { fetchYoutubePlaylist } = await loadYoutube();
        const info = await fetchYoutubePlaylist(
          channel.channelId.startsWith('UC')
            ? `https://www.youtube.com/channel/${channel.channelId}`
            : `https://www.youtube.com/@${channel.channelId}`,
        );
        collection = {
          ...draft,
          itemCount: info.items.length,
          pendingItems: collectionPendingItems(info.items),
          cover: draft.cover || info.thumbnail || undefined,
        };
      } catch (error) {
        // A collection the reader cannot fill is better explained than
        // shown as an empty shelf entry.
        console.warn('Could not list the channel uploads', error);
        listingFailed = true;
      }
      await deps.saveCollection(collection);
      deps.updateCollections((previous) =>
        previous.map((item) => (item.id === collection.id ? collection : item)),
      );
      deps.showToast(deps.translate('已创建合集「{title}」', { title: collection.title }));
      if (listingFailed) {
        deps.showToast(deps.translate('无法获取该频道的投稿，请稍后再试。'));
      }
    });
  };

  return {
    importVideo,
    createCollection,
    importCollectionItems,
    importCollectionVideo,
    refreshCollection,
    createChannelCollection,
  };
}
