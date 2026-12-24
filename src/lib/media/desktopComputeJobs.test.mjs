import assert from 'node:assert/strict';
import test from 'node:test';
import {
  desktopComputeJobId,
  findDesktopComputeJobForBook,
  isClaimableDesktopJob,
  mergeDesktopComputeJobStores,
  rememberRemovedDesktopJobs,
  upsertDesktopComputeJob,
} from './desktopComputeJobsCore.ts';

test('merging two device job stores keeps newer updates per job without losing concurrent requests', () => {
  const now = 1_700_000_000_000;
  const phoneStore = {
    updatedAt: now + 20,
    jobs: [
      {
        id: desktopComputeJobId('youtube_transcript', 'book-a'),
        kind: 'youtube_transcript',
        bookId: 'book-a',
        bookTitle: 'Video A',
        videoId: 'aaaaaaaaaaa',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        requestedBy: 'ios',
      },
      {
        id: desktopComputeJobId('youtube_transcript', 'book-b'),
        kind: 'youtube_transcript',
        bookId: 'book-b',
        bookTitle: 'Video B',
        videoId: 'bbbbbbbbbbb',
        status: 'pending',
        createdAt: now + 20,
        updatedAt: now + 20,
        requestedBy: 'ios',
      },
    ],
  };
  const desktopStore = {
    updatedAt: now + 10,
    jobs: [
      {
        id: desktopComputeJobId('youtube_transcript', 'book-a'),
        kind: 'youtube_transcript',
        bookId: 'book-a',
        bookTitle: 'Video A',
        videoId: 'aaaaaaaaaaa',
        status: 'done',
        createdAt: now,
        updatedAt: now + 10,
        requestedBy: 'ios',
        completedBy: 'desktop',
        cueCount: 312,
      },
    ],
  };

  const merged = mergeDesktopComputeJobStores(phoneStore, desktopStore, now + 30);
  assert.equal(merged.jobs.length, 2);
  const jobA = findDesktopComputeJobForBook(merged, 'book-a');
  const jobB = findDesktopComputeJobForBook(merged, 'book-b');
  assert.equal(jobA?.status, 'done');
  assert.equal(jobA?.cueCount, 312);
  assert.equal(jobB?.status, 'pending');
});

test('upsert replaces existing job id and stale running jobs become claimable again', () => {
  const base = 1_700_000_000_000;
  const store = upsertDesktopComputeJob(
    { updatedAt: 0, jobs: [] },
    {
      id: desktopComputeJobId('youtube_transcript', 'book-c'),
      kind: 'youtube_transcript',
      bookId: 'book-c',
      bookTitle: 'Video C',
      videoId: 'ccccccccccc',
      status: 'running',
      createdAt: base,
      updatedAt: base,
    },
    base,
  );
  const job = findDesktopComputeJobForBook(store, 'book-c');
  assert.ok(job);
  assert.equal(isClaimableDesktopJob(job, base + 60_000), false);
  assert.equal(isClaimableDesktopJob(job, base + 31 * 60_000), true);
});

