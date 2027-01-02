import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bookMediaKey,
  bookMediaKeys,
  bookMediaPluginId,
  collectionSourcePluginId,
  YOUTUBE_SOURCE_PLUGIN_ID,
} from './mediaSourceIdentity.ts';
import {
  importPluginCollectionItem,
  refreshPluginCollection,
} from '../../core/plugins/mediaBookBuilder.ts';
import { planSharedVideoCollections } from '../collections/collectionSource.ts';
import { resolveCollectionSubpageLayout } from '../../components/bookshelf/bookshelfHelpers.ts';

test('collectionSourcePluginId falls back to YOUTUBE_SOURCE_PLUGIN_ID for legacy YouTube collections without sourcePluginId', () => {
  assert.equal(
    collectionSourcePluginId({ source: 'youtube-channel', sourcePluginId: undefined }),
    YOUTUBE_SOURCE_PLUGIN_ID,
  );
  assert.equal(
    collectionSourcePluginId({ source: 'youtube-playlist', sourcePluginId: '' }),
    YOUTUBE_SOURCE_PLUGIN_ID,
  );
  assert.equal(
    collectionSourcePluginId({ source: 'youtube-playlist', sourcePluginId: 'custom.video' }),
    'custom.video',
  );
  assert.equal(
    collectionSourcePluginId({ source: 'manual', sourcePluginId: YOUTUBE_SOURCE_PLUGIN_ID }),
    null,
  );
});

test('legacy YouTube books resolve media plugin id and deduplication keys via youtubeVideoId', () => {
  const legacyBook = { youtubeVideoId: 'ohiY5Eyo--8' };
  assert.equal(bookMediaPluginId(legacyBook), YOUTUBE_SOURCE_PLUGIN_ID);
  assert.equal(bookMediaKey(legacyBook), `${YOUTUBE_SOURCE_PLUGIN_ID}:ohiY5Eyo--8`);
  assert.deepEqual(bookMediaKeys(legacyBook), [`${YOUTUBE_SOURCE_PLUGIN_ID}:ohiY5Eyo--8`]);

  const thirdPartyBook = { mediaPluginId: 'community.bilibili', mediaExternalId: 'BV1xx' };
  assert.equal(bookMediaPluginId(thirdPartyBook), 'community.bilibili');
  assert.equal(bookMediaKey(thirdPartyBook), 'community.bilibili:BV1xx');
  assert.deepEqual(bookMediaKeys(thirdPartyBook), ['community.bilibili:BV1xx']);
});

