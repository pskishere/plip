import assert from 'node:assert/strict';
import test from 'node:test';
import {
  announcedDesktopJobToken,
  formatDesktopTaskTitle,
  MAX_ANNOUNCED_JOB_AGE_MS,
  shouldAnnounceFinishedDesktopJob,
  shouldAnnounceIncomingDesktopJob,
} from './desktopWorkerPolicy.ts';

test('formatDesktopTaskTitle cleans long YouTube titles and avoids redundant outer brackets', () => {
  assert.equal(
    formatDesktopTaskTitle('「古典學」斯瓦里爆料：光明會成員編程手冊｜X博士'),
    '「古典學」斯瓦里爆料',
  );
  assert.equal(formatDesktopTaskTitle('《三体》'), '三体');
  assert.equal(formatDesktopTaskTitle('「古典學」'), '古典學');
  assert.equal(formatDesktopTaskTitle('导读《三体》第一部'), '导读〈三体〉第一部');
  assert.equal(
    formatDesktopTaskTitle('EP01：这是一段非常非常长而且没有其他分隔符的视频标题内容'),
    'EP01：这是一段非常非常长而且没有…',
  );
  assert.equal(formatDesktopTaskTitle('   '), '');
});

test('announcedDesktopJobToken distinguishes retries and status changes for the same job id', () => {
  const first = announcedDesktopJobToken({ id: 'youtube_transcript:b1', updatedAt: 1000, status: 'done' });
  const same = announcedDesktopJobToken({ id: 'youtube_transcript:b1', updatedAt: 1000, status: 'done' });
  const retried = announcedDesktopJobToken({ id: 'youtube_transcript:b1', updatedAt: 2000, status: 'done' });
  const failed = announcedDesktopJobToken({ id: 'youtube_transcript:b1', updatedAt: 1000, status: 'failed' });
  assert.equal(first, same);
  assert.notEqual(first, retried);
  assert.notEqual(first, failed);
});

test('shouldAnnounceIncomingDesktopJob skips desktop-originated and already-announced jobs', () => {
  assert.equal(
    shouldAnnounceIncomingDesktopJob({ status: 'pending', requestedBy: 'desktop' }, 'dev-1', false),
    false,
  );
  assert.equal(
    shouldAnnounceIncomingDesktopJob({ status: 'pending', requestedBy: 'ios' }, 'dev-1', false),
    true,
  );
  assert.equal(
    shouldAnnounceIncomingDesktopJob({ status: 'pending', requestedBy: 'ios' }, 'dev-1', true),
    false,
  );
  assert.equal(
    shouldAnnounceIncomingDesktopJob({ status: 'running', requestedBy: 'ios', claimedBy: 'dev-1' }, 'dev-1', false),
    false,
  );
});

test('shouldAnnounceFinishedDesktopJob prevents repeats across reloads, seen tray items, stale jobs, and desktop self-runs', () => {
  const now = 1_700_000_000_000;
  const baseJob = {
    id: 'youtube_transcript:book-1',
    kind: 'youtube_transcript',
    status: 'done',
    requestedBy: 'ios',
    claimedBy: 'mac-1',
    updatedAt: now - 5_000,
  };

  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: baseJob,
      origin: 'ios',
      onDesktop: false,
      textIsLocal: true,
      alreadyAnnounced: false,
      now,
    }),
    true,
  );

  // Waits until synced subtitles/translations exist locally.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: baseJob,
      origin: 'ios',
      onDesktop: false,
      textIsLocal: false,
      alreadyAnnounced: false,
      now,
    }),
    false,
  );

  // Already persisted as announced -> never repeats.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: baseJob,
      origin: 'ios',
      onDesktop: false,
      textIsLocal: true,
      alreadyAnnounced: true,
      now,
    }),
    false,
  );

  // Already seen in the task tray/profile -> skip.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: baseJob,
      origin: 'ios',
      onDesktop: false,
      textIsLocal: true,
      alreadyAnnounced: false,
      seenFinishedAt: baseJob.updatedAt,
      now,
    }),
    false,
  );

  // Older than 24 hours -> stale, skip on cold start.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: { ...baseJob, updatedAt: now - MAX_ANNOUNCED_JOB_AGE_MS - 1 },
      origin: 'ios',
      onDesktop: false,
      textIsLocal: true,
      alreadyAnnounced: false,
      now,
    }),
    false,
  );

  // Desktop running its own job already toasts via applyJobOutcome -> skip duplicate done toast.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: { ...baseJob, requestedBy: 'desktop', claimedBy: 'mac-1' },
      origin: 'desktop',
      onDesktop: true,
      localDeviceId: 'mac-1',
      textIsLocal: true,
      alreadyAnnounced: false,
      now,
    }),
    false,
  );

  // Desktop failures are not toasted by applyJobOutcome -> still announce failure once.
  assert.equal(
    shouldAnnounceFinishedDesktopJob({
      job: { ...baseJob, requestedBy: 'desktop', claimedBy: 'mac-1', status: 'failed' },
      origin: 'desktop',
      onDesktop: true,
      localDeviceId: 'mac-1',
      textIsLocal: false,
      alreadyAnnounced: false,
      now,
    }),
    true,
  );
});
