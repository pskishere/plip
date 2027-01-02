export interface TtsTextRange {
  start: number;
  end: number;
}

/**
 * Locates the exact currently spoken sentence range inside a displayed paragraph.
 * Prefers the exact UTF-16 offset produced by `buildChapterSentences` so duplicate
 * sentences within the same paragraph highlight the right occurrence.
 */
export function findTtsSentenceRange(
  blockText: string,
  sentenceText: string | null | undefined,
  startOffset?: number | null,
): TtsTextRange | null {
  if (!blockText) return null;
  const target = sentenceText?.trim();
  if (!target) {
    return { start: 0, end: blockText.length };
  }

  if (typeof startOffset === 'number' && startOffset >= 0 && startOffset < blockText.length) {
    if (blockText.slice(startOffset, startOffset + target.length) === target) {
      return { start: startOffset, end: startOffset + target.length };
    }
    const nearbyStart = Math.max(0, startOffset - 2);
    const nearbyIdx = blockText.indexOf(target, nearbyStart);
    if (nearbyIdx !== -1) {
      return { start: nearbyIdx, end: nearbyIdx + target.length };
    }
  }

  const exactIdx = blockText.indexOf(target);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + target.length };
  }

  // Fuzzy fallback if whitespace or script conversion shifts a character slightly.
  const compactTarget = target.slice(0, Math.min(14, target.length));
  const prefixIdx = blockText.indexOf(compactTarget);
  if (prefixIdx !== -1) {
    return {
      start: prefixIdx,
      end: Math.min(blockText.length, prefixIdx + target.length),
    };
  }

  return { start: 0, end: blockText.length };
}
