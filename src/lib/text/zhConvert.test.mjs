import test from 'node:test';
import assert from 'node:assert/strict';
import { convertZhText } from './zhConvert.ts';

test('returns original text unchanged for original mode and ASCII text', () => {
  assert.equal(convertZhText('閱讀體驗', 'original'), '閱讀體驗');
  assert.equal(convertZhText('Hello Plip 123', 'simplified'), 'Hello Plip 123');
  assert.equal(convertZhText('', 'traditional'), '');
});

test('converts between Traditional and Simplified while preserving UTF-16 length and emoji', () => {
  const trad = '閱讀書架與離線語音 😀';
  const simp = convertZhText(trad, 'simplified');
  assert.equal(simp, '阅读书架与离线语音 😀');
  assert.equal(simp.length, trad.length);

  const back = convertZhText(simp, 'traditional');
  assert.equal(back, trad);
  assert.equal(back.length, simp.length);
});
