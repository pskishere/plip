import assert from 'node:assert/strict';
import test from 'node:test';
import { detectSourceLanguage } from './sourceLanguage.ts';

test('accepts array language metadata without throwing', async () => {
  assert.equal(await detectSourceLanguage(['zh'], '这是一段中文正文，需要足够长一些才能被正确识别。'), 'zh');
});

test('accepts missing or malformed language metadata', async () => {
  const detected = await detectSourceLanguage(undefined, '这是一段中文正文，需要足够长一些才能被正确识别。');
  assert.equal(detected, 'zh');
  assert.equal(await detectSourceLanguage({}, ''), undefined);
});
