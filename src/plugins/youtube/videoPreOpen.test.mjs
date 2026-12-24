import assert from 'node:assert/strict';
import test from 'node:test';
import {
  prepareVideoSubtitlesBeforeReading,
  runVideoPreOpenCheck,
} from './videoPreOpen.ts';

const stubTranslate = (key) => key;

function makeBook(overrides = {}) {
  return {
    id: 'book_vid_1',
    title: 'Sample Video',
    format: 'video',
    youtubeVideoId: 'dQw4w9WgXcQ',
    downloadedVideo: false,
    youtubeRestricted: false,
    ...overrides,
  };
}

test('runVideoPreOpenCheck prompts modal for restricted YouTube video without local copy', async () => {
  const patches = [];
  const outcome = await runVideoPreOpenCheck(makeBook(), {
    isTauri: true,
    isMobile: false,
    isStale: () => false,
    hasLocalMediaCopy: async () => false,
    updateBookMeta: async (id, patch) => {
      patches.push({ id, patch });
      return makeBook(patch);
    },
    replaceBookInState: () => {},
    isYoutubePlaybackRestricted: async () => true,
    downloadBookMedia: () => {},
    hasMissingVideoSubtitles: async () => false,
    prepareSubtitles: async () => true,
    getAllBooks: async () => [],
    onShowOpening: () => {},
    onOpeningStatus: () => {},
    showToast: () => {},
    translate: stubTranslate,
  });

  assert.equal(outcome.action, 'modal');
  assert.equal(outcome.needsDownload, true);
  assert.equal(outcome.book.youtubeRestricted, true);
  assert.deepEqual(patches, [{ id: 'book_vid_1', patch: { youtubeRestricted: true } }]);
});

test('runVideoPreOpenCheck reconciles existing local copy without redundant check', async () => {
  let copyChecks = 0;
  const outcome = await runVideoPreOpenCheck(makeBook(), {
    isTauri: true,
    isMobile: false,
    isStale: () => false,
    hasLocalMediaCopy: async () => {
      copyChecks += 1;
      return true;
    },
    updateBookMeta: async () => makeBook({ downloadedVideo: true }),
    replaceBookInState: () => {},
    isYoutubePlaybackRestricted: async () => {
      throw new Error('should not check restriction when local copy exists');
    },
    downloadBookMedia: () => {},
    hasMissingVideoSubtitles: async () => false,
    prepareSubtitles: async () => true,
    getAllBooks: async () => [],
    onShowOpening: () => {},
    onOpeningStatus: () => {},
    showToast: () => {},
    translate: stubTranslate,
  });

  assert.equal(outcome.action, 'proceed');
  assert.equal(outcome.book.downloadedVideo, true);
  assert.equal(copyChecks, 1);
});

test('runVideoPreOpenCheck downloads missing cloud media asset and aborts immediate open', async () => {
  const downloads = [];
  const outcome = await runVideoPreOpenCheck(
    makeBook({ downloadedVideo: true, mediaAsset: 'asset_123' }),
    {
      isTauri: true,
      isMobile: true,
      isStale: () => false,
      hasLocalMediaCopy: async () => false,
      updateBookMeta: async () => null,
      replaceBookInState: () => {},
      isYoutubePlaybackRestricted: async () => false,
      downloadBookMedia: (b) => downloads.push(b.id),
      hasMissingVideoSubtitles: async () => false,
      prepareSubtitles: async () => true,
      getAllBooks: async () => [],
      onShowOpening: () => {},
      onOpeningStatus: () => {},
      showToast: () => {},
      translate: stubTranslate,
    },
  );

  assert.equal(outcome.action, 'abort');
  assert.deepEqual(downloads, ['book_vid_1']);
});

