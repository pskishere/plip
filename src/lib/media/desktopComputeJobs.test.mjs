import assert from 'node:assert/strict';
import test from 'node:test';
import {
  desktopComputeJobId,
  findDesktopComputeJobForBook,
  isClaimableDesktopJob,
  mergeDesktopComputeJobStores,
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
});
