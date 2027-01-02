import type { ChapterData } from '../../types/book';

/**
 * Language-aware chapter reading time estimate in minutes
 * (CJK ~380 chars/min, Latin ~1,150 chars/min ≈ 210 wpm).
 */
export function estimateChapterReadingMinutes(chapter: ChapterData | undefined): number {
  if (!chapter || chapter.charCount <= 0) return 0;
  let cjk = 0;
  let total = 0;
  for (const block of chapter.blocks) {
    if (!('text' in block) || !block.text) continue;
    for (const ch of block.text) {
      if (ch >= '\u4e00' && ch <= '\u9fff') cjk++;
      total++;
      if (total >= 600) break;
    }
    if (total >= 600) break;
  }
  const cjkRatio = total > 0 ? cjk / total : 0.5;
  const charsPerMin = cjkRatio * 380 + (1 - cjkRatio) * 1150;
  return chapter.charCount / Math.max(300, charsPerMin);
}
