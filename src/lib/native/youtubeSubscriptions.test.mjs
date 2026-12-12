import test from 'node:test';
import assert from 'node:assert/strict';

// The cache lives on localStorage, so a tiny stand-in is enough here.
const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)); },
  removeItem: (key) => { store.delete(key); },
};

const { loadCachedYoutubeSubscriptions, saveCachedYoutubeSubscriptions, clearCachedYoutubeSubscriptions, cachedYoutubeSubscriptionsAt } =
  await import('./youtubeSubscriptions.ts');

const channel = (id) => ({ channelId: id, title: `频道 ${id}`, handle: `@${id}`, thumbnail: '' });

test('an empty cache reads as no channels', () => {
  assert.deepEqual(loadCachedYoutubeSubscriptions(), []);
  assert.equal(cachedYoutubeSubscriptionsAt(), 0);
});

test('the cached channels come back', () => {
  saveCachedYoutubeSubscriptions([channel('a'), channel('b')]);
  assert.equal(loadCachedYoutubeSubscriptions().length, 2);
  assert.equal(loadCachedYoutubeSubscriptions()[0].channelId, 'a');
  assert.ok(cachedYoutubeSubscriptionsAt() > 0);
});

test('clearing the cache empties it again', () => {
  clearCachedYoutubeSubscriptions();
  assert.deepEqual(loadCachedYoutubeSubscriptions(), []);
  assert.equal(cachedYoutubeSubscriptionsAt(), 0);
});

test('a broken cache is ignored rather than thrown', () => {
  store.set('plip.youtube.subscriptions', 'not json');
  assert.deepEqual(loadCachedYoutubeSubscriptions(), []);
});

test('a cache from an older version is ignored', () => {
  store.set('plip.youtube.subscriptions', JSON.stringify({ version: 0, channels: [channel('a')] }));
  assert.deepEqual(loadCachedYoutubeSubscriptions(), []);
});
