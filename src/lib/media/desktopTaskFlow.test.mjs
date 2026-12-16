import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FakeCloud,
  FakeDevice,
  FakeWindow,
  activateDevice,
  deactivateDevice,
} from './taskFlowHarness.ts';
import {
  cancelDesktopComputeJob,
  enqueueDesktopAudiobookPackJob,
  enqueueDesktopBookTranslationJob,
  enqueueDesktopYoutubeTranscriptJob,
  listClaimableDesktopComputeJobs,
  loadDesktopComputeJobs,
  retryDesktopComputeJob,
  updateDesktopComputeJobStatus,
} from './desktopComputeJobs.ts';
import { findDesktopComputeJobForBook } from './desktopComputeJobsCore.ts';

function setup() {
  const phone = new FakeDevice('phone', 'ios');
  const desktop = new FakeDevice('desktop', 'desktop');
  const cloud = new FakeCloud();
  const phoneWindow = new FakeWindow();
  const desktopWindow = new FakeWindow();
  return { phone, desktop, cloud, phoneWindow, desktopWindow };
}

test('a phone enqueues a transcript job and the desktop claims it', async () => {
  const { phone, desktop, cloud, phoneWindow, desktopWindow } = setup();

  activateDevice(phone, phoneWindow);
  const job = await enqueueDesktopYoutubeTranscriptJob({
    bookId: 'book-a',
    bookTitle: 'Talk',
    videoId: 'vidAAA',
  });
  assert.equal(job.status, 'pending');
  assert.equal(job.requestedBy, 'ios');

  // The queue tells the cloud to sync, and announces the job on the bus.
  const requests = phoneWindow.cloudSyncRequests();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].jobEvent?.type, 'job.requested');
  assert.equal(requests[0].jobEvent?.payload.jobId, job.id);

  // The cloud carries the job to the desktop.
  cloud.exchange(phone);
  cloud.exchange(desktop);

  activateDevice(desktop, desktopWindow);
  const claimable = await listClaimableDesktopComputeJobs('desktop-1');
  assert.equal(claimable.length, 1);
  assert.equal(claimable[0].id, job.id);
  assert.equal(claimable[0].kind, 'youtube_transcript');

  deactivateDevice();
});

test('the desktop cannot claim a job another desktop already claimed', async () => {
  const { phone, desktop, cloud, phoneWindow, desktopWindow } = setup();

  activateDevice(phone, phoneWindow);
  await enqueueDesktopYoutubeTranscriptJob({ bookId: 'book-a', bookTitle: 'Talk', videoId: 'vidAAA' });
  cloud.exchange(phone);
  cloud.exchange(desktop);

  activateDevice(desktop, desktopWindow);
  await updateDesktopComputeJobStatus(jobIdOf(desktop, 'book-a'), {
    status: 'running',
    claimedBy: 'desktop-1',
  });
  cloud.exchange(desktop);

  // A second desktop sees the job but must not steal it.
  const second = new FakeDevice('desktop-2', 'desktop');
  const secondWindow = new FakeWindow();
  cloud.exchange(second);
  activateDevice(second, secondWindow);
  const claimable = await listClaimableDesktopComputeJobs('desktop-2');
  assert.equal(claimable.length, 0);

  // The original desktop can still pick up its own running job.
  activateDevice(desktop, desktopWindow);
  const mine = await listClaimableDesktopComputeJobs('desktop-1');
  assert.equal(mine.length, 1);

  deactivateDevice();
});

test('a completed job travels back to the phone with its result', async () => {
  const { phone, desktop, cloud, phoneWindow, desktopWindow } = setup();

  activateDevice(phone, phoneWindow);
  await enqueueDesktopBookTranslationJob({
    bookId: 'book-b',
    bookTitle: 'Novel',
    targetLanguage: 'zh-CN',
  });
  cloud.exchange(phone);
  cloud.exchange(desktop);

  activateDevice(desktop, desktopWindow);
  const job = findDesktopComputeJobForBook(desktop.readQueue(), 'book-b', 'book_translation');
  assert.ok(job);
  await updateDesktopComputeJobStatus(job.id, {
    status: 'running',
    claimedBy: 'desktop-1',
    completedChapters: 3,
    totalChapters: 5,
  });
  await updateDesktopComputeJobStatus(job.id, {
    status: 'done',
    completedChapters: 5,
    totalChapters: 5,
    completedBy: 'desktop',
  });
  assert.ok(
    desktopWindow.eventsOfType('plip:desktop-jobs-changed').length > 0,
    'the desktop announces that the job list changed',
  );
  cloud.exchange(desktop);

  activateDevice(phone, phoneWindow);
  cloud.pull(phone);
  const onPhone = findDesktopComputeJobForBook(await loadDesktopComputeJobs(), 'book-b', 'book_translation');
  assert.equal(onPhone?.status, 'done');
  assert.equal(onPhone?.completedChapters, 5);
  assert.equal(onPhone?.completedBy, 'desktop');

  deactivateDevice();
});

