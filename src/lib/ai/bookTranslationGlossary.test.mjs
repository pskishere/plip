import assert from 'node:assert/strict';
import test from 'node:test';
import { protectGlossaryTerms } from './glossaryGuard.ts';

test('glossary terms survive offline engines EN->ZH without stray spaces', () => {
  const g = [
    { source: ' Ye Wenjie ', target: ' 叶文洁 ' },
    { source: 'Red Coast', target: '红岸' },
  ];
  const { texts, restore } = protectGlossaryTerms(['Ye Wenjie went to Red Coast.'], g);
  assert.ok(!texts[0].includes('Ye Wenjie'));
  assert.equal(texts[0], 'PLIPX0X went to PLIPX1X.');
  const fake = texts.map(t => t.replace('went to', '去了').replace('.', '。'));
  assert.equal(restore(fake)[0], '叶文洁去了红岸。');
});

test('glossary terms survive offline engines ZH->EN preserving English word spacing', () => {
  const g = [
    { source: '叶文洁', target: 'Ye Wenjie' },
    { source: '红岸', target: 'Red Coast' },
  ];
  const { texts, restore } = protectGlossaryTerms(['叶文洁去了红岸。'], g);
  assert.equal(texts[0], 'PLIPX0X 去了 PLIPX1X。');
  const fake = ['PLIPX0X went to PLIPX1X.'];
  assert.equal(restore(fake)[0], 'Ye Wenjie went to Red Coast.');
});

test('glossary restore handles punctuation and comma adjacency cleanly', () => {
  const g = [
    { source: '叶文洁', target: 'Ye Wenjie' },
    { source: '红岸', target: 'Red Coast' },
  ];
  const { restore } = protectGlossaryTerms(['在红岸，叶文洁笑了。'], g);
  assert.equal(restore(['At PLIPX1X, PLIPX0X smiled.'])[0], 'At Red Coast, Ye Wenjie smiled.');
});

test('no glossary is a no-op', () => {
  const { texts, restore } = protectGlossaryTerms(['hi'], []);
  assert.deepEqual(restore(texts), ['hi']);
});
