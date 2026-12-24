import test from 'node:test';
import assert from 'node:assert/strict';

const {
  CollectionCreations,
  canonicalYoutubeCollectionId,
  collectionCreationKey,
  findChannelCollection,
  findCollectionForSource,
  planSharedVideoCollections,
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

test('findCollectionForSource matches playlists and channels by their respective ids', () => {
  const playlist = collection({ id: 'col_p', source: 'youtube-playlist', youtubePlaylistId: 'PL123' });
  const channel = collection({ id: 'col_c', youtubeChannelId: 'UC123' });
  assert.equal(findCollectionForSource([playlist, channel], 'PL123')?.id, 'col_p');
  assert.equal(findCollectionForSource([playlist, channel], undefined, 'UC123')?.id, 'col_c');
});

test('findChannelCollection prefers exact UC id, falls back to handle-only title, and ignores playlists', () => {
  // Handle link without UC id matches by title.
  assert.equal(
    findChannelCollection([collection({ id: 'col_h', youtubeChannelId: 'xdoctor' })], { channelId: 'UC123', title: 'X 博士' })?.id,
    'col_h',
  );
  // Real UC id takes priority over same-title handle link.
  assert.equal(
    findChannelCollection(
      [
        collection({ id: 'col_h', youtubeChannelId: 'xdoctor' }),
        collection({ id: 'col_c', youtubeChannelId: 'UC123' }),
      ],
      { channelId: 'UC123', title: 'X 博士' },
    )?.id,
    'col_c',
  );
  // Different real UC id with same title is not matched, and playlists are ignored.
  assert.equal(
    findChannelCollection([collection({ id: 'col_other', youtubeChannelId: 'UC999' })], { channelId: 'UC123', title: 'X 博士' }),
    undefined,
  );
  assert.equal(
    findChannelCollection([collection({ id: 'col_p', source: 'youtube-playlist', title: 'X 博士' })], { channelId: 'UC123', title: 'X 博士' }),
    undefined,
  );
});

test('phone and Mac collections of one channel share an id, and an imported video joins it', () => {
  assert.equal(
    canonicalYoutubeCollectionId({ source: 'youtube-channel', youtubeChannelId: 'UC123' }),
    'col_ytc_UC123',
  );
  const phone = collection({
    id: 'col_phone',
    youtubeChannelId: 'UC123',
    pendingItems: [{ videoId: 'vid1', title: '燃料', thumbnail: '', durationSeconds: 1 }],
  });
  const mac = collection({
    id: 'col_mac',
    youtubeChannelId: 'UC123',
    pendingItems: [{ videoId: 'vid1', title: '燃料', thumbnail: '', durationSeconds: 1 }],
  });
  const plan = planSharedVideoCollections(
    [phone, mac],
    [
      { id: 'book1', youtubeVideoId: 'vid1', collectionIds: ['col_phone'] },
      { id: 'loose', youtubeVideoId: 'other' },
    ],
  );
  assert.deepEqual(plan.save.map((item) => item.id), ['col_ytc_UC123']);
  assert.deepEqual(plan.removeIds, ['col_phone', 'col_mac']);
  assert.deepEqual(plan.bookCollections, [
    { bookId: 'book1', collectionIds: ['col_ytc_UC123'] },
  ]);
});

test('a video already on the shelf joins the channel that lists it', () => {
  const channel = collection({
    id: 'col_ytc_UC123',
    youtubeChannelId: 'UC123',
    pendingItems: [{ videoId: 'vid1', title: '燃料', thumbnail: '', durationSeconds: 1 }],
  });
  const plan = planSharedVideoCollections(
    [channel],
    [{ id: 'book1', youtubeVideoId: 'vid1' }],
  );
  assert.deepEqual(plan.save, []);
  assert.deepEqual(plan.removeIds, []);
  assert.deepEqual(plan.bookCollections, [
    { bookId: 'book1', collectionIds: ['col_ytc_UC123'] },
  ]);
});

test('CollectionCreations deduplicates concurrent calls per key and allows subsequent runs', async () => {
  const creations = new CollectionCreations();
  let started = 0;
  const gate1 = Promise.withResolvers();
  const gate2 = Promise.withResolvers();
  const create = (gate, id) => () => {
    started += 1;
    return gate.promise.then(() => id);
  };

  const key = collectionCreationKey('channel', 'UC123');
  const pending = Promise.all([
    creations.run(key, create(gate1, 'col_1')),
    creations.run(key, create(gate1, 'col_1')),
    creations.run(collectionCreationKey('channel', 'UC999'), create(gate2, 'col_2')),
  ]);
  gate1.resolve();
  gate2.resolve();
  const [first, second, other] = await pending;
  assert.equal(started, 2);
  assert.equal(first, 'col_1');
  assert.equal(second, 'col_1');
  assert.equal(other, 'col_2');

  await creations.run(key, async () => {
    started += 1;
    return 'col_1';
  });
  assert.equal(started, 3);
});
