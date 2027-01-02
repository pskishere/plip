import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PHONICS_DICT_ALPHABET,
  PHONICS_DICT_COUNT,
  PHONICS_DICT_ENCODED,
} from './englishPhonicsDictData';
import { resolveMonolingualEnglishVoice } from '../audio/edgeVoices';
import {
  PHONICS_RULE_TAG_META,
  analyzeEnglishWordPhonics,
  analyzeEnglishWordPhonicsAsync,
  buildEnglishPhonicsRuns,
  ensureEnglishPhonicsLoaded,
  estimateSyllableEndFractions,
  extractSingleEnglishWord,
  getPhonicsRuleTagLabel,
  hasEnglishWords,
  isCommonEnglishWord,
  isEnglishPhonicsReady,
  sliceEnglishPhonicsRuns,
  subscribeEnglishPhonicsReady,
} from './englishPhonics';

const DIVERSE_ADULT_WORDS = [
  'phenomenon',
  'conscientious',
  'ephemeral',
  'subtle',
  'debt',
  'doubt',
  'knight',
  'melancholy',
  'bureaucracy',
  'ubiquitous',
  'colonel',
  'island',
  'psychology',
  'choir',
  'chaos',
  'echo',
  'chorus',
  'rough',
  'through',
  'though',
  'thought',
  'cough',
  'cautious',
  'ambitious',
  'nutritious',
  'pronunciation',
  'unprecedented',
  'architecture',
  'paradigm',
  'phlegm',
  'rendezvous',
  'entrepreneur',
  'aesthetic',
  'rhythm',
  'mnemonic',
  'pneumonia',
  'synecdoche',
  'idiosyncrasy',
  'acquiesce',
  'bourgeois',
  'dichotomy',
  'euphemism',
  'hegemony',
  'juxtaposition',
  'labyrinth',
  'metamorphosis',
  'nomenclature',
  'onomatopoeia',
  'quintessential',
  'soliloquy',
  'verisimilitude',
  'beautiful',
  'running',
  'walked',
  'happily',
  'unbelievable',
  'self-evident',
  "don't",
  'make',
  'makes',
  'zyzzx',
];

test('dictionary loads lazily, notifies subscribers, and has >= 30,000 entries', async () => {
  assert.ok(PHONICS_DICT_COUNT >= 30_000, `Expected >= 30,000 dict entries, got ${PHONICS_DICT_COUNT}`);
  assert.equal(PHONICS_DICT_ALPHABET.length, 69);
  assert.ok(PHONICS_DICT_ENCODED.length > 100_000);

  let notified = 0;
  const unsub = subscribeEnglishPhonicsReady(() => {
    notified += 1;
  });

  const wasReady = isEnglishPhonicsReady();
  const ok = await ensureEnglishPhonicsLoaded();
  unsub();

  assert.equal(ok, true);
  assert.equal(isEnglishPhonicsReady(), true);
  if (!wasReady) {
    assert.equal(notified, 1);
  }
});

test('extractSingleEnglishWord and hasEnglishWords handle punctuation, quotes, and non-English input', () => {
  assert.equal(hasEnglishWords('Hello world'), true);
  assert.equal(hasEnglishWords('中文测试'), false);
  assert.equal(hasEnglishWords('12345'), false);

  assert.equal(extractSingleEnglishWord('  “phenomenon,” '), 'phenomenon');
  assert.equal(extractSingleEnglishWord('self-evident.'), 'self-evident');
  assert.equal(extractSingleEnglishWord('don’t!'), "don't");
  assert.equal(extractSingleEnglishWord('(Conscientious?)'), 'Conscientious');
  assert.equal(extractSingleEnglishWord('two words'), null);
  assert.equal(extractSingleEnglishWord('1234'), null);
  assert.equal(extractSingleEnglishWord('你好'), null);
  assert.equal(extractSingleEnglishWord('   '), null);
});

