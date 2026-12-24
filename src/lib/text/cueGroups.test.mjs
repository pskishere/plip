import assert from 'node:assert/strict';
import test from 'node:test';
import { groupCues, stripSpeakerMarker } from './cueGroups.ts';

function cue(blockIndex, text) {
  return { blockIndex, cueStart: blockIndex, cueEnd: blockIndex + 1, text };
}

test('groupCues closes groups on sentence ends and keeps running until one arrives', () => {
  const two = groupCues([
    cue(0, 'First part of a sentence'),
    cue(1, 'and it ends here.'),
    cue(2, 'A new one starts'),
    cue(3, 'and finishes.'),
  ]);
  assert.equal(two.length, 2);
  assert.equal(two[0].cues.length, 2);
  assert.equal(two[1].cues.length, 2);

  const single = groupCues([cue(0, 'one two three'), cue(1, 'four five six'), cue(2, 'seven.')]);
  assert.equal(single.length, 1);
  assert.equal(single[0].cues.length, 3);
});

test('captions without punctuation are broken up by length and preserve every cue in order', () => {
  const cues = Array.from({ length: 12 }, (_, index) =>
    cue(index, 'so like this is just another piece of spoken caption text'));
  const groups = groupCues(cues);
  assert.ok(groups.length > 1, 'the group must not swallow the whole run');
  for (const group of groups) {
    assert.ok(group.text.length <= 200, `group too long: ${group.text.length}`);
  }
  const flattened = groups.flatMap((group) => group.cues);
  assert.deepEqual(flattened.map((entry) => entry.blockIndex), cues.map((entry) => entry.blockIndex));
});

test('speaker markers are stripped standalone and from merged groups', () => {
  assert.equal(stripSpeakerMarker('>> Yeah. Thanks.'), 'Yeah. Thanks.');
  assert.equal(stripSpeakerMarker('>>  Yeah.'), 'Yeah.');
  assert.equal(stripSpeakerMarker('Plain text.'), 'Plain text.');
  assert.equal(stripSpeakerMarker('>> a\n>> b'), 'a\nb');

  const groups = groupCues([cue(0, '>> Yeah. Thanks'), cue(1, '>> Sure, okay, let us go.')]);
  assert.equal(groups[0].text, 'Yeah. Thanks Sure, okay, let us go.');
});
