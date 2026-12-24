import type { RagSearchResult } from '../../types/book';

type Hit = Pick<RagSearchResult, 'blockStart' | 'content' | 'snippet' | 'matchedTerms' | 'source' | 'matchMode'>;

// Reader selections and DOM Range offsets both use UTF-16 code units.
function textWindow(text: string, at: number, limit: number) {
  let start = Math.max(0, Math.min(at - Math.floor(limit / 4), text.length - limit));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  let end = Math.min(text.length, start + limit);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return { start, text: text.slice(start, end) };
}

function matchPosition(text: string, query: string, terms: string[], snippet: string) {
  const needles = [query, ...terms.slice().sort((a, b) => b.length - a.length), snippet.replace(/^…|…$/g, '')];
  for (const needle of needles) {
    if (!needle) continue;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(escaped, 'iu').exec(text);
    if (match) return match.index;
  }
  return 0;
}

/** Resolve an indexed chunk against its original blocks, including split or overlapping chunks. */
export function locateRagSource(hit: Hit, texts: readonly string[], query = ''): RagSearchResult['source'] {
  const stored = hit.source;
  if (stored) {
    const text = texts[stored.blockIndex - hit.blockStart];
    if (stored.quote && text?.slice(stored.startOffset, stored.startOffset + stored.quote.length) === stored.quote) {
      return stored;
    }
    if (!stored.quote) return undefined;
    let relocated: typeof stored | undefined;
    for (const [i, block] of texts.entries()) {
      const offset = block.indexOf(stored.quote);
      if (offset < 0) continue;
      // A repeated passage is ambiguous after an edit. Don't attach the note to a guess.
      if (relocated || block.indexOf(stored.quote, offset + 1) >= 0) return undefined;
      relocated = { ...stored, blockIndex: hit.blockStart + i, startOffset: offset };
    }
    return relocated;
  }

  const chunk = hit.content.trim();
  if (!chunk) return undefined;
  // Direct chapter excerpts preserve the original whitespace between paragraphs.
  const pieces = hit.matchMode === 'excerpt' ? texts : texts.map(text => text.trim());
  const start = pieces.filter(Boolean).join('\n').indexOf(chunk);
  if (start < 0) return undefined;
  const position = start + matchPosition(chunk, query, hit.matchedTerms, hit.snippet);
  let cursor = 0;
  for (const [i, piece] of pieces.entries()) {
    if (!piece) continue;
    const end = cursor + piece.length;
    if (position >= cursor && position < end) {
      const left = Math.max(0, start - cursor);
      const right = Math.min(piece.length, start + chunk.length - cursor);
      const excerpt = textWindow(piece.slice(left, right), position - cursor - left, 220);
      return {
        blockIndex: hit.blockStart + i,
        startOffset: texts[i].indexOf(piece) + left + excerpt.start,
        quote: excerpt.text,
      };
    }
    cursor = end + 1;
  }
  return undefined;
}

export function ragModelPassage(hit: Pick<RagSearchResult, 'content' | 'source' | 'snippet'>, limit: number) {
  const at = hit.content.indexOf(hit.source?.quote || hit.snippet.replace(/^…|…$/g, ''));
  return textWindow(hit.content, Math.max(0, at), limit).text;
}
