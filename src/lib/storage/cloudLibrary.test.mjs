import assert from 'node:assert/strict';
import { test } from 'node:test';
import { libraryFingerprints, parseDeviceSnapshot, planLibrarySync } from './cloudLibrary.ts';

const device = 'f0bbd715-c171-4d9a-b563-02292415cb7a';
const other = '7cb51d56-d5a5-4af9-95a3-07d64a16a7cd';
const key = 'b:book';
const book = {
  kind: 'book',
  meta: { id: 'book', title: 'A book', author: 'Author', toc: [], progress: { percent: 12 }, totalChapters: 1 },
  chapters: [{ id: 'book:0', bookId: 'book', index: 0, blocks: [] }],
};
const local = new Map([[key, book]]);
const remote = (value, owner = other) => [{ version: 1, device: owner, changes: { [key]: { revision: 22, value } } }];

test('recreates a missing cloud copy without deleting the local book', async () => {
  const records = await libraryFingerprints(local);
  const plan = await planLibrarySync(device, local, { records, privateBooks: [] }, [], new Set(), 30);
  assert.deepEqual(plan.outgoing.changes[key], { revision: 30, value: book });
  assert.equal(plan.apply.size, 0);
  assert.deepEqual(parseDeviceSnapshot(JSON.stringify(plan.outgoing), device), plan.outgoing);
});

test('a remote deletion wins over an unchanged local copy', async () => {
  const records = await libraryFingerprints(local);
  const plan = await planLibrarySync(device, local, { records, privateBooks: [] }, remote(null), new Set(), 30);
  assert.equal(plan.outgoing, null);
  assert.equal(plan.apply.get(key), null);
});

test('publishes a tombstone when a synchronized book is made private and allows explicit re-publication', async () => {
  const records = await libraryFingerprints(local);
  const privatePlan = await planLibrarySync(device, new Map(), { records, privateBooks: [] },
    remote(book, device), new Set(['book']), 30);
  assert.deepEqual(privatePlan.outgoing.changes[key], { revision: 30, value: null });
  assert.equal(privatePlan.apply.size, 0);
  const publicPlan = await planLibrarySync(device, local, privatePlan.next, [privatePlan.outgoing], new Set(), 40);
  assert.deepEqual(publicPlan.outgoing.changes[key], { revision: 40, value: book });
  assert.equal(publicPlan.apply.size, 0);
});
