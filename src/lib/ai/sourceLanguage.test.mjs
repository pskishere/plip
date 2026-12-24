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

test('detects Chinese text even when EPUB metadata falsely declares English', async () => {
  const sample = '30.审讯室\n审讯者：现在开始对你的调查。希望你能够配合一下。\n叶文洁：我知道，有些事情你们也已经知道了。';
  assert.equal(await detectSourceLanguage('en', sample), 'zh');
  assert.equal(await detectSourceLanguage('en-US', sample), 'zh');
});

test('detects Chinese prose containing English acronyms/terms instead of English', async () => {
  const sample = '三体世界中的ETO组织（Earth-Trisolaris Organization）成员正在讨论红岸基地的历史。';
  assert.equal(await detectSourceLanguage('en', sample), 'zh');
});

test('distinguishes Traditional Chinese vs Simplified Chinese from text content', async () => {
  const trad = '葉文潔看著雷達天線，這是一個關於宇宙文明的故事，他們在偶然間發射了信號。';
  assert.equal(await detectSourceLanguage('zh-CN', trad), 'zh_hant');
  assert.equal(await detectSourceLanguage('en', trad), 'zh_hant');

  const simp = '叶文洁看着雷达天线，这是一个关于宇宙文明的故事，他们在偶然间发射了信号。';
  assert.equal(await detectSourceLanguage('zh-TW', simp), 'zh');

  assert.equal(await detectSourceLanguage('zh-TW', '你好'), 'zh_hant');
  assert.equal(await detectSourceLanguage('zh-CN', '你好'), 'zh');
});

test('detects Japanese and Korean even with wrong English metadata, while keeping short Kanji JA hint', async () => {
  const ja = 'これは宇宙文明についての物語であり、人類は偶然にも宇宙へ信号を送った。';
  assert.equal(await detectSourceLanguage('en', ja), 'ja');
  assert.equal(await detectSourceLanguage('ja', '図書館'), 'ja');

  const ko = '이것은 우주 문명에 관한 이야기이며 인류는 우연히 우주로 신호를 보냈다.';
  assert.equal(await detectSourceLanguage('en', ko), 'ko');
});

test('detects Latin languages over bogus metadata and preserves short-word hint for lookups', async () => {
  const en = 'The interrogation begins now. We hope you will cooperate fully with the investigation into the Red Coast Base.';
  assert.equal(await detectSourceLanguage('zh-CN', en), 'en');

  const fr = 'Il faisait froid ce matin-là à Paris, et les rues étaient encore humides de pluie après la longue nuit.';
  assert.equal(await detectSourceLanguage('en', fr), 'fr');

  assert.equal(await detectSourceLanguage('en', 'hello'), 'en');
  assert.equal(await detectSourceLanguage('fr', 'bonjour'), 'fr');
});