test('concatenation and quizTarget invariants hold across 60+ diverse adult book words', async () => {
  await ensureEnglishPhonicsLoaded();

  for (const word of DIVERSE_ADULT_WORDS) {
    const res = analyzeEnglishWordPhonics(word);
    assert.ok(res, `Expected phonics analysis for "${word}"`);
    assert.equal(res.word, word);
    assert.equal(res.normalized, word.toLowerCase());
    assert.ok(res.syllables.length >= 1, `Expected >= 1 syllable for "${word}"`);
    assert.ok(res.ipa.startsWith('/') && res.ipa.endsWith('/'), `Expected slash-wrapped IPA for "${word}", got ${res.ipa}`);
    assert.ok(res.inlineRuby.length > 0, `Expected non-empty inlineRuby for "${word}"`);

    // Syllable text concatenation invariant
    const joinedSyllables = res.syllables.map((s) => s.text).join('');
    assert.equal(
      joinedSyllables,
      res.word,
      `Syllable concatenation mismatch for "${word}": "${joinedSyllables}" !== "${res.word}"`,
    );

    // Chunk grapheme concatenation invariant
    const joinedChunks = res.syllables.flatMap((s) => s.chunks).map((c) => c.grapheme).join('');
    assert.equal(
      joinedChunks,
      res.word,
      `Chunk concatenation mismatch for "${word}": "${joinedChunks}" !== "${res.word}"`,
    );

    // Every syllable has non-empty speakCue
    for (const syl of res.syllables) {
      assert.ok(syl.speakCue.length > 0, `Expected non-empty speakCue for syllable "${syl.text}" of "${word}"`);
    }

    // quizTarget slice invariant
    assert.ok(res.quizTarget, `Expected quizTarget for "${word}"`);
    assert.equal(
      res.word.slice(res.quizTarget.start, res.quizTarget.end).toLowerCase(),
      res.quizTarget.answer,
      `quizTarget slice mismatch for "${word}"`,
    );
  }
});

test('preserves original capitalization while normalizing lookup key', async () => {
  const res = await analyzeEnglishWordPhonicsAsync('Phenomenon');
  assert.ok(res);
  assert.equal(res.word, 'Phenomenon');
  assert.equal(res.normalized, 'phenomenon');
  assert.equal(res.syllables.map((s) => s.text).join(''), 'Phenomenon');
  assert.equal(res.syllables.flatMap((s) => s.chunks).map((c) => c.grapheme).join(''), 'Phenomenon');
  assert.equal(res.word.slice(res.quizTarget.start, res.quizTarget.end).toLowerCase(), res.quizTarget.answer);
});

test('detects silent letters accurately across classic English traps', async () => {
  await ensureEnglishPhonicsLoaded();

  const expectedSilent = [
    ['subtle', 'b'],
    ['debt', 'b'],
    ['doubt', 'b'],
    ['knight', 'k'],
    ['island', 's'],
    ['psychology', 'p'],
    ['paradigm', 'g'],
    ['phlegm', 'g'],
    ['rhythm', 'h'],
    ['mnemonic', 'm'],
    ['pneumonia', 'p'],
    ['walked', 'l'],
  ];

  for (const [word, letter] of expectedSilent) {
    const res = analyzeEnglishWordPhonics(word);
    assert.ok(res, `Missing analysis for ${word}`);
    assert.ok(
      res.tags.includes('silent_letter'),
      `Expected silent_letter tag for "${word}", got [${res.tags.join(', ')}]`,
    );
    const silentChunks = res.syllables
      .flatMap((s) => s.chunks)
      .filter((c) => c.kind === 'silent')
      .map((c) => c.grapheme.toLowerCase());
    assert.ok(
      silentChunks.includes(letter),
      `Expected silent "${letter}" in "${word}", got [${silentChunks.join(', ')}]`,
    );
    assert.equal(res.quizTarget?.answer, letter, `Expected quizTarget "${letter}" for "${word}"`);
    assert.equal(res.quizTarget?.hintIpa, '静音');
  }

  // Regular -ed past tense should NOT falsely flag `e` as silent letter in `walked`
  const walked = analyzeEnglishWordPhonics('walked');
  assert.ok(walked);
  assert.equal(
    walked.insights.some((i) => i.pattern === '静音 e'),
    false,
    'walked should not emit a noisy "静音 e" insight',
  );
});

test('detects special digraphs, high-frequency affixes, r-controlled vowels, and Magic E', async () => {
  await ensureEnglishPhonicsLoaded();

  const phenomenon = analyzeEnglishWordPhonics('phenomenon');
  assert.ok(phenomenon);
  assert.equal(phenomenon.source, 'dict');
  assert.ok(phenomenon.tags.includes('special_digraph'));
  assert.ok(phenomenon.tags.includes('multisyllable'));
  assert.ok(phenomenon.syllables.flatMap((s) => s.chunks).some((c) => c.grapheme === 'ph' && c.ipa === 'f'));

  const melancholy = analyzeEnglishWordPhonics('melancholy');
  assert.ok(melancholy);
  assert.ok(melancholy.tags.includes('special_digraph'));
  assert.ok(melancholy.syllables.flatMap((s) => s.chunks).some((c) => c.grapheme === 'ch' && c.ipa === 'k'));

  const conscientious = analyzeEnglishWordPhonics('conscientious');
  assert.ok(conscientious);
  assert.ok(conscientious.tags.includes('special_digraph'));
  assert.ok(conscientious.tags.includes('common_affix'));
  const conscChunks = conscientious.syllables.flatMap((s) => s.chunks);
  assert.ok(conscChunks.some((c) => c.grapheme === 'sc' && c.ipa === 'ʃ'));
  assert.ok(conscChunks.some((c) => c.grapheme === 'tious' && c.kind === 'affix'));

  const cautious = analyzeEnglishWordPhonics('cautious');
  assert.ok(cautious);
  assert.ok(cautious.tags.includes('common_affix'));
  assert.ok(cautious.syllables.flatMap((s) => s.chunks).some((c) => c.grapheme === 'tious' && c.kind === 'affix'));

  const architecture = analyzeEnglishWordPhonics('architecture');
  assert.ok(architecture);
  assert.ok(architecture.tags.includes('special_digraph'));
  assert.ok(architecture.tags.includes('common_affix'));
  assert.ok(architecture.tags.includes('r_controlled'));
  const archChunks = architecture.syllables.flatMap((s) => s.chunks);
  assert.ok(archChunks.some((c) => c.grapheme === 'ch' && c.ipa === 'k'));
  assert.ok(archChunks.some((c) => c.grapheme === 'ture' && c.kind === 'affix'));

  const make = analyzeEnglishWordPhonics('make');
  assert.ok(make);
  assert.ok(make.tags.includes('magic_e'));
});

