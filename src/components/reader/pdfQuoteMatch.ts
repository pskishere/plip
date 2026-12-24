import type { ChapterData } from '../../types/book';
import { pdfPositionForPage } from './pdfPageLocations';

export function normalizePdfQuoteForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export interface PdfQuoteLocation {
  chapterIndex: number;
  blockIndex: number;
  startOffset: number;
  endOffset: number;
  fullBlockText: string;
}

export function findQuoteLocationInChapters(
  allChapters: readonly ChapterData[],
  pageCount: number,
  page: number,
  rawQuote: string,
): PdfQuoteLocation {
  const fallbackPos = pdfPositionForPage(allChapters, pageCount, page) ?? { chapterIndex: 0, blockIndex: 0 };
  const needle = normalizePdfQuoteForMatch(rawQuote);
  if (!needle) {
    const fallbackChapter = allChapters[fallbackPos.chapterIndex];
    const fallbackBlock = fallbackChapter?.blocks[fallbackPos.blockIndex];
    const fullText = fallbackBlock && 'text' in fallbackBlock ? fallbackBlock.text : rawQuote;
    return {
      chapterIndex: fallbackPos.chapterIndex,
      blockIndex: fallbackPos.blockIndex,
      startOffset: 0,
      endOffset: Math.min(fullText.length, rawQuote.length),
      fullBlockText: fullText,
    };
  }

  const candidateChapters = [
    fallbackPos.chapterIndex,
    fallbackPos.chapterIndex - 1,
    fallbackPos.chapterIndex + 1,
  ].filter((idx) => idx >= 0 && idx < allChapters.length);

  const probe = needle.slice(0, Math.min(needle.length, 40));
  for (const chIdx of candidateChapters) {
    const chapter = allChapters[chIdx];
    const startIdx = chIdx === fallbackPos.chapterIndex ? fallbackPos.blockIndex : 0;
    const order: number[] = [];
    for (let i = startIdx; i < chapter.blocks.length; i++) order.push(i);
    for (let i = startIdx - 1; i >= 0; i--) order.push(i);

    for (const bIdx of order) {
      const block = chapter.blocks[bIdx];
      if (!('text' in block) || !block.text) continue;
      const lower = block.text.toLowerCase();
      let pos = lower.indexOf(needle);
      const matchLen = rawQuote.length;
      if (pos < 0) {
        pos = lower.indexOf(probe);
        if (pos < 0) {
          const compactNeedle = probe.replace(/\s+/g, '');
          if (compactNeedle.length >= 6) {
            const compactBlock = lower.replace(/\s+/g, '');
            const compactPos = compactBlock.indexOf(compactNeedle);
            if (compactPos >= 0) {
              // Map compact index back to original string index.
              let seen = 0;
              let origStart = 0;
              for (let k = 0; k < block.text.length; k++) {
                if (!/\s/.test(block.text[k])) {
                  if (seen === compactPos) { origStart = k; break; }
                  seen++;
                }
              }
              pos = origStart;
            }
          }
        }
      }
      if (pos >= 0) {
        return {
          chapterIndex: chIdx,
          blockIndex: bIdx,
          startOffset: pos,
          endOffset: Math.min(block.text.length, pos + Math.max(1, matchLen)),
          fullBlockText: block.text,
        };
      }
    }
  }

  const fallbackChapter = allChapters[fallbackPos.chapterIndex];
  const fallbackBlock = fallbackChapter?.blocks[fallbackPos.blockIndex];
  const fullText = fallbackBlock && 'text' in fallbackBlock ? fallbackBlock.text : rawQuote;
  return {
    chapterIndex: fallbackPos.chapterIndex,
    blockIndex: fallbackPos.blockIndex,
    startOffset: 0,
    endOffset: Math.min(fullText.length, rawQuote.length),
    fullBlockText: fullText,
  };
}