test('a cancelled job stays cancelled when the desktop reports late progress', async () => {
  const { phone, desktop, cloud, phoneWindow, desktopWindow } = setup();

  activateDevice(phone, phoneWindow);
  await enqueueDesktopBookTranslationJob({
    bookId: 'book-c',
    bookTitle: 'Novel',
    targetLanguage: 'zh-CN',
  });
  cloud.exchange(phone);
  cloud.exchange(desktop);

  // The phone gives up on the job.
  activateDevice(phone, phoneWindow);
  const cancelled = await cancelDesktopComputeJob(
    jobIdOf(phone, 'book-c', 'book_translation'),
  );
  assert.equal(cancelled?.status, 'cancelled');
  cloud.exchange(phone);

  // The desktop, unaware, writes progress for the job it still thinks it runs.
  activateDevice(desktop, desktopWindow);
  await updateDesktopComputeJobStatus(jobIdOf(desktop, 'book-c', 'book_translation'), {
    status: 'running',
    claimedBy: 'desktop-1',
    completedChapters: 1,
  });
  cloud.exchange(desktop);

  activateDevice(phone, phoneWindow);
  cloud.pull(phone);
  const onPhone = findDesktopComputeJobForBook(await loadDesktopComputeJobs(), 'book-c', 'book_translation');
  assert.equal(onPhone?.status, 'cancelled');

  deactivateDevice();
});

test('retrying a failed job makes it claimable again', async () => {
  const { phone, desktop, cloud, phoneWindow, desktopWindow } = setup();

  activateDevice(phone, phoneWindow);
  await enqueueDesktopAudiobookPackJob({
    bookId: 'book-d',
    bookTitle: 'Audiobook',
    packId: 'ab_1234',
    engine: 'local_zipvoice',
    voice: 'zh_female',
  });
  cloud.exchange(phone);
  cloud.exchange(desktop);

  activateDevice(desktop, desktopWindow);
  const job = findDesktopComputeJobForBook(desktop.readQueue(), 'book-d', 'book_audiobook');
  assert.ok(job);
  await updateDesktopComputeJobStatus(job.id, {
    status: 'failed',
    error: 'TTS synth error',
  });
  cloud.exchange(desktop);

  activateDevice(phone, phoneWindow);
  cloud.pull(phone);
  const retried = await retryDesktopComputeJob(job.id);
  assert.equal(retried?.status, 'pending');
  assert.equal(retried?.error, undefined);
  cloud.exchange(phone);
  cloud.exchange(desktop);

  activateDevice(desktop, desktopWindow);
  const claimable = await listClaimableDesktopComputeJobs('desktop-1');
  assert.equal(claimable.length, 1);
  assert.equal(claimable[0].id, job.id);

  deactivateDevice();
});

test('enqueueing the same job twice does not duplicate it', async () => {
  const { phone, phoneWindow } = setup();
  activateDevice(phone, phoneWindow);
  const first = await enqueueDesktopYoutubeTranscriptJob({
    bookId: 'book-e',
    bookTitle: 'Talk',
    videoId: 'vidEEE',
  });
  const second = await enqueueDesktopYoutubeTranscriptJob({
    bookId: 'book-e',
    bookTitle: 'Talk',
    videoId: 'vidEEE',
  });
  assert.equal(first.id, second.id);
  const store = await loadDesktopComputeJobs();
  assert.equal(store.jobs.filter((job) => job.id === first.id).length, 1);
  deactivateDevice();
});

function jobIdOf(device, bookId, kind) {
  const job = findDesktopComputeJobForBook(device.readQueue(), bookId, kind);
  assert.ok(job, `job for ${bookId} exists`);
  return job.id;
}

test('a phone delegates the work while the desktop runs it', async () => {
  const { setRuntimePlatformOverride } = await import('../native/tauriBridge.ts');
  const {
    canRunDesktopComputeJobs,
    currentComputeOrigin,
    shouldDelegateYoutubeTranscript,
  } = await import('./desktopComputeJobs.ts');

  setRuntimePlatformOverride('ios');
  assert.equal(shouldDelegateYoutubeTranscript(), true, 'a phone always delegates');
  assert.equal(currentComputeOrigin(), 'ios');
  assert.equal(canRunDesktopComputeJobs(), false, 'a phone never runs the worker');

  setRuntimePlatformOverride('desktop');
  assert.equal(shouldDelegateYoutubeTranscript(), false);
  assert.equal(currentComputeOrigin(), 'desktop');
  assert.equal(canRunDesktopComputeJobs(), true);

  setRuntimePlatformOverride('android');
  assert.equal(shouldDelegateYoutubeTranscript(), true);
  assert.equal(currentComputeOrigin(), 'android');

  setRuntimePlatformOverride(null);
});
