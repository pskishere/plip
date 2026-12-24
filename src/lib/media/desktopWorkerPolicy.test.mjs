import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyJobOutcome,
  compareDesktopTaskOrder,
  desktopJobLane,
  isListedDesktopTask,
  isImageBookTranslation,
  jobBlockReason,
  jobCountsAsInProgress,
  jobsWaitingForShelf,
  selectNextJob,
  selectNextJobForLane,
  finishedJobReadyToAnnounce,
  shouldAnnounceIncomingDesktopJob,
} from './desktopWorkerPolicy.ts';
import { setKvBackendOverride } from '../storage/db.ts';
import { enqueueDesktopBookTranslationJob } from './desktopComputeJobs.ts';
import {
  DESKTOP_COMPUTE_JOBS_KEY,
  findDesktopComputeJobForBook,
  normalizeDesktopComputeJobStore,
  rememberRemovedDesktopJobs,
  upsertDesktopComputeJob,
} from './desktopComputeJobsCore.ts';

function job(overrides = {}) {
  const now = 1_700_000_000_000;
  return {
    id: 'book_translation:book-1',
    kind: 'book_translation',
    bookId: 'book-1',
    bookTitle: 'Novel',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('the oldest job that belongs to a book on this machine is taken first', () => {
  const books = [{ id: 'book-1', title: 'Novel' }, { id: 'book-2', title: 'Other' }];
  const claimable = [
    job({ id: 'a', bookId: 'book-missing', createdAt: 100 }),
    job({ id: 'b', bookId: 'book-1', createdAt: 300 }),
    job({ id: 'c', bookId: 'book-1', createdAt: 200 }),
  ];
  assert.equal(selectNextJob(claimable, books)?.id, 'c');
  assert.equal(selectNextJob([job({ id: 'a', bookId: 'book-missing', createdAt: 1 })], books), null);
});

test('a missing book is worth one shelf sync, news and comics are not', () => {
  const books = [
    { id: 'book-1', title: 'Novel' },
    { id: 'comic', title: '龙珠', format: 'cbz' },
  ];
  const missing = job({ id: 'missing', bookId: 'book-missing', status: 'pending' });
  const present = job({ id: 'here', bookId: 'book-1', status: 'pending' });
  const news = job({ id: 'news', bookId: 'news:web-1', status: 'pending' });
  const comic = job({ id: 'comic-job', bookId: 'comic', status: 'pending' });
  const running = job({ id: 'run', bookId: 'book-missing', status: 'running' });
  const waiting = jobsWaitingForShelf([missing, present, news, comic, running], books);
  assert.deepEqual(waiting.map((item) => item.id), ['missing']);
  assert.deepEqual(jobsWaitingForShelf([missing], null), []);
});

test('subtitles and video downloads are taken, news is not', () => {
  const books = [
    { id: 'book-1', title: 'Novel' },
    { id: 'vid', title: 'Talk' },
  ];
  const news = job({ id: 'news', bookId: 'news:web-1', createdAt: 1 });
  const video = job({ id: 'dl', kind: 'youtube_download', bookId: 'vid', createdAt: 2, videoId: 'v' });
  const captions = job({ id: 'cap', kind: 'youtube_transcript', bookId: 'vid', createdAt: 3, videoId: 'v' });
  assert.equal(isListedDesktopTask(news), true);
  assert.equal(isListedDesktopTask(video), true);
  assert.equal(isListedDesktopTask(captions), true);
  assert.equal(selectNextJob([news, video, captions], books)?.id, 'dl');
});

test('the list puts running first, waiting next, and finished last', () => {
  const running = job({ id: 'run', status: 'running', createdAt: 50, updatedAt: 50 });
  const waitingNew = job({ id: 'wait-new', status: 'pending', createdAt: 40, updatedAt: 40 });
  const waitingOld = job({ id: 'wait-old', status: 'pending', createdAt: 10, updatedAt: 10 });
  const finishedNew = job({ id: 'done-new', status: 'done', createdAt: 1, updatedAt: 80 });
  const finishedOld = job({ id: 'done-old', status: 'done', createdAt: 1, updatedAt: 20 });
  const ordered = [finishedNew, waitingNew, running, finishedOld, waitingOld].sort(compareDesktopTaskOrder);
  assert.deepEqual(ordered.map((item) => item.id), ['run', 'wait-old', 'wait-new', 'done-new', 'done-old']);
});

test('a comic is not translated, even when it is on the shelf', () => {
  const books = [
    { id: 'comic', title: '龙珠', format: 'cbz' },
    { id: 'book-1', title: 'Novel', format: 'epub' },
  ];
  const comic = job({ id: 'comic-job', bookId: 'comic', createdAt: 1 });
  const novel = job({ id: 'novel-job', bookId: 'book-1', createdAt: 2 });
  assert.equal(isImageBookTranslation(comic, books), true);
  assert.equal(isImageBookTranslation(novel, books), false);
  assert.equal(selectNextJob([comic, novel], books)?.id, 'novel-job');
  assert.equal(selectNextJob([comic], books), null);
});

test('a pending job counts as in progress only when the desktop can claim it', () => {
  const books = [{ id: 'book-1', title: 'Novel' }];
  const waiting = job({ status: 'pending' });
  const missing = job({ id: 'missing', bookId: 'book-missing', status: 'pending' });
  const news = job({ id: 'news', bookId: 'news:web-1', status: 'pending' });
  const running = job({ status: 'running' });
  assert.equal(jobCountsAsInProgress(waiting, books), true);
  assert.equal(jobCountsAsInProgress(missing, books), false);
  assert.equal(jobBlockReason(missing, books), 'missing-book');
  assert.equal(jobBlockReason(news, null), 'news');
  assert.equal(jobCountsAsInProgress(news, books), false);
  assert.equal(jobCountsAsInProgress(news, null), false);
  assert.equal(jobCountsAsInProgress(missing, null), true);
  assert.equal(jobCountsAsInProgress(running, books), true);
  assert.equal(jobCountsAsInProgress(job({ status: 'done' }), books), false);
});

test('plugin-sourced media jobs pause as plugin-missing when their plugin is uninstalled and resume upon reinstall', () => {
  const books = [
    { id: 'vid-plugin', title: 'Plugin Video', format: 'video', mediaPluginId: 'thirdparty.vimeo' },
    { id: 'vid-builtin', title: 'Builtin Video', format: 'video' },
  ];
  const mediaDownload = job({ id: 'dl-1', kind: 'youtube_download', bookId: 'vid-plugin', createdAt: 1 });
  const mediaTranscript = job({ id: 'tr-1', kind: 'youtube_transcript', bookId: 'vid-plugin', createdAt: 2 });
  const localTranslation = job({ id: 'tl-1', kind: 'book_translation', bookId: 'vid-plugin', createdAt: 3 });
  const builtinDownload = job({ id: 'dl-2', kind: 'youtube_download', bookId: 'vid-builtin', createdAt: 4 });

  const withoutPlugin = new Set(['plip.zlib']);
  assert.equal(jobBlockReason(mediaDownload, books, withoutPlugin), 'plugin-missing');
  assert.equal(jobBlockReason(mediaTranscript, books, withoutPlugin), 'plugin-missing');
  // Already-imported chapters can still be translated locally even if the source plugin was uninstalled.
  assert.equal(jobBlockReason(localTranslation, books, withoutPlugin), null);
  assert.equal(jobBlockReason(builtinDownload, books, withoutPlugin), null);
  assert.equal(jobCountsAsInProgress(mediaDownload, books, withoutPlugin), false);
  assert.deepEqual(jobsWaitingForShelf([mediaDownload], books, withoutPlugin), []);
  assert.equal(selectNextJob([mediaDownload, mediaTranscript, localTranslation], books, withoutPlugin)?.id, 'tl-1');

  // Reinstalling the plugin makes the pending media jobs runnable immediately.
  const reinstalled = new Set(['plip.zlib', 'thirdparty.vimeo']);
  assert.equal(jobBlockReason(mediaDownload, books, reinstalled), null);
  assert.equal(jobCountsAsInProgress(mediaDownload, books, reinstalled), true);
  assert.equal(selectNextJob([mediaDownload, localTranslation], books, reinstalled)?.id, 'dl-1');
});

test('a finished translation is announced only once its text is here', () => {
  const translation = job({ status: 'done', kind: 'book_translation' });
  const transcript = job({ status: 'done', kind: 'youtube_transcript' });
  const video = job({ status: 'done', kind: 'youtube_download' });
  const audio = job({ status: 'done', kind: 'book_audiobook' });
  const failed = job({ status: 'failed', kind: 'book_translation' });
  assert.equal(finishedJobReadyToAnnounce(translation, false), false);
  assert.equal(finishedJobReadyToAnnounce(translation, true), true);
  assert.equal(finishedJobReadyToAnnounce(transcript, false), false);
  assert.equal(finishedJobReadyToAnnounce(transcript, true), true);
  assert.equal(finishedJobReadyToAnnounce(video, false), true);
  assert.equal(finishedJobReadyToAnnounce(audio, false), true);
  assert.equal(finishedJobReadyToAnnounce(failed, false), true);
  assert.equal(finishedJobReadyToAnnounce(job({ status: 'pending' }), true), false);
});

test('a phone task is announced once, not again when the app opens', () => {
  const pending = job();
  assert.equal(shouldAnnounceIncomingDesktopJob(pending, 'dev_desktop', false), true);
  assert.equal(shouldAnnounceIncomingDesktopJob(pending, 'dev_desktop', true), false);
  const resumed = job({ status: 'running', claimedBy: 'dev_desktop' });
  assert.equal(shouldAnnounceIncomingDesktopJob(resumed, 'dev_desktop', false), false);
  const takenOver = job({ status: 'running', claimedBy: 'dev_other' });
  assert.equal(shouldAnnounceIncomingDesktopJob(takenOver, 'dev_desktop', false), true);
});

test('applyJobOutcome orders side effects for completed, cancelled, offline, and failed jobs', async () => {
  const runOutcome = async (outcome, cloudConnected = true, targetJob = job()) => {
    const calls = [];
    await applyJobOutcome({
      job: targetJob,
      outcome,
      cloudConnected,
      onRefreshLibrary: async () => calls.push('refresh'),
      onSyncNow: async () => calls.push('sync'),
      onEvent: (type, payload) => calls.push(payload?.error ? `event:${type}:${payload.error}` : `event:${type}`),
      onToast: (message) => calls.push(`toast:${message}`),
    });
    return calls;
  };

  assert.deepEqual(await runOutcome({ ok: true, toast: 'done' }, true), ['refresh', 'sync', 'event:job.completed', 'toast:done']);
  assert.deepEqual(await runOutcome({ ok: true, toast: 'done' }, false), ['refresh', 'event:job.completed', 'toast:done']);
  assert.deepEqual(await runOutcome({ cancelled: true }, true), ['sync', 'event:job.cancelled']);

  // A failed job persists its failure reason to the queue and skips library refresh.
  const kv = new Map();
  setKvBackendOverride({
    get: async (key) => kv.get(key),
    set: async (key, value) => { kv.set(key, value); },
  });
  try {
    await enqueueDesktopBookTranslationJob({
      bookId: 'book-1',
      bookTitle: 'Novel',
      targetLanguage: 'zh-CN',
    });
    const queued = findDesktopComputeJobForBook(
      normalizeDesktopComputeJobStore(kv.get(DESKTOP_COMPUTE_JOBS_KEY)),
      'book-1',
      'book_translation',
    );
    assert.ok(queued);

    const failCalls = await runOutcome({ ok: false, error: 'no speech found' }, true, queued);
    assert.deepEqual(failCalls, ['sync', 'event:job.failed:no speech found']);

    const failed = findDesktopComputeJobForBook(
      normalizeDesktopComputeJobStore(kv.get(DESKTOP_COMPUTE_JOBS_KEY)),
      'book-1',
      'book_translation',
    );
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.error, 'no speech found');
  } finally {
    setKvBackendOverride(null);
  }
});

test('upsertDesktopComputeJob preserves removedJobs tombstones across progress updates', () => {
  const now = 1_700_000_000_000;
  const doneJob = job({
    id: 'book_translation:old-book:en',
    bookId: 'old-book',
    targetLanguage: 'en',
    status: 'done',
    updatedAt: now - 5_000,
  });
  const activeJob = job({
    id: 'book_translation:book-1:zh-CN',
    bookId: 'book-1',
    targetLanguage: 'zh-CN',
    status: 'running',
    updatedAt: now - 1_000,
  });
  const initial = normalizeDesktopComputeJobStore({ updatedAt: now, jobs: [doneJob, activeJob] }, now);
  const afterRemove = rememberRemovedDesktopJobs(initial, [doneJob.id], now);
  assert.equal(afterRemove.removedJobs?.[doneJob.id], now);

  const afterProgress = upsertDesktopComputeJob(
    afterRemove,
    { ...activeJob, completedChapters: 3, updatedAt: now + 1_000 },
    now + 1_000,
  );
  assert.equal(afterProgress.removedJobs?.[doneJob.id], now);
  assert.equal(afterProgress.jobs.length, 1);
  assert.equal(afterProgress.jobs[0].completedChapters, 3);
});

test('desktopJobLane and selectNextJobForLane separate CPU and IO lanes without double-booking a book', () => {
  const books = [
    { id: 'book-1', title: 'Novel', format: 'epub' },
    { id: 'book-2', title: 'Video', format: 'txt' },
  ];
  const audio = job({ id: 'ab-1', kind: 'book_audiobook', bookId: 'book-1', audiobookPackId: 'pack1', createdAt: 10 });
  const llm = job({ id: 'tr-llm', kind: 'book_translation', bookId: 'book-1', translationEngine: 'llm', createdAt: 20 });
  const dl = job({ id: 'dl-2', kind: 'youtube_download', bookId: 'book-2', videoId: 'vid12345678', createdAt: 30 });
  const localMt = job({ id: 'tr-mt', kind: 'book_translation', bookId: 'book-2', translationEngine: 'hy_mt', createdAt: 40 });

  assert.equal(desktopJobLane(audio), 'cpu');
  assert.equal(desktopJobLane(localMt), 'cpu');
  assert.equal(desktopJobLane(llm), 'io');
  assert.equal(desktopJobLane(dl), 'io');

  assert.equal(selectNextJobForLane([audio, llm, dl], books, 'cpu')?.id, 'ab-1');
  // book-1 is already active on CPU lane, so IO lane skips book-1's LLM job and picks book-2's download.
  assert.equal(
    selectNextJobForLane([audio, llm, dl], books, 'io', new Set(['ab-1']), new Set(['book-1']))?.id,
    'dl-2',
  );
});