test('supports morphological inflection derivation, hyphenated compounds, and heuristic OOV fallback', async () => {
  await ensureEnglishPhonicsLoaded();

  // Losslessly pruned regular inflection reconstructs accurately
  const walked = analyzeEnglishWordPhonics('walked');
  assert.ok(walked);
  assert.equal(walked.source, 'inflected');
  assert.equal(walked.ipa, '/wɔːkt/');

  // Unlisted regular inflection derived from dict base
  const ephemerally = analyzeEnglishWordPhonics('ephemerally');
  assert.ok(ephemerally);
  assert.equal(ephemerally.source, 'inflected');
  assert.equal(ephemerally.syllables.map((s) => s.text).join(''), 'ephemerally');

  // Hyphenated compound
  const compound = analyzeEnglishWordPhonics('self-evident');
  assert.ok(compound);
  assert.equal(compound.syllables.map((s) => s.text).join(''), 'self-evident');
  assert.equal(compound.syllables.flatMap((s) => s.chunks).map((c) => c.grapheme).join(''), 'self-evident');

  // Heuristic OOV fallback
  const oov = analyzeEnglishWordPhonics('zyzzx');
  assert.ok(oov);
  assert.equal(oov.source, 'heuristic');
  assert.equal(oov.syllables.map((s) => s.text).join(''), 'zyzzx');
});

test('isCommonEnglishWord and PHONICS_RULE_TAG_META work as expected', () => {
  assert.equal(isCommonEnglishWord('the'), true);
  assert.equal(isCommonEnglishWord('reading'), true);
  assert.equal(isCommonEnglishWord('walked'), true);
  assert.equal(isCommonEnglishWord('ephemeral'), false);
  assert.equal(isCommonEnglishWord('verisimilitude'), false);
  assert.equal(isCommonEnglishWord('conscientious'), false);

  for (const tag of Object.keys(PHONICS_RULE_TAG_META)) {
    const label = getPhonicsRuleTagLabel(tag);
    assert.ok(label.length > 0);
  }
});

test('buildEnglishPhonicsRuns preserves exact UTF-16 offsets and filters rare vs all cleanly', async () => {
  await ensureEnglishPhonicsLoaded();

  const text =
    '“I know a subtle phenomenon,” she thought — ephemeral & conscientious! 📖 中文测试: don’t miss self-evident architecture.';

  for (const density of ['rare', 'all']) {
    const runs = buildEnglishPhonicsRuns(text, density);
    assert.ok(runs && runs.length > 0);

    // Exact UTF-16 verbatim concatenation & contiguous offsets
    assert.equal(runs.map((r) => r.text).join(''), text);
    assert.equal(runs[0].start, 0);
    assert.equal(runs[runs.length - 1].end, text.length);
    for (let i = 0; i < runs.length; i += 1) {
      const r = runs[i];
      assert.equal(text.slice(r.start, r.end), r.text);
      if (i > 0) {
        assert.equal(runs[i - 1].end, r.start);
      }
    }
  }

  const rareRuns = buildEnglishPhonicsRuns(text, 'rare');
  const rareAnnotated = new Set(rareRuns.filter((r) => r.ruby).map((r) => r.word));
  // Adult/tricky words annotated in rare mode
  assert.ok(rareAnnotated.has('subtle'));
  assert.ok(rareAnnotated.has('phenomenon'));
  assert.ok(rareAnnotated.has('ephemeral'));
  assert.ok(rareAnnotated.has('conscientious'));
  assert.ok(rareAnnotated.has('architecture'));
  // Ultra-common sight words & 1-letter words kept clean in rare mode
  assert.equal(rareAnnotated.has('i'), false);
  assert.equal(rareAnnotated.has('a'), false);
  assert.equal(rareAnnotated.has('know'), false);
  assert.equal(rareAnnotated.has('she'), false);
  assert.equal(rareAnnotated.has('thought'), false);

  const allRuns = buildEnglishPhonicsRuns(text, 'all');
  const allAnnotated = new Set(allRuns.filter((r) => r.ruby).map((r) => r.word));
  assert.ok(allAnnotated.has('know'));
  assert.ok(allAnnotated.has('thought'));
  assert.ok(allAnnotated.has('she'));
  assert.ok(allAnnotated.has('subtle'));
  // Single-letter words skipped even in 'all' mode
  assert.equal(allAnnotated.has('i'), false);
  assert.equal(allAnnotated.has('a'), false);
});