test('legacy Bloomberg News YouTube collection imports and refreshes via installed YOUTUBE_SOURCE_PLUGIN_ID plugin', async () => {
  const legacyCollection = {
    id: 'col_ytc_UChirEOpgFCupRAk5etXqPaA',
    title: 'Bloomberg News',
    source: 'youtube-channel',
    youtubeChannelId: 'UChirEOpgFCupRAk5etXqPaA',
    itemCount: 100,
    pendingItems: [
      {
        videoId: 'dQw4w9WgXcQ',
        title: 'Weak Jobs Data Cast Doubt on 2027 Fed Hikes',
        thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        durationSeconds: 180,
      },
    ],
    addedAt: 1,
    updatedAt: 1,
  };

  const installedPlugin = {
    enabled: true,
    manifest: {
      id: YOUTUBE_SOURCE_PLUGIN_ID,
      capabilities: ['media-resolve', 'media-collection', 'media-subtitles'],
    },
  };

  const resolvedUrls = [];
  const runtime = {
    refresh: async () => [installedPlugin],
    findMediaPluginForUrl: () => installedPlugin,
    resolveCollection: async (pluginId, url) => {
      resolvedUrls.push({ kind: 'collection', pluginId, url });
      return {
        externalId: 'UChirEOpgFCupRAk5etXqPaA',
        kind: 'channel',
        title: 'Bloomberg News',
        items: [
          {
            externalId: 'dQw4w9WgXcQ',
            title: 'Weak Jobs Data Cast Doubt on 2027 Fed Hikes',
            thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            durationSeconds: 180,
          },
        ],
      };
    },
    resolveMedia: async (pluginId, url) => {
      resolvedUrls.push({ kind: 'media', pluginId, url });
      return {
        externalId: 'dQw4w9WgXcQ',
        title: 'Weak Jobs Data Cast Doubt on 2027 Fed Hikes',
        author: 'Bloomberg News',
        duration: 180,
        playable: { kind: 'embed', url: 'https://www.youtube.com/embed/dQw4w9WgXcQ' },
        captionTracks: [],
      };
    },
    fetchCaptions: async () => [],
  };

  const refreshOutcome = await refreshPluginCollection({
    collection: legacyCollection,
    runtime,
    fetchAsset: async () => '',
  });
  assert.equal(refreshOutcome.handled, true);
  assert.equal(refreshOutcome.pluginId, YOUTUBE_SOURCE_PLUGIN_ID);
  assert.equal(refreshOutcome.sourceUrl, 'https://www.youtube.com/channel/UChirEOpgFCupRAk5etXqPaA');

  const importOutcome = await importPluginCollectionItem({
    collection: legacyCollection,
    itemId: 'dQw4w9WgXcQ',
    runtime,
    fetchAsset: async () => '',
    labels: {
      videoSectionTitle: '视频',
      emptyTranscriptPlaceholder: '暂无字幕',
      resolvingStatus: '解析中',
      captionsStatus: '字幕中',
    },
  });
  assert.equal(importOutcome.handled, true);
  assert.equal(importOutcome.error, undefined);
  assert.equal(importOutcome.pluginId, YOUTUBE_SOURCE_PLUGIN_ID);
  assert.equal(importOutcome.parsed.meta.youtubeVideoId, 'dQw4w9WgXcQ');
  assert.equal(resolvedUrls.length, 2);
});

test('planSharedVideoCollections adopts legacy YouTube books into legacy YouTube collections', () => {
  const plan = planSharedVideoCollections(
    [
      {
        id: 'col_ytc_UCa4Q7pecRTebkB18FLT_JJA',
        title: 'X博士',
        source: 'youtube-channel',
        youtubeChannelId: 'UCa4Q7pecRTebkB18FLT_JJA',
        pendingItems: [
          { videoId: 'ohiY5Eyo--8', title: 'Test video', thumbnail: '', durationSeconds: 60 },
        ],
        addedAt: 1,
        updatedAt: 1,
      },
    ],
    [{ id: 'book_1', youtubeVideoId: 'ohiY5Eyo--8', collectionIds: [] }],
  );
  assert.deepEqual(plan.bookCollections, [
    { bookId: 'book_1', collectionIds: ['col_ytc_UCa4Q7pecRTebkB18FLT_JJA'] },
  ]);
});

test('resolveCollectionSubpageLayout hides empty-book controls and empty placeholder when 0 items are imported in a pending collection', () => {
  const pendingOnly = resolveCollectionSubpageLayout({
    collectionCount: 0,
    pendingCount: 100,
    source: 'youtube-channel',
    hasError: false,
  });
  assert.equal(pendingOnly.showShelfControls, false);
  assert.equal(pendingOnly.showBooksSection, false);
  assert.equal(pendingOnly.hasPendingSection, true);

  const importedAndPending = resolveCollectionSubpageLayout({
    collectionCount: 2,
    pendingCount: 98,
    source: 'youtube-channel',
    hasError: false,
  });
  assert.equal(importedAndPending.showShelfControls, true);
  assert.equal(importedAndPending.showBooksSection, true);
  assert.equal(importedAndPending.hasPendingSection, true);

  const emptyManual = resolveCollectionSubpageLayout({
    collectionCount: 0,
    pendingCount: 0,
    source: 'manual',
    hasError: false,
  });
  assert.equal(emptyManual.showShelfControls, false);
  assert.equal(emptyManual.showBooksSection, true);
  assert.equal(emptyManual.hasPendingSection, false);
});
