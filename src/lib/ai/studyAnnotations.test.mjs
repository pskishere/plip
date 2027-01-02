import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStudyParagraphPayload,
  buildStudySystemPrompt,
  createIncrementalStudyParser,
  parseStudyAnalysisJson,
} from './studyAnnotations.ts';

const sampleParagraphs = [
  {
    index: 4,
    text: 'Before the dawn broke, the weary traveler crossed the bridge. He had never seen such luminous mist.',
  },
  {
    index: 5,
    text: 'In the distance, an ancient bell tolled softly across the valley.',
  },
];

test('buildStudyParagraphPayload tags sentences when grammar is enabled and resolves sentence index s', () => {
  const { payload, sentencesByBatchPos } = buildStudyParagraphPayload(sampleParagraphs, true);
  assert.ok(payload.includes('<p id="0"><s id="0">Before the dawn broke, the weary traveler crossed the bridge.</s>'));
  assert.ok(payload.includes('<s id="1">He had never seen such luminous mist.</s></p>'));
  assert.equal(sentencesByBatchPos[0].length, 2);

  const raw = JSON.stringify([
    {
      id: 0,
      difficultWords: [{ term: 'luminous', translation: '微光的' }],
      keywords: [],
      grammar: [
        {
          s: 1,
          pattern: '过去完成时',
          structure: '主语(Subject) + had never + 过去分词(Past Participle)',
          explanation: '表示在过去某个时间点之前从未发生过的经历。',
        },
      ],
    },
  ]);

  const parsed = parseStudyAnalysisJson(raw, sampleParagraphs, { words: true, keywords: true, grammar: true }, sentencesByBatchPos);
  assert.equal(parsed[4].difficultWords[0].term, 'luminous');
  assert.equal(parsed[4].difficultWords[0].meaning, '微光的');
  assert.equal(parsed[4].grammar.length, 1);
  assert.equal(parsed[4].grammar[0].sentence, 'He had never seen such luminous mist.');
});

test('buildStudySystemPrompt omits redundant phonetic field for English and preserves no-abbreviation grammar rule', () => {
  const enPrompt = buildStudySystemPrompt({
    explanationLanguage: '简体中文',
    isEnglishText: true,
    features: { words: true, keywords: true, grammar: true },
  });
  assert.ok(!enPrompt.includes('"phonetic"'));
  assert.ok(enPrompt.includes('integer "s" matching <s id="K">'));
  assert.ok(enPrompt.includes('NEVER use abbreviations'));

  const jaPrompt = buildStudySystemPrompt({
    explanationLanguage: '简体中文',
    isEnglishText: false,
    isChineseText: false,
    features: { words: true, keywords: false, grammar: false },
  });
  assert.ok(jaPrompt.includes('"phonetic":"IPA/reading"'));
});

test('createIncrementalStudyParser emits paragraphs progressively as each JSON object closes', () => {
  const { sentencesByBatchPos } = buildStudyParagraphPayload(sampleParagraphs, true);
  const parser = createIncrementalStudyParser({
    paragraphs: sampleParagraphs,
    requestedFeatures: { words: true, keywords: true, grammar: true },
    sentencesByBatchPos,
  });

  const chunks = [
    '<thi',
    'nk>drafting [0] and {x}</thi',
    'nk>\n```json\n[\n  {"id":0,"difficultWords":[{"term":"weary","translation":"疲惫的"}],',
    '"grammar":[{"s":0,"pattern":"时间状语从句","explanation":"Before 引导时间状语从句。"}]},',
    '\n  {"id":1,"difficultWords":[{"term":"tolled","translation":"缓缓敲响"}],"keywords":[{"term":"ancient bell","explanation":"意象核心"}]}',
    '\n]\n```',
  ];

  const hitsByStep = chunks.map((chunk) => parser.push(chunk));
  // Paragraph 0 (index 4) must emit as soon as chunk 3 closes its object, before paragraph 1 even arrives.
  assert.equal(hitsByStep[0].length, 0);
  assert.equal(hitsByStep[1].length, 0);
  assert.equal(hitsByStep[2].length, 0);
  assert.equal(hitsByStep[3].length, 1);
  assert.equal(hitsByStep[3][0].index, 4);
  assert.equal(hitsByStep[3][0].annotation.difficultWords[0].term, 'weary');
  assert.equal(
    hitsByStep[3][0].annotation.grammar[0].sentence,
    'Before the dawn broke, the weary traveler crossed the bridge.',
  );

  assert.equal(hitsByStep[4].length, 1);
  assert.equal(hitsByStep[4][0].index, 5);
  assert.equal(hitsByStep[4][0].annotation.difficultWords[0].term, 'tolled');
  assert.equal(hitsByStep[5].length, 0);
});

test('createIncrementalStudyParser handles wrapper objects and single paragraph objects without emitting nested word items', () => {
  const wrapperParser = createIncrementalStudyParser({
    paragraphs: sampleParagraphs,
    requestedFeatures: { words: true, keywords: false, grammar: false },
  });
  const wrapperStream = '{"items":[{"id":0,"difficultWords":[{"term":"weary","translation":"疲惫的"}]},{"id":1,"difficultWords":[{"term":"tolled","translation":"敲响"}]}]}';
  const emitted = [];
  for (let i = 0; i < wrapperStream.length; i += 7) {
    emitted.push(...wrapperParser.push(wrapperStream.slice(i, i + 7)));
  }
  assert.deepEqual(emitted.map((h) => h.index), [4, 5]);

  const singleParser = createIncrementalStudyParser({
    paragraphs: [sampleParagraphs[0]],
    requestedFeatures: { words: true, keywords: false, grammar: false },
  });
  const singleStream = '{"id":0,"difficultWords":[{"term":"weary","translation":"疲惫的"},{"term":"luminous","translation":"微光的"}]}';
  const singleEmitted = [];
  for (let i = 0; i < singleStream.length; i += 5) {
    singleEmitted.push(...singleParser.push(singleStream.slice(i, i + 5)));
  }
  assert.equal(singleEmitted.length, 1);
  assert.equal(singleEmitted[0].index, 4);
  assert.equal(singleEmitted[0].annotation.difficultWords.length, 2);
});

test('createIncrementalStudyParser salvages completed paragraphs from truncated stream and preserves legacy sentence fallback', () => {
  const parser = createIncrementalStudyParser({
    paragraphs: sampleParagraphs,
    requestedFeatures: { words: true, keywords: false, grammar: true },
  });
  const truncated =
    '[{"id":0,"difficultWords":[{"term":"weary","translation":"疲惫的"}],"grammar":[{"sentence":"He had never seen such luminous mist.","pattern":"过去完成时","explanation":"强调此前从未见过。"}]},{"id":1,"difficultWords":[{"term":"tolled","trans';
  const hits = parser.push(truncated);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].index, 4);
  assert.equal(hits[0].annotation.grammar[0].sentence, 'He had never seen such luminous mist.');
});