test('runVideoPreOpenCheck opens desktop modal or prepares mobile subtitles when subtitles are missing', async () => {
  const desktopOutcome = await runVideoPreOpenCheck(makeBook(), {
    isTauri: true,
    isMobile: false,
    isStale: () => false,
    hasLocalMediaCopy: async () => false,
    updateBookMeta: async () => null,
    replaceBookInState: () => {},
    isYoutubePlaybackRestricted: async () => false,
    downloadBookMedia: () => {},
    hasMissingVideoSubtitles: async () => true,
    prepareSubtitles: async () => true,
    getAllBooks: async () => [],
    onShowOpening: () => {},
    onOpeningStatus: () => {},
    showToast: () => {},
    translate: stubTranslate,
  });
  assert.equal(desktopOutcome.action, 'modal');
  assert.equal(desktopOutcome.needsDownload, false);

  const statuses = [];
  let showedOpening = false;
  const refreshedBook = makeBook({ totalChapters: 3 });
  const mobileOutcome = await runVideoPreOpenCheck(makeBook(), {
    isTauri: true,
    isMobile: true,
    isStale: () => false,
    hasLocalMediaCopy: async () => false,
    updateBookMeta: async () => null,
    replaceBookInState: () => {},
    isYoutubePlaybackRestricted: async () => false,
    downloadBookMedia: () => {},
    hasMissingVideoSubtitles: async () => true,
    prepareSubtitles: async (_b, onProgress) => {
      onProgress('Fetching captions…', 50);
      return true;
    },
    getAllBooks: async () => [refreshedBook],
    onShowOpening: () => { showedOpening = true; },
    onOpeningStatus: (s) => statuses.push(s),
    showToast: () => {},
    translate: stubTranslate,
  });
  assert.equal(mobileOutcome.action, 'proceed');
  assert.equal(mobileOutcome.book.totalChapters, 3);
  assert.equal(showedOpening, true);
  assert.deepEqual(statuses, ['Fetching captions…', null]);
});

test('prepareVideoSubtitlesBeforeReading delegates to desktop when online captions are absent on mobile', async () => {
  const jobs = [];
  const toasts = [];
  const ok = await prepareVideoSubtitlesBeforeReading(
    makeBook(),
    () => {},
    {
      shouldDelegateTranscript: () => true,
      enqueueDesktopTranscriptJob: async (payload) => { jobs.push(payload); },
      isMobile: true,
      tryFetchYoutubeCaptionsAndSave: async () => 0,
      prepareVideoTranscript: async () => { throw new Error('should not run local ASR on mobile'); },
      getAllBooks: async () => [],
      updateBookMeta: async () => null,
      replaceBookInState: () => {},
      showToast: (m) => toasts.push(m),
      translate: stubTranslate,
    },
  );
  assert.equal(ok, false);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].videoId, 'dQw4w9WgXcQ');
  assert.match(toasts[0], /已交给桌面端/);
});

test('prepareVideoSubtitlesBeforeReading prefers cheap captions and falls back to desktop ASR', async () => {
  const replaced = [];
  const cheapOk = await prepareVideoSubtitlesBeforeReading(
    makeBook(),
    () => {},
    {
      shouldDelegateTranscript: () => false,
      enqueueDesktopTranscriptJob: async () => {},
      isMobile: false,
      tryFetchYoutubeCaptionsAndSave: async () => 42,
      prepareVideoTranscript: async () => { throw new Error('should not run ASR when captions succeed'); },
      getAllBooks: async () => [makeBook({ totalChapters: 2 })],
      updateBookMeta: async () => null,
      replaceBookInState: (b) => replaced.push(b),
      showToast: () => {},
      translate: stubTranslate,
    },
  );
  assert.equal(cheapOk, true);
  assert.equal(replaced.length, 1);

  const asrReplaced = [];
  const asrOk = await prepareVideoSubtitlesBeforeReading(
    makeBook(),
    () => {},
    {
      shouldDelegateTranscript: () => false,
      enqueueDesktopTranscriptJob: async () => {},
      isMobile: false,
      tryFetchYoutubeCaptionsAndSave: async () => 0,
      prepareVideoTranscript: async () => ({ cueCount: 15 }),
      getAllBooks: async () => [],
      updateBookMeta: async (_id, patch) => makeBook(patch),
      replaceBookInState: (b) => asrReplaced.push(b),
      showToast: () => {},
      translate: stubTranslate,
    },
  );
  assert.equal(asrOk, true);
  assert.equal(asrReplaced[0].downloadedVideo, true);
});