test('supports book_translation and book_audiobook jobs alongside youtube_transcript', () => {
  const now = 1_700_000_000_000;
  let store = upsertDesktopComputeJob(
    { updatedAt: 0, jobs: [] },
    {
      id: desktopComputeJobId('book_translation', 'book-1', 'zh-CN'),
      kind: 'book_translation',
      bookId: 'book-1',
      bookTitle: 'Pride and Prejudice',
      targetLanguage: 'zh-CN',
      translationEngine: 'hy_mt',
      completedChapters: 3,
      totalChapters: 12,
      status: 'running',
      createdAt: now,
      updatedAt: now + 5,
    },
    now + 5,
  );
  store = upsertDesktopComputeJob(
    store,
    {
      id: desktopComputeJobId('book_audiobook', 'book-1', 'ab_1234567890abcdef'),
      kind: 'book_audiobook',
      bookId: 'book-1',
      bookTitle: 'Pride and Prejudice',
      audiobookPackId: 'ab_1234567890abcdef',
      audiobookEngine: 'local_zipvoice',
      audiobookVoice: 'british-male',
      audiobookVoiceLabel: '英伦男声',
      audiobookLanguage: null,
      totalBytes: 12_345_678,
      completedChapters: 12,
      totalChapters: 12,
      manifestAssetName: 'plip-audiobook-v1-ab_1234567890abcdef-manifest.json',
      status: 'done',
      createdAt: now,
      updatedAt: now + 10,
    },
    now + 10,
  );
  const tr = findDesktopComputeJobForBook(store, 'book-1', 'book_translation', 'zh-CN');
  const ab = findDesktopComputeJobForBook(store, 'book-1', 'book_audiobook', 'ab_1234567890abcdef');
  assert.equal(tr?.targetLanguage, 'zh-CN');
  assert.equal(tr?.completedChapters, 3);
  assert.equal(ab?.totalBytes, 12_345_678);
  assert.equal(ab?.audiobookVoice, 'british-male');
});

test('running job claimed by the same desktop resumes immediately while cancelled jobs are never claimed', () => {
  const base = 1_700_000_000_000;
  const runningJob = {
    id: desktopComputeJobId('book_audiobook', 'book-2', 'ab_aaaaaaaaaaaaaaaa'),
    kind: 'book_audiobook',
    bookId: 'book-2',
    bookTitle: 'Book 2',
    audiobookPackId: 'ab_aaaaaaaaaaaaaaaa',
    status: 'running',
    claimedBy: 'dev_mac_1',
    createdAt: base,
    updatedAt: base,
  };
  assert.equal(isClaimableDesktopJob(runningJob, base + 5_000, 'dev_mac_1'), true);
  assert.equal(isClaimableDesktopJob(runningJob, base + 5_000, 'dev_mac_2'), false);
  assert.equal(isClaimableDesktopJob({ ...runningJob, status: 'cancelled' }, base + 5_000, 'dev_mac_1'), false);
  assert.equal(isClaimableDesktopJob({ ...runningJob, status: 'paused' }, base + 5_000, 'dev_mac_1'), false);
});

test('a cancel from one device is sticky against a newer running write from another', () => {
  const base = 1_700_000_000_000;
  const job = (status, updatedAt, claimedBy) => ({
    id: desktopComputeJobId('book_translation', 'book-3', 'zh-CN'),
    kind: 'book_translation',
    bookId: 'book-3',
    bookTitle: 'Book 3',
    targetLanguage: 'zh-CN',
    status,
    ...(claimedBy ? { claimedBy } : {}),
    createdAt: base,
    updatedAt,
  });
  // Phone cancels; the desktop's in-flight progress write carries a newer
  // updatedAt but must not resurrect the job as running.
  const phone = { updatedAt: base + 20, jobs: [job('cancelled', base + 20)] };
  const desktop = { updatedAt: base + 30, jobs: [job('running', base + 30, 'dev_mac_1')] };
  const merged = mergeDesktopComputeJobStores(phone, desktop, base + 40);
  assert.equal(merged.jobs.length, 1);
  assert.equal(merged.jobs[0].status, 'cancelled');
  // A cancel that is genuinely newer than everything still wins on its own.
  const late = mergeDesktopComputeJobStores(
    { updatedAt: base, jobs: [job('running', base, 'dev_mac_1')] },
    { updatedAt: base + 50, jobs: [job('cancelled', base + 50)] },
    base + 60,
  );
  assert.equal(late.jobs[0].status, 'cancelled');
  // done + cancelled are both terminal; the newer write decides.
  const both = mergeDesktopComputeJobStores(
    { updatedAt: base, jobs: [job('done', base)] },
    { updatedAt: base + 10, jobs: [job('cancelled', base + 10)] },
    base + 20,
  );
  assert.equal(both.jobs[0].status, 'cancelled');
});

