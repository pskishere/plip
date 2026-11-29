import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createSettingsStore } from './usePersistedSettings.ts';

const defaults = { fontSize: 16, theme: 'light', rate: 1 };

test('shares the initial read and reapplies startup changes to the saved settings', async () => {
  const reading = Promise.withResolvers();
  const published = [];
  const writes = [];
  let readCount = 0;
  const store = createSettingsStore(
    defaults,
    () => { readCount++; return reading.promise; },
    async settings => { writes.push(settings); },
    settings => published.push(settings),
    assert.fail,
  );

  const firstLoad = store.load();
  assert.equal(store.load(), firstLoad);
  assert.equal(store.update(current => ({ fontSize: current.fontSize + 1 })).fontSize, 17);
  store.update({ rate: 1 });
  assert.equal(writes.length, 0);
  reading.resolve({ fontSize: 22, theme: 'dark', rate: 1.5 });
  await firstLoad;

  assert.equal(readCount, 1);
  assert.deepEqual(published.at(-1), { fontSize: 23, theme: 'dark', rate: 1 });
  assert.deepEqual(writes, [published.at(-1)]);
});

test('serializes writes and saves only the newest snapshot waiting behind a write', async () => {
  const writing = Promise.withResolvers();
  const writes = [];
  const store = createSettingsStore(
    defaults,
    async () => defaults,
    async settings => {
      writes.push(settings);
      if (writes.length === 1) await writing.promise;
    },
    () => {},
    assert.fail,
  );
  await store.load();
  store.update({ fontSize: 17 });
  store.update({ fontSize: 18 });
  store.update({ theme: 'dark' });
  assert.deepEqual(writes, [{ ...defaults, fontSize: 17 }]);

  writing.resolve();
  await setImmediate();
  store.update({ fontSize: 18 });
  assert.deepEqual(writes, [
    { ...defaults, fontSize: 17 },
    { ...defaults, fontSize: 18, theme: 'dark' },
  ]);
});

test('retries a failed startup read before writing user changes', async () => {
  const writes = [];
  const errors = [];
  let reads = 0;
  const store = createSettingsStore(
    defaults,
    async () => {
      if (++reads === 1) throw new Error('Unavailable');
      return { ...defaults, theme: 'dark' };
    },
    async settings => { writes.push(settings); },
    () => {},
    (error, operation) => errors.push([error.message, operation]),
  );
  const loading = store.load();
  store.update({ fontSize: 21 });
  await loading;
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, [['Unavailable', 'save']]);

  store.update({ rate: 1.5 });
  await store.load();
  assert.deepEqual(writes, [{ fontSize: 21, theme: 'dark', rate: 1.5 }]);
});

test('a failed write can be retried even when the setting stays the same', async () => {
  const writes = [];
  const errors = [];
  const store = createSettingsStore(
    defaults,
    async () => defaults,
    async settings => {
      writes.push(settings);
      if (writes.length === 1) throw new Error('Unavailable');
    },
    () => {},
    (error, operation) => errors.push([error.message, operation]),
  );
  await store.load();
  store.update({ fontSize: 18 });
  await setImmediate();
  assert.deepEqual(errors, [['Unavailable', 'save']]);

  store.update({ fontSize: 18 });
  await setImmediate();
  assert.deepEqual(writes, Array(2).fill({ ...defaults, fontSize: 18 }));
});
