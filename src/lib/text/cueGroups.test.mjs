import assert from 'node:assert/strict';
import test from 'node:test';
import { groupCues, stripSpeakerMarker } from './cueGroups.ts';

function cue(blockIndex, text) {
  return { blockIndex, cueStart: blockIndex, cueEnd: blockIndex + 1, text };
}

test('a sentence end closes the group', () => {
  const groups = groupCues([
    cue(0, 'First part of a sentence'),
    cue(1, 'and it ends here.'),
    cue(2, 'A new one starts'),
    cue(3, 'and finishes.'),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].cues.length, 2);
  assert.equal(groups[1].cues.length, 2);
});

test('captions without punctuation are still broken up by length', () => {
  // Real YouTube captions often carry no sentence end at all.
  const long = Array.from({ length: 12 }, (_, index) =>
    cue(index, `so like this is just another piece of spoken caption text`));
  const groups = groupCues(long);
  assert.ok(groups.length > 1, 'the group must not swallow the whole run');
  for (const group of groups) {
    assert.ok(group.text.length <= 200, `group too long: ${group.text.length}`);
  }
});

test('every cue lands in exactly one group, in order', () => {
  const cues = Array.from({ length: 20 }, (_, index) => cue(index, `caption number ${index}`));
  const groups = groupCues(cues);
  const flattened = groups.flatMap((group) => group.cues);
  assert.equal(flattened.length, cues.length);
  assert.deepEqual(flattened.map((entry) => entry.blockIndex), cues.map((entry) => entry.blockIndex));
});

test('the speaker marker is dropped from the merged text', () => {
  const groups = groupCues([
    cue(0, '>> Yeah. Thanks'),
    cue(1, '>> Sure, okay, let us go.'),
  ]);
  assert.equal(groups[0].text, 'Yeah. Thanks Sure, okay, let us go.');
});

test('the speaker marker is stripped on its own', () => {
  assert.equal(stripSpeakerMarker('>> Yeah. Thanks.'), 'Yeah. Thanks.');
  assert.equal(stripSpeakerMarker('>>  Yeah.'), 'Yeah.');
  assert.equal(stripSpeakerMarker('Plain text.'), 'Plain text.');
  assert.equal(stripSpeakerMarker('>> a\n>> b'), 'a\nb');
});

test('a group keeps running until a sentence actually ends', () => {
  const groups = groupCues([
    cue(0, 'one two three'),
    cue(1, 'four five six'),
    cue(2, 'seven.'),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].cues.length, 3);
});