test('sliceEnglishPhonicsRuns accurately slices arbitrary UTF-16 ranges including emoji & mid-word', async () => {
  await ensureEnglishPhonicsLoaded();

  const text = 'An ephemeral phenomenon — 📖 conscientious architecture!';
  const runs = buildEnglishPhonicsRuns(text, 'rare');
  assert.ok(runs);

  const testSlices = [
    [0, text.length],
    [0, 12],
    [3, 23],
    [5, 30], // mid-word start & right after emoji surrogate pair
    [26, 42], // inside emoji boundary and into conscientious
    [42, text.length],
    [10, 10], // empty slice
  ];

  for (const [start, end] of testSlices) {
    const sliced = sliceEnglishPhonicsRuns(runs, start, end);
    assert.equal(sliced.map((r) => r.text).join(''), text.slice(start, end));
    for (const run of sliced) {
      assert.equal(text.slice(run.start, run.end), run.text);
      assert.ok(run.start >= start && run.end <= end);
    }
  }
});

test('uses preferred US citation pronunciation for high-frequency heteronyms', async () => {
  await ensureEnglishPhonicsLoaded();

  assert.equal(analyzeEnglishWordPhonics('read')?.ipa, '/riːd/');
  assert.equal(analyzeEnglishWordPhonics('live')?.ipa, '/lɪv/');
  assert.equal(analyzeEnglishWordPhonics('lead')?.ipa, '/liːd/');
  assert.equal(analyzeEnglishWordPhonics('wind')?.ipa, '/wɪnd/');
  assert.equal(analyzeEnglishWordPhonics('wound')?.ipa, '/wuːnd/');
  assert.equal(analyzeEnglishWordPhonics('use')?.ipa, '/juːz/');
  assert.equal(analyzeEnglishWordPhonics('invalid')?.ipa, '/ɪnˈvæləd/');
  assert.equal(analyzeEnglishWordPhonics('decide')?.ipa, '/dɪˈsaɪd/');
  assert.equal(analyzeEnglishWordPhonics('decide')?.syllableSpelling, 'de·ˈcide');
});

test('resolveMonolingualEnglishVoice avoids Multilingual auto-detection voices for isolated English words', () => {
  assert.equal(resolveMonolingualEnglishVoice('en-US-AvaMultilingualNeural'), 'en-US-AriaNeural');
  assert.equal(resolveMonolingualEnglishVoice('zh-CN-XiaoxiaoNeural'), 'en-US-AriaNeural');
  assert.equal(resolveMonolingualEnglishVoice('en-US-AndrewMultilingualNeural'), 'en-US-GuyNeural');
  assert.equal(resolveMonolingualEnglishVoice('zh-CN-YunjianNeural'), 'en-US-GuyNeural');
  assert.equal(resolveMonolingualEnglishVoice('en-US-JennyNeural'), 'en-US-JennyNeural');
});

test('estimateSyllableEndFractions produces monotonic acoustic weights ending at 1', async () => {
  await ensureEnglishPhonicsLoaded();

  const phenomenon = analyzeEnglishWordPhonics('phenomenon');
  assert.ok(phenomenon);
  const fracs = estimateSyllableEndFractions(phenomenon.syllables);
  assert.equal(fracs.length, phenomenon.syllables.length);
  assert.equal(fracs[fracs.length - 1], 1);
  for (let i = 0; i < fracs.length; i += 1) {
    assert.ok(fracs[i] > 0 && fracs[i] <= 1);
    if (i > 0) assert.ok(fracs[i] > fracs[i - 1]);
  }
  // Primary stressed syllable `nom` should get a larger slice than unstressed schwa `e`
  const nomDur = fracs[1] - fracs[0];
  const eDur = fracs[2] - fracs[1];
  assert.ok(nomDur > eDur, `Expected stressed syllable (${nomDur}) > schwa syllable (${eDur})`);
});
