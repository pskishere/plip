import assert from 'node:assert/strict';
import test from 'node:test';
import { CollectionCreations } from '../../lib/collections/collectionSource.ts';
import {
  COLLECTION_PENDING_LIMIT,
  collectionPendingItems,
  collectionSourceUrl,
  createYoutubeMediaSourceHost,
  isYoutubeUrl,
} from './mediaSourceHost.ts';

const stubTranslate = (key, params) => {
  if (!params) return key;
  return key.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
};

function makeHarness(youtubeOverrides = {}) {
  let collections = [];
  const savedCollections = [];
  const pendingImports = [];
  const savedBooks = [];
  const transcriptCalls = [];
  const toasts = [];
  let refreshCount = 0;
  let seq = 0;

  const youtube = {
    fetchYoutubeInfo: async (url) => ({
      videoId: 'vid12345678',
      title: `Video for ${url}`,
      author: 'Channel A',
      captionTracks: [{ baseUrl: 'https://example.com/cap', languageCode: 'en', name: 'English' }],
    }),
    fetchYoutubeCues: async () => [{ start: 0, end: 2, text: 'Hello world' }],
    buildYoutubeBook: async (info, cues) => ({
      meta: {
        id: `book_${info.videoId}`,
        title: info.title,
        author: info.author,
        format: 'video',
        youtubeVideoId: info.videoId,
        collectionIds: [],
      },
      chapters: cues.length ? [{ title: 'Subtitles', blocks: [] }] : [],
    }),
    pickYoutubeCaptionTrack: (tracks) => tracks[0] ?? null,
    fetchYoutubePlaylist: async (url) => ({
      title: `Playlist ${url}`,
      author: 'Channel A',
      playlistId: 'PL123',
      thumbnail: 'https://img.example/thumb.jpg',
      itemCount: 2,
      items: [
        { videoId: 'v1', title: 'First', durationSeconds: 60, thumbnail: 't1' },
        { videoId: 'v2', title: 'Second', durationSeconds: 90, thumbnail: 't2' },
      ],
    }),
    fetchYoutubeSubscriptions: async () => [],
    ...youtubeOverrides,
  };

  const host = createYoutubeMediaSourceHost({
    getCollections: () => collections,
    updateCollections: (updater) => {
      collections = updater(collections);
    },
    saveCollection: async (col) => {
      savedCollections.push(col);
    },
    collectionCreations: new CollectionCreations(),
    createPendingImport: (name) => ({
      id: `pending_${++seq}`,
      name,
      progress: null,
      status: '',
    }),
    addPendingImport: (entry) => pendingImports.push(entry),
    updatePendingImport: (id, patch) => {
      const idx = pendingImports.findIndex((item) => item.id === id);
      if (idx >= 0) pendingImports[idx] = { ...pendingImports[idx], ...patch };
    },
    removePendingImports: (ids) => {
      const removed = new Set(ids);
      for (let i = pendingImports.length - 1; i >= 0; i--) {
        if (removed.has(pendingImports[i].id)) pendingImports.splice(i, 1);
      }
    },
    savePendingBook: async (id, parsed) => {
      savedBooks.push({ id, parsed });
    },
    prepareTranscript: async (importId, videoId, bookId, bookTitle) => {
      transcriptCalls.push({ importId, videoId, bookId, bookTitle });
    },
    refreshLibrary: async () => {
      refreshCount += 1;
    },
    showToast: (msg) => toasts.push(msg),
    translate: stubTranslate,
    yieldFrame: async () => {},
    loadYoutube: async () => youtube,
    now: () => 1_700_000_000_000,
  });

  return {
    host,
    getCollections: () => collections,
    setCollections: (next) => { collections = next; },
    savedCollections,
    pendingImports,
    savedBooks,
    transcriptCalls,
    toasts,
    getRefreshCount: () => refreshCount,
  };
}

