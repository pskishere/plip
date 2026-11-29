import assert from 'node:assert/strict';
import test from 'node:test';
import { locateRagSource, ragModelPassage } from './ragEvidence.ts';

function hit(content, extra = {}) {
  return { content, blockStart: 12, snippet: '', matchedTerms: [], matchMode: 'bm25', ...extra };
}

test('retrieves the late match and maps it back to an exact reader selection', () => {
  const paragraph = '  ' + '潮汐观测。'.repeat(190) + '实测读数为七九二。' + '记录结束。'.repeat(20);
  const texts = ['南岸档案', '', paragraph];
  const chunk = hit(texts.filter(Boolean).map(s => s.trim()).join('\n'));
  const source = locateRagSource(chunk, texts, '实测读数');
  assert.equal(source.blockIndex, 14);
  assert.ok(source.startOffset > 650);
  assert.equal(paragraph.slice(source.startOffset, source.startOffset + source.quote.length), source.quote);
  assert.match(source.quote, /七九二/);
  assert.match(ragModelPassage({ ...chunk, source }, 650), /实测读数为七九二/);
});

test('split chunk stays within the original text and preserves UTF-16 offsets', () => {
  const chunkText = '🌊'.repeat(83) + 'a[b].*' + '🌊'.repeat(120);
  const paragraph = '  前段。' + chunkText + '段末。  ';
  const source = locateRagSource(hit(chunkText), [paragraph], 'A[B].*');
  assert.ok(source.quote.isWellFormed());
  assert.ok(source.quote.includes('a[b].*'));
  assert.equal(paragraph.slice(source.startOffset, source.startOffset + source.quote.length), source.quote);
  assert.ok(chunkText.includes(source.quote));
});

test('relocates a unique quote after an edit and declines deleted or ambiguous quotes', () => {
  const source = { blockIndex: 12, startOffset: 0, quote: '旧航标' };
  const chunk = hit('旧航标', { source });
  assert.equal(locateRagSource(chunk, ['旧航标原址']), source);
  assert.deepEqual(locateRagSource(chunk, ['', '新段。旧航标。']), { ...source, blockIndex: 13, startOffset: 3 });
  assert.equal(locateRagSource(chunk, ['新段。旧航标。旧航标。']), undefined);
  assert.equal(locateRagSource(chunk, ['已经删除。']), undefined);
  assert.equal(locateRagSource(hit('内容已修改'), ['原文']), undefined);
});

test('recovers older excerpts with original inter-paragraph whitespace and no saved offsets', () => {
  const texts = ['  Preface.  ', '', '  Result. 42.'];
  const chunk = hit(texts.filter(Boolean).join('\n'), { matchMode: 'excerpt', matchedTerms: ['result'] });
  const source = locateRagSource(chunk, texts);
  assert.equal(source.blockIndex, 14);
  assert.match(source.quote, /Result\. 42\./);
  assert.equal(texts[2].slice(source.startOffset, source.startOffset + source.quote.length), source.quote);
});
