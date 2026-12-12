import test from 'node:test';
import assert from 'node:assert/strict';

const {
  CollectionCreations,
  collectionCreationKey,
  findChannelCollection,
  findCollectionForSource,
} = await import('./collectionSource.ts');

const collection = (overrides) => ({
  id: 'col_1',
  title: 'X 博士',
  source: 'youtube-channel',
  itemCount: 0,
  addedAt: 0,
  updatedAt: 0,
  ...overrides,
});

test('a playlist is found by its own id', () => {
  const collections = [collection({ id: 'col_1', source: 'youtube-playlist', youtubePlaylistId: 'PL123' })];
  assert.equal(findCollectionForSource(collections, 'PL123')?.id, 'col_1');
});

test('a channel is found by its own id', () => {
  const collections = [collection({ youtubeChannelId: 'UC123' })];
  assert.equal(findCollectionForSource(collections, undefined, 'UC123')?.id, 'col_1');
});

test('nothing is found for a source that is not on the shelf', () => {
  assert.equal(findCollectionForSource([], 'PL123'), undefined);
  assert.equal(findCollectionForSource([], undefined, 'UC123'), undefined);
});

test('a channel that came from a handle link is found by its name', () => {
  const collections = [collection({ youtubeChannelId: 'xdoctor' })];
  const found = findChannelCollection(collections, { channelId: 'UC123', title: 'X 博士' });
  assert.equal(found?.id, 'col_1');
});

test('two channels with the same name but a real id stay apart', () => {
  const collections = [collection({ id: 'col_1', youtubeChannelId: 'UC999' })];
  assert.equal(findChannelCollection(collections, { channelId: 'UC123', title: 'X 博士' }), undefined);
});

test('the channel is found by its id even when a handle link has the same name', () => {
  const collections = [
    collection({ id: 'col_1', youtubeChannelId: 'xdoctor' }),
    collection({ id: 'col_2', youtubeChannelId: 'UC123' }),
  ];
  assert.equal(findChannelCollection(collections, { channelId: 'UC123', title: 'X 博士' })?.id, 'col_2');
});

test('a playlist is never mistaken for a channel', () => {
  const collections = [collection({ id: 'col_1', source: 'youtube-playlist', title: 'X 博士' })];
  assert.equal(findChannelCollection(collections, { channelId: 'UC123', title: 'X 博士' }), undefined);
});

test('the creation key tells a channel and a playlist apart', () => {
  assert.notEqual(collectionCreationKey('channel', 'same'), collectionCreationKey('playlist', 'same'));
});

test('two overlapping creations of the same source only run once', async () => {
  const creations = new CollectionCreations();
  let started = 0;
  const create = () => {
    started += 1;
    return new Promise((resolve) => setTimeout(() => resolve('col_1'), 10));
  };
  const key = collectionCreationKey('channel', 'UC123');
  const [first, second] = await Promise.all([
    creations.run(key, create),
    creations.run(key, create),
  ]);
  assert.equal(started, 1);
  assert.equal(first, 'col_1');
  assert.equal(second, 'col_1');
});

test('two different sources are created on their own', async () => {
  const creations = new CollectionCreations();
  let started = 0;
  const create = () => {
    started += 1;
    return Promise.resolve('col');
  };
  await Promise.all([
    creations.run(collectionCreationKey('channel', 'UC1'), create),
    creations.run(collectionCreationKey('channel', 'UC2'), create),
  ]);
  assert.equal(started, 2);
});

test('a source can be created again once the first one is done', async () => {
  const creations = new CollectionCreations();
  let started = 0;
  const key = collectionCreationKey('channel', 'UC123');
  const create = () => {
    started += 1;
    return Promise.resolve('col');
  };
  await creations.run(key, create);
  await creations.run(key, create);
  assert.equal(started, 2);
});