test('collectionSourceUrl, collectionPendingItems, and isYoutubeUrl normalize inputs', () => {
  assert.equal(
    collectionSourceUrl({ source: 'youtube-channel', youtubeChannelId: 'UCabc123' }),
    'https://www.youtube.com/channel/UCabc123',
  );
  assert.equal(
    collectionSourceUrl({ source: 'youtube-channel', youtubeChannelId: 'fireship' }),
    'https://www.youtube.com/@fireship',
  );
  assert.equal(
    collectionSourceUrl({ source: 'youtube-playlist', youtubePlaylistId: 'PL999' }),
    'https://www.youtube.com/playlist?list=PL999',
  );
  assert.equal(collectionSourceUrl({ source: 'manual' }), null);

  const many = Array.from({ length: COLLECTION_PENDING_LIMIT + 15 }, (_, i) => ({
    videoId: `v${i}`,
    title: `T${i}`,
    thumbnail: `img${i}`,
    durationSeconds: i,
    extra: 'ignored',
  }));
  const trimmed = collectionPendingItems(many);
  assert.equal(trimmed.length, COLLECTION_PENDING_LIMIT);
  assert.deepEqual(trimmed[0], { videoId: 'v0', title: 'T0', thumbnail: 'img0', durationSeconds: 0 });

  assert.equal(isYoutubeUrl('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(isYoutubeUrl('https://youtu.be/abc'), true);
  assert.equal(isYoutubeUrl('https://music.youtube.com/playlist?list=PL1'), true);
  assert.equal(isYoutubeUrl('https://example.com/watch?v=abc'), false);
});

test('importVideo saves book, skips transcript when captions exist, and prepares transcript when absent', async () => {
  const h = makeHarness();
  const stages = [];
  await h.host.importVideo('https://youtu.be/vid12345678', { baseUrl: 'u', languageCode: 'en', name: 'EN' }, (s) => stages.push(s));
  assert.equal(h.savedBooks.length, 1);
  assert.equal(h.transcriptCalls.length, 0);
  assert.equal(h.pendingImports.length, 0);
  assert.deepEqual(stages, ['']);

  await h.host.importVideo('https://youtu.be/vid12345678', null, (s) => stages.push(s));
  assert.equal(h.savedBooks.length, 2);
  assert.equal(h.transcriptCalls.length, 1);
  assert.equal(h.transcriptCalls[0].videoId, 'vid12345678');
});

test('createCollection deduplicates existing source and rolls back optimistic insert on save error', async () => {
  const h = makeHarness();
  const id1 = await h.host.createCollection(
    { title: 'My Playlist', author: 'A', playlistId: 'PL_1', thumbnail: 't1', itemCount: 5, items: [] },
    'playlist',
  );
  assert.equal(h.getCollections().length, 1);
  assert.equal(id1, h.getCollections()[0].id);

  // Re-creating the same playlist refreshes it instead of duplicating.
  const id2 = await h.host.createCollection(
    { title: 'Renamed Playlist', author: 'A', playlistId: 'PL_1', thumbnail: 't2', itemCount: 8, items: [] },
    'playlist',
  );
  assert.equal(id2, id1);
  assert.equal(h.getCollections().length, 1);
  assert.equal(h.getCollections()[0].title, 'Renamed Playlist');
  assert.equal(h.getCollections()[0].itemCount, 8);

  // Save failure rolls back optimistic shelf insertion.
  let failingCollections = [];
  const failingHost = createYoutubeMediaSourceHost({
    getCollections: () => failingCollections,
    updateCollections: (updater) => { failingCollections = updater(failingCollections); },
    saveCollection: async () => { throw new Error('disk full'); },
    collectionCreations: new CollectionCreations(),
    createPendingImport: (name) => ({ id: 'p1', name, progress: null, status: '' }),
    addPendingImport: () => {},
    updatePendingImport: () => {},
    removePendingImports: () => {},
    savePendingBook: async () => {},
    prepareTranscript: async () => {},
    refreshLibrary: async () => {},
    showToast: () => {},
    translate: stubTranslate,
    yieldFrame: async () => {},
    loadYoutube: async () => ({}),
  });
  await assert.rejects(
    () => failingHost.createCollection(
      { title: 'Fail', author: 'A', playlistId: 'PL_FAIL', thumbnail: '', itemCount: 1, items: [] },
      'playlist',
    ),
    /disk full/,
  );
  assert.equal(failingCollections.length, 0);
});

test('refreshCollection repairs legacy channel collections via subscriptions and updates ref state', async () => {
  const h = makeHarness({
    fetchYoutubeSubscriptions: async () => [
      { channelId: 'UC_REPAIRED', title: 'Old Channel', handle: '@old', thumbnail: '' },
    ],
  });
  h.setCollections([
    {
      id: 'col_legacy',
      title: 'old channel',
      source: 'youtube-channel',
      itemCount: 0,
      addedAt: 1,
      updatedAt: 1,
    },
  ]);

  await h.host.refreshCollection('col_legacy');
  const updated = h.getCollections()[0];
  assert.equal(updated.youtubeChannelId, 'UC_REPAIRED');
  assert.equal(updated.itemCount, 2);
  assert.equal(updated.pendingItems.length, 2);
});

test('createChannelCollection tolerates listing failures and notifies user via toast', async () => {
  const h = makeHarness({
    fetchYoutubePlaylist: async () => { throw new Error('rate_limited'); },
  });
  await h.host.createChannelCollection({
    channelId: 'UC_NEW',
    title: 'Tech Talks',
    handle: '@techtalks',
    thumbnail: 'https://img.example/ch.jpg',
  });
  assert.equal(h.getCollections().length, 1);
  assert.equal(h.getCollections()[0].title, 'Tech Talks');
  assert.equal(h.toasts.length, 2);
  assert.match(h.toasts[0], /Tech Talks/);
  assert.match(h.toasts[1], /无法获取该频道的投稿/);
});

test('importCollectionItems attaches collectionId to imported videos and continues after per-item errors', async () => {
  let call = 0;
  const h = makeHarness({
    fetchYoutubeInfo: async (url) => {
      call += 1;
      if (call === 1) throw new Error('private video');
      return {
        videoId: 'okVideo1234',
        title: `OK ${url}`,
        author: 'Host',
        captionTracks: [],
      };
    },
  });
  await h.host.importCollectionItems(['bad1', 'okVideo1234'], 'col_42');
  assert.equal(h.savedBooks.length, 1);
  assert.deepEqual(h.savedBooks[0].parsed.meta.collectionIds, ['col_42']);
  assert.equal(h.transcriptCalls.length, 1);
  assert.ok(h.getRefreshCount() >= 2);
});
