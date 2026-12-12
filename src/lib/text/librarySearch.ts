import type { ChapterData } from '../../types/book';

export function foldSearchText(value: string): string {
  return value.toLowerCase().replaceAll('ς', 'σ');
}

export interface SearchRange {
  start: number;
  end: number;
}

export function* findSearchRanges(text: string, foldedQuery: string): Generator<SearchRange> {
  if (!foldedQuery) return;
  const foldedText = foldSearchText(text);
  let foldedOffset = 0;
  let offset = 0;

  for (let index = foldedText.indexOf(foldedQuery); index >= 0; index = foldedText.indexOf(foldedQuery, foldedOffset)) {
    // Keep the UTF-16 position in the original text, even when lowercasing expands a character.
    while (offset < text.length) {
      const character = String.fromCodePoint(text.codePointAt(offset)!);
      const nextFoldedOffset = foldedOffset + character.toLowerCase().length;
      if (nextFoldedOffset > index) break;
      foldedOffset = nextFoldedOffset;
      offset += character.length;
    }
    const start = offset;
    while (foldedOffset < index + foldedQuery.length && offset < text.length) {
      const character = String.fromCodePoint(text.codePointAt(offset)!);
      foldedOffset += character.toLowerCase().length;
      offset += character.length;
    }
    yield { start, end: offset };
  }
}

function getExcerpt(text: string, { start, end }: SearchRange) {
  // A Unicode character occupies at most two UTF-16 units, so these windows cover the context.
  const before = Array.from(text.slice(Math.max(0, start - 48), start)).slice(-24).join('');
  const after = Array.from(text.slice(end, end + 96)).slice(0, 48).join('');
  return {
    before: (before.length < start ? '…' : '') + before,
    match: text.slice(start, end),
    after: after + (end + after.length < text.length ? '…' : ''),
  };
}

export function findSearchMatch(text: string, foldedQuery: string) {
  for (const range of findSearchRanges(text, foldedQuery)) {
    const { before, match, after } = getExcerpt(text, range);
    return { textOffset: range.start, snippet: before + match + after };
  }
  return undefined;
}

interface BookSearchHit {
  chapterIndex: number;
  chapterTitle: string;
  blockIndex: number;
  textOffset: number;
  before: string;
  match: string;
  after: string;
}

export function searchBookText(chapters: ChapterData[], input: string, limit: number): BookSearchHit[] {
  const query = foldSearchText(input.trim());
  if (!query || limit < 1) return [];
  const hits: BookSearchHit[] = [];
  for (const chapter of chapters) {
    for (const [blockIndex, block] of chapter.blocks.entries()) {
      if (!('text' in block)) continue;
      for (const range of findSearchRanges(block.text, query)) {
        hits.push({
          chapterIndex: chapter.index,
          chapterTitle: chapter.title,
          blockIndex,
          textOffset: range.start,
          ...getExcerpt(block.text, range),
        });
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}
