import test from 'node:test';
import assert from 'node:assert/strict';
import { runVideoPreOpenCheck } from './videoPreOpen.ts';

function makeVideoBook(overrides = {}) {
  return {
    id: 'book_video_1',
    title: 'Sample Video',
    author: 'Channel',
    format: 'video',
    fileName: 'Sample Video.yt',
    fileSize: 1000,
    coverTheme: 'cinnabar-red',
    totalChapters: 1,
    totalChars: 100,
    toc: [],
    group: '默认书架',
    addedAt: 1,
    lastReadAt: 1,
    readingSeconds: 0,
    finished: false,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 0 },
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const calls = {
    updated: [],
    replaced: [],
    downloadedCloud: [],
    toasts: [],
  };
  const deps = {
    isTauri: true,
    isMobile: false,
    isStale: () => false,
    hasLocalMediaCopy: async () => false,
    updateBookMeta: async (bookId, patch) => {
      calls.updated.push({ bookId, patch });
      return makeVideoBook({ id: bookId, ...patch });
    },
    replaceBookInState: (book) => {
      calls.replaced.push(book);
    },
    isMediaPlaybackRestricted: async () => false,
    downloadBookMedia: (book) => {
      calls.downloadedCloud.push(book);
    },
    hasMissingVideoSubtitles: async () => false,
    prepareSubtitles: async () => false,
    getAllBooks: async () => [],
    onShowOpening: () => {},
    onOpeningStatus: () => {},
    showToast: (msg) => {
      calls.toasts.push(msg);
    },
    translate: (msg) => msg,
    ...overrides,
  };
  return { deps, calls };
}

test('desktop restricted YouTube video with stale downloadedVideo and no mediaAsset opens download modal instead of cloud sync', async () => {
  const book = makeVideoBook({
    youtubeVideoId: '17Hk0IKyrXw',
    youtubeRestricted: true,
    downloadedVideo: true,
  });
  const { deps, calls } = makeDeps({ isMobile: false, hasLocalMediaCopy: async () => false });

  const outcome = await runVideoPreOpenCheck(book, deps);

  assert.equal(outcome.action, 'modal');
  assert.equal(outcome.needsDownload, true);
  assert.equal(outcome.book.downloadedVideo, false);
  assert.equal(calls.downloadedCloud.length, 0);
  assert.deepEqual(calls.updated, [{ bookId: book.id, patch: { downloadedVideo: false } }]);
});

test('desktop non-restricted YouTube video with stale downloadedVideo and no mediaAsset clears flag and proceeds', async () => {
  const book = makeVideoBook({
    youtubeVideoId: 'YacP2xlzrlY',
    youtubeRestricted: false,
    downloadedVideo: true,
  });
  const { deps, calls } = makeDeps({ isMobile: false, hasLocalMediaCopy: async () => false });

  const outcome = await runVideoPreOpenCheck(book, deps);

  assert.equal(outcome.action, 'proceed');
  assert.equal(outcome.book.downloadedVideo, false);
  assert.equal(calls.downloadedCloud.length, 0);
  assert.deepEqual(calls.updated, [{ bookId: book.id, patch: { downloadedVideo: false } }]);
});

test('desktop YouTube video with mediaAsset still tries cloud download first', async () => {
  const book = makeVideoBook({
    youtubeVideoId: '17Hk0IKyrXw',
    youtubeRestricted: true,
    downloadedVideo: true,
    mediaAsset: 'media/book_video_1.bin',
  });
  const { deps, calls } = makeDeps({ isMobile: false, hasLocalMediaCopy: async () => false });

  const outcome = await runVideoPreOpenCheck(book, deps);

  assert.equal(outcome.action, 'abort');
  assert.equal(calls.downloadedCloud.length, 1);
  assert.equal(calls.downloadedCloud[0].id, book.id);
});

test('mobile restricted YouTube video with missing local copy still delegates to cloud download', async () => {
  const book = makeVideoBook({
    youtubeVideoId: '17Hk0IKyrXw',
    youtubeRestricted: true,
    downloadedVideo: true,
  });
  const { deps, calls } = makeDeps({ isMobile: true, hasLocalMediaCopy: async () => false });

  const outcome = await runVideoPreOpenCheck(book, deps);

  assert.equal(outcome.action, 'abort');
  assert.equal(calls.downloadedCloud.length, 1);
});

test('desktop non-YouTube local video with missing copy still attempts cloud media download', async () => {
  const book = makeVideoBook({
    downloadedVideo: true,
  });
  const { deps, calls } = makeDeps({ isMobile: false, hasLocalMediaCopy: async () => false });

  const outcome = await runVideoPreOpenCheck(book, deps);

  assert.equal(outcome.action, 'abort');
  assert.equal(calls.downloadedCloud.length, 1);
});
