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

const FNV32_OFFSET_A = 0x811c9dc5;
const FNV32_OFFSET_B = 0x9e3779b9;
const FNV32_PRIME_A = 0x01000193;
const FNV32_PRIME_B = 0x85ebca6b;

/**
 * Fast, synchronous, platform-agnostic 64-bit dual-lane FNV-1a content hash
 * returning a deterministic 16-character lowercase hex digest in Node, Browser, and Tauri.
 */
export function computeEvidenceContentHash(text: string): string {
  let h1 = FNV32_OFFSET_A;
  let h2 = FNV32_OFFSET_B;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const lo = code & 0xff;
    const hi = (code >>> 8) & 0xff;

    h1 ^= lo;
    h1 = Math.imul(h1, FNV32_PRIME_A);
    h1 ^= hi;
    h1 = Math.imul(h1, FNV32_PRIME_A);

    h2 ^= hi;
    h2 = Math.imul(h2, FNV32_PRIME_B);
    h2 ^= lo;
    h2 = Math.imul(h2, FNV32_PRIME_B);
  }
  // Final avalanche mix for strong bit dispersion across all 64 bits
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 13;
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function normalizeForQuoteVerification(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u00AD/g, '')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\uFF02]/g, '"')
    .replace(/[\s\u00A0\u3000]+/g, ' ')
    .trim();
}

/**
 * Conservatively verifies whether an exact quote appears inside a passage,
 * normalizing only Unicode NFC form, runs of whitespace, soft hyphens, and
 * smart/straight quote variants.
 */
export function verifyQuoteInPassage(passage: string, quote: string): boolean {
  const normalizedQuote = normalizeForQuoteVerification(quote);
  if (!normalizedQuote) return false;
  const normalizedPassage = normalizeForQuoteVerification(passage);
  if (!normalizedPassage) return false;
  return normalizedPassage.includes(normalizedQuote);
}
