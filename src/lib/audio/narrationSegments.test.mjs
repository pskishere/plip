import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateSentenceDurationSec,
  hasSpeakableText,
  segmentNarration,
} from './narrationSegments.ts';

const texts = s => segmentNarration(s).map(x => x.text);
const cases = [
  'Mr. Smith arrived at 3.14 p.m. in the U.S. capital city today. He was tired after the long journey home.',
  '叶文洁看着雷达天线，心中充满了复杂的情绪。她知道，这个决定将改变整个人类文明的命运！',
  'He shouted, “Run, everyone, before the bridge collapses!” Then the whole structure fell into the river.',
  'Wait... what was that strange sound coming from the basement? Nobody dared to go and check it out.',
  'هل أنت مستعد للذهاب إلى السوق اليوم؟ نعم، أنا مستعد تماماً للذهاب معك الآن.',
];

test('abbreviations and decimals do not split', () => {
  assert.equal(texts(cases[0]).length, 2);
  assert.match(texts(cases[0])[0], /^Mr\. Smith.*today\.$/);
  const more = 'On Jan. 15, Acme Inc. released pp. 42 of the report, etc. Then everyone cheered loudly.';
  assert.equal(texts(more).length, 2);
  assert.match(texts(more)[0], /^On Jan\. 15.*etc\.$/);
});

test('chinese and arabic sentence ends split', () => {
  assert.equal(texts(cases[1]).length, 2);
  assert.equal(texts(cases[4]).length, 2);
});

test('very short chinese responses still merge smoothly', () => {
  assert.deepEqual(texts('好。知道了。'), ['好。知道了。']);
});

test('closing quotes stay with their sentence', () => {
  assert.ok(texts(cases[2])[0].endsWith('!”'));
});

test('offsets point into the source text', () => {
  const src = cases[2];
  for (const s of segmentNarration(src)) assert.equal(src.slice(s.startOffset, s.startOffset + s.text.length), s.text);
});

test('scene dividers and punctuation-only blocks are skipped', () => {
  for (const divider of ['***', '* * *', '---', '———', '……', '● ● ●', '   ']) {
    assert.equal(hasSpeakableText(divider), false);
    assert.deepEqual(segmentNarration(divider), []);
  }
  assert.deepEqual(texts('***\n叶文洁抬头望向夜空。\n---'), ['叶文洁抬头望向夜空。']);
});

test('sentence duration estimate accounts for CJK vs English speech rate', () => {
  // 22 CJK chars at ~4.4 chars/s => ~5.0s
  const zh = estimateSentenceDurationSec('叶文洁看着雷达天线，心中充满了复杂的情绪。', 1.0);
  assert.ok(zh > 4.0 && zh < 6.0, `unexpected zh estimate: ${zh}`);
  // 8 English words (~34 non-ws chars) at ~14 chars/s => ~2.4s (not 7.7s!)
  const en = estimateSentenceDurationSec('He was tired after the long journey home.', 1.0);
  assert.ok(en > 1.8 && en < 3.2, `unexpected en estimate: ${en}`);
  // Double speed halves duration
  const enFast = estimateSentenceDurationSec('He was tired after the long journey home.', 2.0);
  assert.ok(Math.abs(enFast - en / 2) < 0.01);
});
