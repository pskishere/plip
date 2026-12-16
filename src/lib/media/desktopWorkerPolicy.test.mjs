import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyJobOutcome,
  isDesktopWorkerAllowed,
  selectNextJob,
  shouldContinueQueue,
} from './desktopWorkerPolicy.ts';
import { setRuntimePlatformOverride } from '../native/tauriBridge.ts';
import {
  FakeDevice,
  FakeWindow,
  activateDevice,
  deactivateDevice,
} from './taskFlowHarness.ts';
import { enqueueDesktopBookTranslationJob } from './desktopComputeJobs.ts';
import { findDesktopComputeJobForBook } from './desktopComputeJobsCore.ts';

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
  const next = selectNextJob(claimable, books);
  assert.equal(next.id, 'c', 'the oldest job for a book we have wins');
});

test('a job for a book this machine does not have is left alone', () => {
  const books = [{ id: 'book-1', title: 'Novel' }];
  const claimable = [job({ id: 'a', bookId: 'book-missing', createdAt: 1 })];
  assert.equal(selectNextJob(claimable, books), null);
});

test('an empty queue selects nothing', () => {
  assert.equal(selectNextJob([], [{ id: 'book-1', title: 'Novel' }]), null);
});

test('the queue keeps going only when another job arrived', () => {
  assert.equal(shouldContinueQueue({ rerunRequested: true, disposed: false }), true);
  assert.equal(shouldContinueQueue({ rerunRequested: false, disposed: false }), false);
  // A torn-down worker stops, whatever is waiting.
  assert.equal(shouldContinueQueue({ rerunRequested: true, disposed: true }), false);
});

test('a finished job refreshes the library, syncs and tells the other devices', async () => {
  const calls = [];
  await applyJobOutcome({
    job: job(),
    outcome: { ok: true, toast: 'done' },
    cloudConnected: true,
    onRefreshLibrary: async () => calls.push('refresh'),
    onSyncNow: async () => calls.push('sync'),
    onEvent: (type, payload) => calls.push(`event:${type}`),
    onToast: (message) => calls.push(`toast:${message}`),
  });
  assert.deepEqual(calls, ['refresh', 'sync', 'event:job.completed', 'toast:done']);
});

test('a failed job records the reason and reports it', async () => {
  const device = new FakeDevice('desktop', 'desktop');
  const fakeWindow = new FakeWindow();
  activateDevice(device, fakeWindow);
  const calls = [];
  await applyJobOutcome({
    job: job(),
    outcome: { ok: false, error: 'no speech found' },
    cloudConnected: true,
    onRefreshLibrary: async () => calls.push('refresh'),
    onSyncNow: async () => calls.push('sync'),
    onEvent: (type, payload) => calls.push(`event:${type}:${payload.error}`),
    onToast: (message) => calls.push(`toast:${message}`),
  });
  // A failed job does not refresh the library; there is nothing new to show.
  assert.deepEqual(calls, ['sync', 'event:job.failed:no speech found']);
  deactivateDevice();
});

test('a cancelled job only says goodbye', async () => {
  const calls = [];
  await applyJobOutcome({
    job: job(),
    outcome: { cancelled: true },
    cloudConnected: true,
    onRefreshLibrary: async () => calls.push('refresh'),
    onSyncNow: async () => calls.push('sync'),
    onEvent: (type) => calls.push(`event:${type}`),
    onToast: (message) => calls.push(`toast:${message}`),
  });
  assert.deepEqual(calls, ['sync', 'event:job.cancelled']);
});

test('without a cloud the queue still tells the other devices', async () => {
  const calls = [];
  await applyJobOutcome({
    job: job(),
    outcome: { ok: true, toast: 'done' },
    cloudConnected: false,
    onRefreshLibrary: async () => calls.push('refresh'),
    onSyncNow: async () => calls.push('sync'),
    onEvent: (type) => calls.push(`event:${type}`),
    onToast: () => calls.push('toast'),
  });
  assert.deepEqual(calls, ['refresh', 'event:job.completed', 'toast']);
});

test('a failed job is left in the queue as failed, with its reason', async () => {
  const device = new FakeDevice('desktop', 'desktop');
  const fakeWindow = new FakeWindow();
  activateDevice(device, fakeWindow);
  try {
    await enqueueDesktopBookTranslationJob({
      bookId: 'book-1',
      bookTitle: 'Novel',
      targetLanguage: 'zh-CN',
    });
    const queued = findDesktopComputeJobForBook(device.readQueue(), 'book-1', 'book_translation');
    assert.ok(queued);

    await applyJobOutcome({
      job: queued,
      outcome: { ok: false, error: 'no speech found' },
      cloudConnected: false,
      onRefreshLibrary: async () => {},
      onSyncNow: async () => {},
      onEvent: () => {},
      onToast: () => {},
    });

    const failed = findDesktopComputeJobForBook(device.readQueue(), 'book-1', 'book_translation');
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.error, 'no speech found');
  } finally {
    deactivateDevice();
  }
});

test('only a desktop is allowed to work the queue', () => {
  setRuntimePlatformOverride('desktop');
  try {
    assert.equal(isDesktopWorkerAllowed(), true);
  } finally {
    setRuntimePlatformOverride(null);
  }
  setRuntimePlatformOverride('ios');
  try {
    assert.equal(isDesktopWorkerAllowed(), false, 'a phone never works the queue');
  } finally {
    setRuntimePlatformOverride(null);
  }
});
