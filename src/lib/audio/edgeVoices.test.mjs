import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectSentenceScriptLanguage,
  narrationVoice,
  resolveSentenceVoice,
  supportsLocalZipVoice,
} from './edgeVoices.ts';

test('multilingual voices stay selected for every language', () => {
  for (const lang of ['zh', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'ar', 'th']) {
    assert.equal(narrationVoice('en-US-AvaMultilingualNeural', lang), 'en-US-AvaMultilingualNeural');
    assert.equal(narrationVoice('en-US-AndrewMultilingualNeural', lang), 'en-US-AndrewMultilingualNeural');
  }
});

test('monolingual Chinese voices keep Chinese/dialect choices and switch for foreign languages', () => {
  assert.equal(narrationVoice('zh-CN-YunjianNeural', 'zh'), 'zh-CN-YunjianNeural');
  assert.equal(narrationVoice('zh-HK-HiuGaaiNeural', 'zh_hant'), 'zh-HK-HiuGaaiNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'en'), 'en-US-AvaMultilingualNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'ja'), 'ja-JP-NanamiNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'ko'), 'ko-KR-SunHiNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'fr'), 'fr-FR-DeniseNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'de'), 'de-DE-KatjaNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'ru'), 'ru-RU-SvetlanaNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'ar'), 'ar-SA-ZariyahNeural');
  assert.equal(narrationVoice('zh-CN-XiaoxiaoNeural', 'th'), 'th-TH-PremwadeeNeural');
});

test('resolveSentenceVoice handles mixed-language sentences while preserving Chinese inline acronyms and Latin chapter languages', () => {
  // Chinese prose with short English acronyms keeps the chosen Chinese voice.
  assert.equal(
    resolveSentenceVoice('zh-CN-YunjianNeural', '这本书介绍了 React 和 API 的核心设计。', 'zh'),
    'zh-CN-YunjianNeural',
  );
  // Pure English sentence inside a Chinese chapter switches to English multilingual voice.
  assert.equal(
    resolveSentenceVoice('zh-CN-YunjianNeural', 'Reading deeply opens a quiet door into another world.', 'zh'),
    'en-US-AvaMultilingualNeural',
  );
  // Japanese and Korean sentences automatically switch to their native voices.
  assert.equal(
    resolveSentenceVoice('zh-CN-XiaoxiaoNeural', '吾輩は猫である。名前はまだ無い。', 'zh'),
    'ja-JP-NanamiNeural',
  );
  assert.equal(
    resolveSentenceVoice('zh-CN-XiaoxiaoNeural', '안녕하세요, 오늘 날씨가 정말 좋습니다.', 'zh'),
    'ko-KR-SunHiNeural',
  );
  // A French chapter preserves fr-FR instead of downgrading Latin text to en.
  assert.equal(
    resolveSentenceVoice('zh-CN-XiaoxiaoNeural', 'Le petit prince regarda les étoiles dans le ciel.', 'fr'),
    'fr-FR-DeniseNeural',
  );
  assert.equal(detectSentenceScriptLanguage('Привет, как дела сегодня?'), 'ru');
});

test('supportsLocalZipVoice allows zh/en and falls back for other languages or scripts', () => {
  assert.equal(supportsLocalZipVoice('zh', '这是一句中文。'), true);
  assert.equal(supportsLocalZipVoice('zh_hant', '這是一句繁體中文。'), true);
  assert.equal(supportsLocalZipVoice('en', 'This is an English sentence.'), true);
  assert.equal(supportsLocalZipVoice('ja', '吾輩は猫である。'), false);
  assert.equal(supportsLocalZipVoice('fr', 'Bonjour tout le monde.'), false);
  assert.equal(supportsLocalZipVoice('zh', '안녕하세요, 오늘 날씨가 좋습니다.'), false);
  assert.equal(supportsLocalZipVoice('zh', 'Привет, как дела сегодня?'), false);
});
