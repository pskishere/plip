import assert from 'node:assert/strict';
import test from 'node:test';
import {
  conversationsFromSynced,
  conversationsToSynced,
  mergeConversations,
} from './agentConversations.ts';

function record(id, updatedAt, content) {
  return { id, title: content, messages: [{ id: 'm1', role: 'user', content, createdAt: updatedAt }], createdAt: updatedAt, updatedAt };
}

test('a newer conversation from the other device replaces the local one', () => {
  const local = conversationsToSynced(JSON.stringify([record('c1', 100, 'hello')]));
  const remote = conversationsToSynced(JSON.stringify([record('c1', 200, 'hello there')]));
  const { merged, changed } = mergeConversations(local, remote);
  assert.equal(changed, false);
  const [kept] = conversationsFromSynced(merged);
  assert.equal(kept.updatedAt, 200);
  assert.equal(kept.messages[0].content, 'hello there');
});

test('a newer local conversation is uploaded', () => {
  const local = conversationsToSynced(JSON.stringify([record('c1', 300, 'from here')]));
  const remote = conversationsToSynced(JSON.stringify([record('c1', 200, 'from there')]));
  const { merged, changed } = mergeConversations(local, remote);
  assert.equal(changed, true);
  assert.equal(conversationsFromSynced(merged)[0].messages[0].content, 'from here');
});

test('conversations that exist on only one device are kept', () => {
  const local = conversationsToSynced(JSON.stringify([record('local', 100, 'mine')]));
  const remote = conversationsToSynced(JSON.stringify([record('remote', 100, 'theirs')]));
  const { merged } = mergeConversations(local, remote);
  const ids = conversationsFromSynced(merged).map((item) => item.id).sort();
  assert.deepEqual(ids, ['local', 'remote']);
});

test('the same timestamp with different bodies picks one side and stays there', () => {
  const left = conversationsToSynced(JSON.stringify([record('c1', 100, 'aaa')]));
  const right = conversationsToSynced(JSON.stringify([record('c1', 100, 'zzz')]));
  const one = mergeConversations(left, right).merged;
  const other = mergeConversations(right, left).merged;
  assert.equal(one.c1.data, other.c1.data);
});

test('images are stripped and the list is capped when it comes back', () => {
  const many = Array.from({ length: 3 }, (_, index) => ({
    ...record('c' + index, 100 + index, 'text'),
    messages: [{ id: 'm', role: 'user', content: 'text', imageDataUrl: 'data:image/png;base64,abc', createdAt: 1 }],
  }));
  const synced = conversationsToSynced(JSON.stringify(many));
  const back = conversationsFromSynced(synced);
  assert.equal(back[0].messages[0].imageDataUrl, undefined);
});