test('a pause survives a newer running write and a resume starts it again', () => {
  const base = 1_700_000_000_000;
  const job = (status, updatedAt, completedChapters) => ({
    id: desktopComputeJobId('book_translation', 'book-3', 'zh-CN'),
    kind: 'book_translation',
    bookId: 'book-3',
    bookTitle: 'Book 3',
    targetLanguage: 'zh-CN',
    status,
    createdAt: base,
    updatedAt,
    ...(completedChapters === undefined ? {} : { completedChapters, totalChapters: 10 }),
  });
  const paused = mergeDesktopComputeJobStores(
    { updatedAt: base + 20, jobs: [job('paused', base + 20, 4)] },
    { updatedAt: base + 30, jobs: [job('running', base + 30, 5)] },
    base + 40,
  );
  assert.equal(paused.jobs[0].status, 'paused');
  assert.equal(paused.jobs[0].completedChapters, 5);
  const resumed = mergeDesktopComputeJobStores(
    paused,
    { updatedAt: base + 50, jobs: [job('pending', base + 50, 5)] },
    base + 60,
  );
  assert.equal(resumed.jobs[0].status, 'pending');
});

test('a removal from another device hides the row the phone still has', () => {
  const base = 1_700_000_000_000;
  const id = desktopComputeJobId('book_translation', 'book-9', 'zh-CN');
  const kept = desktopComputeJobId('book_translation', 'book-8', 'zh-CN');
  const store = {
    updatedAt: base,
    jobs: [
      {
        id,
        kind: 'book_translation',
        bookId: 'book-9',
        bookTitle: 'Book 9',
        targetLanguage: 'zh-CN',
        status: 'pending',
        createdAt: base,
        updatedAt: base,
      },
      {
        id: kept,
        kind: 'book_translation',
        bookId: 'book-8',
        bookTitle: 'Book 8',
        targetLanguage: 'zh-CN',
        status: 'pending',
        createdAt: base,
        updatedAt: base,
      },
    ],
  };
  const next = rememberRemovedDesktopJobs(store, [id], base + 50);
  assert.equal(next.jobs.some((job) => job.id === id), false);
  assert.equal(next.jobs.some((job) => job.id === kept), true);
  assert.equal(next.removedJobs?.[id], base + 50);
});

test('removed finished jobs stay hidden when the other device still has them', () => {
  const base = 1_700_000_000_000;
  const job = {
    id: desktopComputeJobId('book_translation', 'book-9', 'zh-CN'),
    kind: 'book_translation',
    bookId: 'book-9',
    bookTitle: 'Book 9',
    targetLanguage: 'zh-CN',
    status: 'done',
    createdAt: base,
    updatedAt: base + 10,
  };
  const phoneAfterRemove = {
    updatedAt: base + 50,
    jobs: [],
    removedJobs: { [job.id]: base + 50 },
  };
  const desktopStillHasIt = { updatedAt: base + 20, jobs: [job] };
  const merged = mergeDesktopComputeJobStores(phoneAfterRemove, desktopStillHasIt, base + 60);
  assert.equal(merged.jobs.length, 0);
  assert.equal(merged.removedJobs?.[job.id], base + 50);
});

test('a fresh request for a removed job brings it back as pending', () => {
  const base = 1_700_000_000_000;
  const job = {
    id: desktopComputeJobId('book_translation', 'book-10', 'zh-CN'),
    kind: 'book_translation',
    bookId: 'book-10',
    bookTitle: 'Book 10',
    targetLanguage: 'zh-CN',
    status: 'done',
    createdAt: base,
    updatedAt: base + 10,
  };
  const removed = {
    updatedAt: base + 50,
    jobs: [],
    removedJobs: { [job.id]: base + 50 },
  };
  const again = upsertDesktopComputeJob(
    removed,
    { ...job, status: 'pending', createdAt: base + 70, updatedAt: base + 70 },
    base + 70,
  );
  assert.equal(again.jobs.length, 1);
  assert.equal(again.jobs[0].status, 'pending');
  assert.equal(again.removedJobs?.[job.id], undefined);
});
