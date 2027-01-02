import { create, insertMultiple, search } from '@orama/orama';
import type { AnyOrama, Results, Tokenizer } from '@orama/orama';
import type {
  BookMeta,
  ChapterData,
  RagBookStatus,
  RagIndexStats,
  RagSearchResult,
} from '../../types/book';
import { getAllBooks, getAllChaptersForBook } from '../../core/plugins/hostSdkCore';
import { computeEvidenceContentHash } from './ragEvidence';

const TARGET_CHUNK_CHARS = 420;
const MAX_CHUNK_CHARS = 680;
const MIN_CHUNK_CHARS = 80;
const GIANT_CHUNK_SPLIT_THRESHOLD = MAX_CHUNK_CHARS * 2;
const SENTENCE_OVERLAP_CHARS = 45;
const MAX_QUERY_TERMS = 36;
const RRF_K = 60;
const MIN_VECTOR_SIMILARITY = 0.12;
const TOKEN_SENTINEL = '\u001f';

const SENTENCE_BOUNDARIES = new Set(['。', '！', '？', '.', '!', '?', '\n', '；', ';']);

// Chinese 2-gram stopwords aligned with `src-tauri/src/rag.rs`.
const ZH_STOPWORDS = new Set([
  '我们', '你们', '他们', '自己', '什么', '怎么', '为什么', '一个', '没有',
  '不是', '就是', '这个', '那个', '这些', '那些', '但是', '可是', '因为',
  '所以', '如果', '虽然', '已经', '可以', '应该', '可能', '觉得', '知道',
  '时候', '地方', '这样', '那样', '现在', '以后', '以前', '还是', '或者',
  '而且', '并且', '以及', '一切', '有些', '一种', '一样', '非常', '开始',
  '其实', '不过', '只是', '一直', '一起', '出来', '起来', '下去', '过来',
]);

// Conservative Japanese grammatical multi-kana stopwords (never drops content nouns/katakana).
const JA_STOPWORDS = new Set([
  'です', 'ます', 'した', 'して', 'する', 'ある', 'いる', 'こと', 'これ',
  'それ', 'あれ', 'ため', 'から', 'まで', 'ない', 'など', 'ので', 'のに',
  'という', 'について', 'ました', 'ません', 'でした',
]);

// English stopwords aligned with `src-tauri/src/rag.rs` plus common 2-char function words
// (technical 2-letter tokens like `ai`, `ml`, `db`, `go`, `io`, `os`, `ui`, `ux` are kept).
const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'were', 'they',
  'their', 'about', 'would', 'there', 'which', 'could', 'into', 'your', 'what',
  'when', 'where', 'been', 'will', 'more', 'some', 'than', 'then', 'them',
  'of', 'to', 'in', 'is', 'it', 'on', 'at', 'by', 'an', 'be', 'are', 'was', 'not',
]);

export type WebRagBookInput = Pick<BookMeta, 'id' | 'title'> & {
  isPrivate?: boolean;
  totalChapters?: number;
  totalChars?: number;
  addedAt?: number;
  fileSize?: number;
  updatedAt?: number | null;
  chapterCount?: number;
  wordCount?: number;
};

export type WebRagChapterInput = Pick<ChapterData, 'index' | 'title' | 'blocks'>;

export interface WebRagChunk {
  chunkId: string;
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  blockStart: number;
  blockEnd: number;
  content: string;
  contentHash: string;
  charCount: number;
  searchTokens: string;
  chapterTitleTokens: string;
  bookTitleTokens: string;
}

export interface WebRagChunkEmbeddingInput {
  chunkId: string;
  embedding: ReadonlyArray<number> | Float32Array;
  embeddingModel?: string | null;
}

export interface WebRagSearchOptions {
  query: string;
  bookIds?: ReadonlyArray<string>;
  topK?: number;
  allowPrivateBooks?: boolean;
  queryEmbedding?: ReadonlyArray<number> | Float32Array | null;
  embeddingModel?: string | null;
  signal?: AbortSignal;
}

export interface WebRagIndexManagerOptions {
  loadBooks: () => Promise<ReadonlyArray<WebRagBookInput>> | ReadonlyArray<WebRagBookInput>;
  loadChapters: (bookId: string) => Promise<ReadonlyArray<WebRagChapterInput>> | ReadonlyArray<WebRagChapterInput>;
  loadChunkEmbeddings?: (
    bookId: string,
    chunks: ReadonlyArray<WebRagChunk>,
  ) => Promise<ReadonlyArray<WebRagChunkEmbeddingInput>> | ReadonlyArray<WebRagChunkEmbeddingInput>;
}

export interface WebRagIndexManager {
  search(options: WebRagSearchOptions): Promise<RagSearchResult[]>;
  indexBook(bookId: string, options?: { allowPrivateBooks?: boolean; signal?: AbortSignal }): Promise<number>;
  indexAllBooks(
    onlyMissing?: boolean,
    options?: { allowPrivateBooks?: boolean; signal?: AbortSignal },
  ): Promise<RagIndexStats>;
  getStats(books?: ReadonlyArray<WebRagBookInput>): RagIndexStats;
  setChunkEmbeddings(entries: ReadonlyArray<WebRagChunkEmbeddingInput>): number;
  hasStoredVectors(bookIds?: ReadonlyArray<string>): boolean;
  invalidateBook(bookId: string): void;
  clear(): void;
}

function isHanCharCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0xf900 && code <= 0xfaff)
  );
}

function isHiraganaCharCode(code: number): boolean {
  return code >= 0x3040 && code <= 0x309f;
}

function isKatakanaCharCode(code: number): boolean {
  // Katakana letters (U+30A1..U+30FA, U+30FD..U+30FF).
  // Double hyphen (U+30A0) and middle dot (U+30FB) act as word separators;
  // prolonged sound mark `ー` (U+30FC) is handled contextually inside active kana runs.
  return (code >= 0x30a1 && code <= 0x30fa) || (code >= 0x30fd && code <= 0x30ff);
}

function isProlongedSoundMark(code: number): boolean {
  return code === 0x30fc;
}

/**
 * Normalizes ASCII or fullwidth Latin/digit character codes to lowercase ASCII.
 * Returns -1 for any non-alphanumeric character.
 */
function toLowerAsciiAlnumCode(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code; // 0-9
  if (code >= 0x61 && code <= 0x7a) return code; // a-z
  if (code >= 0x41 && code <= 0x5a) return code + 32; // A-Z -> a-z
  if (code >= 0xff10 && code <= 0xff19) return code - 0xff10 + 0x30; // ０-９
  if (code >= 0xff21 && code <= 0xff3a) return code - 0xff21 + 0x61; // Ａ-Ｚ
  if (code >= 0xff41 && code <= 0xff5a) return code - 0xff41 + 0x61; // ａ-ｚ
  return -1;
}

function isPureAsciiAlnum(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isLower = code >= 0x61 && code <= 0x7a;
    const isUpper = code >= 0x41 && code <= 0x5a;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

function foldForMatch(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ascii = toLowerAsciiAlnumCode(code);
    if (ascii >= 0) {
      out += String.fromCharCode(ascii);
    } else if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32);
    } else {
      out += text[i]!;
    }
  }
  return out.toLowerCase();
}

function extractTokenStream(text: string, filterStopwords: boolean): string[] {
  const tokens: string[] = [];
  let hanRun = '';
  let hiraganaRun = '';
  let katakanaRun = '';
  let asciiRun = '';

  const flushHan = () => {
    const n = hanRun.length;
    if (n === 0) return;
    if (n === 1) {
      tokens.push(hanRun);
    } else {
      for (let i = 0; i < n - 1; i += 1) {
        const gram = hanRun.slice(i, i + 2);
        if (!filterStopwords || !ZH_STOPWORDS.has(gram)) {
          tokens.push(gram);
        }
      }
      if (n >= 3) {
        for (let i = 0; i < n - 2; i += 1) {
          const gram = hanRun.slice(i, i + 3);
          if (!filterStopwords || !ZH_STOPWORDS.has(gram)) {
            tokens.push(gram);
          }
        }
      }
    }
    hanRun = '';
  };

  const emitKanaRun = (run: string) => {
    const n = run.length;
    if (n < 2) return;
    for (let i = 0; i < n - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!filterStopwords || !JA_STOPWORDS.has(gram)) {
        tokens.push(gram);
      }
    }
    if (n >= 3 && n <= 24 && (!filterStopwords || !JA_STOPWORDS.has(run))) {
      tokens.push(run);
    }
  };

  const flushHiragana = () => {
    if (hiraganaRun.length > 0) {
      emitKanaRun(hiraganaRun);
      hiraganaRun = '';
    }
  };

  const flushKatakana = () => {
    if (katakanaRun.length > 0) {
      emitKanaRun(katakanaRun);
      katakanaRun = '';
    }
  };

  const flushAscii = () => {
    if (asciiRun.length >= 2) {
      if (!filterStopwords || !EN_STOPWORDS.has(asciiRun)) {
        tokens.push(asciiRun);
      }
    }
    asciiRun = '';
  };

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isHanCharCode(code)) {
      flushHiragana();
      flushKatakana();
      flushAscii();
      hanRun += text[i]!;
    } else if (isHiraganaCharCode(code)) {
      flushHan();
      flushKatakana();
      flushAscii();
      hiraganaRun += text[i]!;
    } else if (isKatakanaCharCode(code)) {
      flushHan();
      flushHiragana();
      flushAscii();
      katakanaRun += text[i]!;
    } else if (isProlongedSoundMark(code)) {
      flushHan();
      flushAscii();
      if (hiraganaRun.length > 0) {
        hiraganaRun += text[i]!;
      } else {
        flushHiragana();
        katakanaRun += text[i]!;
      }
    } else {
      const asciiCode = toLowerAsciiAlnumCode(code);
      if (asciiCode >= 0) {
        flushHan();
        flushHiragana();
        flushKatakana();
        asciiRun += String.fromCharCode(asciiCode);
      } else {
        flushHan();
        flushHiragana();
        flushKatakana();
        flushAscii();
      }
    }
  }
  flushHan();
  flushHiragana();
  flushKatakana();
  flushAscii();

  return tokens;
}

/**
 * Pre-tokenizes Chinese (Han 2-gram + 3-gram + isolated 1-char fallback),
 * Japanese (Hiragana/Katakana 2-gram + contiguous run), and English/ASCII
 * alphanumeric (>= 2 chars) text into a space-delimited token string for Orama BM25.
 */
export function tokenizeForOrama(text: string): string {
  if (!text) return '';
  const stream = extractTokenStream(text, true);
  if (stream.length === 0) return '';
  const unique = new Set<string>();
  const ordered: string[] = [];
  for (const token of stream) {
    if (!unique.has(token)) {
      unique.add(token);
      ordered.push(token);
    }
  }
  return ordered.join(' ');
}

/**
 * Deterministically extracts prioritized unique search terms from a user query.
 * Longer concepts (3-grams, full kana runs, longer English words) are ordered ahead
 * of shorter bigrams so capping and `matchedTerms` remain 100% reproducible.
 */
export function extractWebRagQueryTerms(query: string): string[] {
  const clean = query.trim();
  if (!clean) return [];

  let stream = extractTokenStream(clean, true);
  if (stream.length === 0) {
    stream = extractTokenStream(clean, false);
  }
  if (stream.length === 0) return [];

  const counts = new Map<string, number>();
  for (const token of stream) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  const ranked = Array.from(counts.entries()).map(([term, freq]) => ({
    term,
    lenPriority: Math.min(term.length, 6),
    freq,
  }));

  ranked.sort((a, b) => {
    if (b.lenPriority !== a.lenPriority) return b.lenPriority - a.lenPriority;
    if (b.freq !== a.freq) return b.freq - a.freq;
    return a.term < b.term ? -1 : a.term > b.term ? 1 : 0;
  });

  return ranked.slice(0, MAX_QUERY_TERMS).map((item) => item.term);
}

/**
 * Groups chapter text blocks into overlapping coherent chunks (~420 target chars,
 * ~680 max chars, ~80 min chars, 1-block overlap when grouping multiple blocks,
 * and sentence-boundary splitting for oversized paragraphs), matching `src-tauri/src/rag.rs`.
 */
export function buildWebRagChunksForChapter(
  bookId: string,
  bookTitle: string,
  chapter: WebRagChapterInput,
  startSeq = 0,
): WebRagChunk[] {
  const textBlocks: Array<{ blockIndex: number; text: string; isHeading: boolean }> = [];
  const blocks = chapter.blocks ?? [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const blk = blocks[idx];
    if (!blk || !('text' in blk) || typeof blk.text !== 'string') continue;
    const trimmed = blk.text.trim();
    if (!trimmed) continue;
    textBlocks.push({
      blockIndex: idx,
      text: trimmed,
      isHeading: blk.type === 'heading',
    });
  }

  if (textBlocks.length === 0) return [];

  const chapterTitle = chapter.title ?? '';
  const chapterTitleTokens = tokenizeForOrama(chapterTitle);
  const bookTitleTokens = tokenizeForOrama(bookTitle);
  const chunks: WebRagChunk[] = [];
  let seq = startSeq;

  const pushChunk = (blockStart: number, blockEnd: number, content: string) => {
    const chunkId = `${bookId}_${chapter.index}_${seq}`;
    seq += 1;
    chunks.push({
      chunkId,
      bookId,
      bookTitle,
      chapterIndex: chapter.index,
      chapterTitle,
      blockStart,
      blockEnd,
      content,
      contentHash: computeEvidenceContentHash(content),
      charCount: Array.from(content).length,
      searchTokens: tokenizeForOrama(content),
      chapterTitleTokens,
      bookTitleTokens,
    });
  };

  let i = 0;
  while (i < textBlocks.length) {
    const startBlock = textBlocks[i]!.blockIndex;
    let endBlock = startBlock;
    let acc = '';
    let accChars = 0;
    let j = i;

    while (j < textBlocks.length) {
      const item = textBlocks[j]!;
      const tChars = Array.from(item.text).length;

      // Start a fresh chunk at a new heading once we already accumulated enough content.
      if (item.isHeading && j > i && accChars >= MIN_CHUNK_CHARS) {
        break;
      }
      if (accChars > 0 && accChars + tChars > MAX_CHUNK_CHARS && accChars >= MIN_CHUNK_CHARS) {
        break;
      }

      if (acc.length > 0) acc += '\n';
      acc += item.text;
      accChars += tChars;
      endBlock = item.blockIndex;
      j += 1;

      if (accChars >= TARGET_CHUNK_CHARS) {
        break;
      }
    }

    if (accChars > GIANT_CHUNK_SPLIT_THRESHOLD) {
      const chars = Array.from(acc);
      let pos = 0;
      while (pos < chars.length) {
        const targetEnd = Math.min(pos + TARGET_CHUNK_CHARS + 80, chars.length);
        let splitAt = targetEnd;
        if (targetEnd < chars.length) {
          const minSplit = pos + Math.floor(TARGET_CHUNK_CHARS / 2);
          for (let k = targetEnd - 1; k >= minSplit; k -= 1) {
            if (SENTENCE_BOUNDARIES.has(chars[k]!)) {
              splitAt = k + 1;
              break;
            }
          }
        }
        const trimmed = chars.slice(pos, splitAt).join('').trim();
        if (trimmed) {
          pushChunk(startBlock, endBlock, trimmed);
        }
        if (splitAt >= chars.length) break;
        pos = Math.max(pos + 1, splitAt - SENTENCE_OVERLAP_CHARS);
      }
    } else if (acc.trim()) {
      pushChunk(startBlock, endBlock, acc);
    }

    if (j >= textBlocks.length) break;
    // 1-block sliding overlap when grouping multiple blocks for semantic continuity.
    i = j > i + 1 ? j - 1 : j;
  }

  return chunks;
}

export function computeBookFingerprint(book: WebRagBookInput): string {
  const chapters = book.chapterCount ?? book.totalChapters ?? '';
  const sizeMetric = book.wordCount ?? book.totalChars ?? book.fileSize ?? '';
  const updated = book.updatedAt ?? book.addedAt ?? '';
  const priv = book.isPrivate ? '1' : '0';
  return `${book.id}\0${book.title}\0${updated}\0${chapters}\0${sizeMetric}\0${priv}`;
}

/**
 * Custom Orama tokenizer that preserves pre-tokenized Han, Kana, and ASCII terms verbatim:
 * - Splits on whitespace without stripping non-ASCII scripts (Orama's default English
 *   tokenizer strips all CJK/Japanese characters).
 * - Deduplicates tokens per field so Orama's `tokenOccurrences` stays an exact document
 *   frequency (never exceeding `docsCount`, keeping BM25 IDF strictly positive).
 * - Appends a unit-separator terminator so RadixTree lookup matches exact tokens rather
 *   than leaking ASCII prefix matches (e.g. `cat` matching `category`).
 */
function createWebRagOramaTokenizer(): Tokenizer {
  return {
    language: 'plip-multilingual',
    normalizationCache: new Map<string, string>(),
    tokenize(raw: string): string[] {
      if (typeof raw !== 'string' || raw.length === 0) return [];
      const parts = raw.split(/\s+/);
      const seen = new Set<string>();
      const out: string[] = [];
      for (const part of parts) {
        if (!part || seen.has(part)) continue;
        seen.add(part);
        out.push(`${part}${TOKEN_SENTINEL}`);
      }
      return out;
    },
  };
}

const WEB_RAG_ORAMA_SCHEMA = {
  bookId: 'enum',
  searchTokens: 'string',
  chapterTitleTokens: 'string',
  bookTitleTokens: 'string',
} as const;

interface OramaChunkDocument {
  id: string;
  bookId: string;
  searchTokens: string;
  chapterTitleTokens: string;
  bookTitleTokens: string;
}

interface CachedBookEntry {
  bookId: string;
  bookTitle: string;
  fingerprint: string;
  isPrivate: boolean;
  chunks: WebRagChunk[];
  indexedAt: number;
}

interface CompiledOramaPool {
  db: AnyOrama;
  signature: string;
  chunkCount: number;
  avgChunkChars: number;
  chunkById: Map<string, WebRagChunk>;
}

interface StoredEmbedding {
  vector: Float32Array;
  norm: number;
  model: string | null;
}

type ExactPhraseMatch = 'none' | 'title' | 'content';

function computeVectorNorm(vec: ReadonlyArray<number> | Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) return 0;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

function normalizeVectorInput(
  raw: ReadonlyArray<number> | Float32Array | null | undefined,
): { vector: Float32Array; norm: number } | null {
  if (!raw || raw.length === 0) return null;
  const vector = raw instanceof Float32Array ? new Float32Array(raw) : Float32Array.from(raw);
  const norm = computeVectorNorm(vector);
  if (!Number.isFinite(norm) || norm <= 1e-8) return null;
  return { vector, norm };
}

function cosineSimilarity(
  a: Float32Array,
  normA: number,
  b: Float32Array,
  normB: number,
): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  const denom = normA * normB;
  if (!Number.isFinite(denom) || denom <= 1e-8) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
  }
  return dot / denom;
}

function isAsciiWordByte(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
  );
}

function countAsciiWordOccurrences(haystack: string, needle: string): number {
  const nLen = needle.length;
  if (nLen === 0 || haystack.length < nLen) return 0;
  let count = 0;
  let start = 0;
  while (start <= haystack.length - nLen) {
    const pos = haystack.indexOf(needle, start);
    if (pos < 0) break;
    const end = pos + nLen;
    const beforeOk = pos === 0 || !isAsciiWordByte(haystack.charCodeAt(pos - 1));
    const afterOk = end === haystack.length || !isAsciiWordByte(haystack.charCodeAt(end));
    if (beforeOk && afterOk) {
      count += 1;
      start = end;
    } else {
      start = pos + 1;
    }
  }
  return count;
}

function countOverlappingOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0 || haystack.length < needle.length) return 0;
  let count = 0;
  let start = 0;
  while (start <= haystack.length - needle.length) {
    const pos = haystack.indexOf(needle, start);
    if (pos < 0) break;
    count += 1;
    start = pos + 1;
  }
  return count;
}

function computeHonestRelevanceScore(params: {
  fromBm25: boolean;
  bm25: number;
  matchedActiveCount: number;
  totalActiveTerms: number;
  exactMatch: ExactPhraseMatch;
  vectorSim: number | null;
}): number {
  const { fromBm25, bm25, matchedActiveCount, totalActiveTerms, exactMatch, vectorSim } = params;
  const hasLex = fromBm25 && bm25 > 0;
  let lexConf = 0;
  if (hasLex) {
    const bm25Sat = 1 - Math.exp(-bm25 / 5.0);
    const expectedTerms = Math.max(1, Math.min(8, totalActiveTerms));
    const coverage = Math.max(0, Math.min(1, matchedActiveCount / expectedTerms));
    if (exactMatch === 'content') {
      lexConf = Math.min(0.95, 0.45 + 0.43 * bm25Sat + 0.08 * coverage);
    } else if (exactMatch === 'title') {
      lexConf = Math.min(0.92, 0.35 + 0.45 * bm25Sat + 0.10 * coverage);
    } else {
      const covFactor = 0.50 + 0.50 * Math.sqrt(coverage);
      lexConf = Math.max(0.05, Math.min(0.90, 0.08 + 0.84 * bm25Sat * covFactor));
    }
  }

  const vecConf = vectorSim !== null ? Math.max(0.05, Math.min(0.96, vectorSim)) : 0;

  let raw: number;
  if (hasLex && vectorSim !== null) {
    const primary = Math.max(lexConf, vecConf);
    const secondary = Math.min(lexConf, vecConf);
    const agreementBonus = 0.08 + 0.10 * secondary;
    raw = Math.min(0.99, primary + agreementBonus);
  } else if (hasLex) {
    raw = lexConf;
  } else if (vectorSim !== null) {
    raw = vecConf;
  } else {
    raw = 0.01;
  }

  return Math.max(0.01, Math.min(0.99, raw));
}

function makeSnippet(content: string, matchedTerms: ReadonlyArray<string>, rawQuery: string): string {
  const chars = Array.from(content);
  if (chars.length <= 170) return content;

  const lower = foldForMatch(content);
  let bestUtf16Pos = -1;
  const rawQ = foldForMatch(rawQuery.trim());
  if (rawQ.length >= 2) {
    bestUtf16Pos = lower.indexOf(rawQ);
  }
  if (bestUtf16Pos < 0) {
    for (const term of matchedTerms) {
      const pos = lower.indexOf(foldForMatch(term));
      if (pos >= 0) {
        bestUtf16Pos = pos;
        break;
      }
    }
  }

  const centerChar = bestUtf16Pos >= 0
    ? Math.min(chars.length, Array.from(content.slice(0, bestUtf16Pos)).length)
    : 0;
  const start = Math.max(0, Math.min(centerChar - 42, chars.length - 170));
  const end = Math.min(chars.length, start + 170);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < chars.length ? '…' : '';
  return `${prefix}${chars.slice(start, end).join('')}${suffix}`;
}

async function compileOramaPool(
  entries: ReadonlyArray<CachedBookEntry>,
  signature: string,
): Promise<CompiledOramaPool> {
  const db = create({
    schema: WEB_RAG_ORAMA_SCHEMA,
    sort: { enabled: false },
    components: {
      tokenizer: createWebRagOramaTokenizer(),
    },
  });

  const docs: OramaChunkDocument[] = [];
  const chunkById = new Map<string, WebRagChunk>();
  let totalChars = 0;

  for (const entry of entries) {
    for (const chunk of entry.chunks) {
      chunkById.set(chunk.chunkId, chunk);
      totalChars += Math.max(1, chunk.charCount);
      docs.push({
        id: chunk.chunkId,
        bookId: chunk.bookId,
        searchTokens: chunk.searchTokens,
        chapterTitleTokens: chunk.chapterTitleTokens,
        bookTitleTokens: chunk.bookTitleTokens,
      });
    }
  }

  if (docs.length > 0) {
    await insertMultiple(db, docs, 1000);
  }

  return {
    db,
    signature,
    chunkCount: docs.length,
    avgChunkChars: docs.length > 0 ? Math.max(1, totalChars / docs.length) : 1,
    chunkById,
  };
}

function buildPoolSignature(entries: ReadonlyArray<CachedBookEntry>): string {
  return entries
    .map((entry) => `${entry.bookId}\0${entry.fingerprint}`)
    .sort()
    .join('\n');
}

/**
 * Creates a testable, lazy-caching in-memory Orama Hybrid RAG Index manager for Web/PWA mode.
 */
export function createWebRagIndexManager(
  options: WebRagIndexManagerOptions,
): WebRagIndexManager {
  const publicBookCache = new Map<string, CachedBookEntry>();
  const privateBookCache = new Map<string, CachedBookEntry>();
  const embeddingsByChunkId = new Map<string, StoredEmbedding>();
  const inFlightLoads = new Map<string, Promise<CachedBookEntry>>();
  const bookInvalidationEpoch = new Map<string, number>();

  let clearEpoch = 0;
  let compiledPublicPool: CompiledOramaPool | null = null;
  let compiledPrivatePool: CompiledOramaPool | null = null;

  function removeBookEmbeddings(entry: CachedBookEntry | undefined): void {
    if (!entry) return;
    for (const chunk of entry.chunks) {
      embeddingsByChunkId.delete(chunk.chunkId);
    }
  }

  function evictStaleAndDeletedBooks(allBooks: ReadonlyArray<WebRagBookInput>): void {
    const byId = new Map<string, WebRagBookInput>();
    for (const book of allBooks) {
      byId.set(book.id, book);
    }

    let publicChanged = false;
    for (const [bookId, entry] of publicBookCache) {
      const current = byId.get(bookId);
      if (!current || current.isPrivate || computeBookFingerprint(current) !== entry.fingerprint) {
        removeBookEmbeddings(entry);
        publicBookCache.delete(bookId);
        publicChanged = true;
      }
    }
    if (publicChanged) {
      compiledPublicPool = null;
    }

    let privateChanged = false;
    for (const [bookId, entry] of privateBookCache) {
      const current = byId.get(bookId);
      if (!current || !current.isPrivate || computeBookFingerprint(current) !== entry.fingerprint) {
        removeBookEmbeddings(entry);
        privateBookCache.delete(bookId);
        privateChanged = true;
      }
    }
    if (privateChanged || publicChanged) {
      compiledPrivatePool = null;
    }
  }

  async function loadAndCacheBook(
    book: WebRagBookInput,
    signal?: AbortSignal,
  ): Promise<CachedBookEntry> {
    signal?.throwIfAborted();
    const isPrivate = Boolean(book.isPrivate);
    const cache = isPrivate ? privateBookCache : publicBookCache;
    const fingerprint = computeBookFingerprint(book);

    const existing = cache.get(book.id);
    if (existing && existing.fingerprint === fingerprint) {
      return existing;
    }

    const startClearEpoch = clearEpoch;
    const startBookEpoch = bookInvalidationEpoch.get(book.id) ?? 0;
    const inflightKey = `${book.id}\0${fingerprint}\0${startClearEpoch}\0${startBookEpoch}`;

    let pending = inFlightLoads.get(inflightKey);
    if (!pending) {
      pending = (async () => {
        const rawChapters = await options.loadChapters(book.id);
        const sortedChapters = [...rawChapters].sort((a, b) => a.index - b.index);
        const chunks: WebRagChunk[] = [];
        for (const ch of sortedChapters) {
          const built = buildWebRagChunksForChapter(book.id, book.title, ch, chunks.length);
          for (const item of built) {
            chunks.push(item);
          }
        }

        const entry: CachedBookEntry = {
          bookId: book.id,
          bookTitle: book.title,
          fingerprint,
          isPrivate,
          chunks,
          indexedAt: Date.now(),
        };

        if (options.loadChunkEmbeddings && chunks.length > 0) {
          const loadedVectors = await options.loadChunkEmbeddings(book.id, chunks);
          if (
            clearEpoch === startClearEpoch
            && (bookInvalidationEpoch.get(book.id) ?? 0) === startBookEpoch
          ) {
            setChunkEmbeddings(loadedVectors);
          }
        }

        if (
          clearEpoch === startClearEpoch
          && (bookInvalidationEpoch.get(book.id) ?? 0) === startBookEpoch
        ) {
          const prev = cache.get(book.id);
          if (prev && prev.fingerprint !== fingerprint) {
            removeBookEmbeddings(prev);
          }
          cache.set(book.id, entry);
          if (isPrivate) {
            compiledPrivatePool = null;
          } else {
            compiledPublicPool = null;
            compiledPrivatePool = null;
          }
        }
        return entry;
      })().finally(() => {
        if (inFlightLoads.get(inflightKey) === pending) {
          inFlightLoads.delete(inflightKey);
        }
      });
      inFlightLoads.set(inflightKey, pending);
    }

    const entry = await pending;
    signal?.throwIfAborted();
    return entry;
  }

  async function ensureCompiledPool(
    eligibleBooks: ReadonlyArray<WebRagBookInput>,
    allowPrivateBooks: boolean,
    signal?: AbortSignal,
  ): Promise<CompiledOramaPool> {
    for (const book of eligibleBooks) {
      await loadAndCacheBook(book, signal);
    }

    const hasPrivateTarget = allowPrivateBooks && eligibleBooks.some((b) => Boolean(b.isPrivate));
    if (!hasPrivateTarget) {
      const entries = Array.from(publicBookCache.values());
      const signature = buildPoolSignature(entries);
      if (compiledPublicPool && compiledPublicPool.signature === signature) {
        return compiledPublicPool;
      }
      compiledPublicPool = await compileOramaPool(entries, signature);
      return compiledPublicPool;
    }

    const targetIdSet = new Set(eligibleBooks.map((b) => b.id));
    const entries: CachedBookEntry[] = [];
    for (const entry of publicBookCache.values()) {
      if (targetIdSet.has(entry.bookId)) entries.push(entry);
    }
    for (const entry of privateBookCache.values()) {
      if (targetIdSet.has(entry.bookId)) entries.push(entry);
    }
    const signature = buildPoolSignature(entries);
    if (compiledPrivatePool && compiledPrivatePool.signature === signature) {
      return compiledPrivatePool;
    }
    compiledPrivatePool = await compileOramaPool(entries, signature);
    return compiledPrivatePool;
  }

  function setChunkEmbeddings(entries: ReadonlyArray<WebRagChunkEmbeddingInput>): number {
    let saved = 0;
    for (const item of entries) {
      if (!item || !item.chunkId) continue;
      const normalized = normalizeVectorInput(item.embedding);
      if (!normalized) continue;
      embeddingsByChunkId.set(item.chunkId, {
        vector: normalized.vector,
        norm: normalized.norm,
        model: item.embeddingModel?.trim() || null,
      });
      saved += 1;
    }
    return saved;
  }

  function hasStoredVectors(bookIds?: ReadonlyArray<string>): boolean {
    if (embeddingsByChunkId.size === 0) return false;
    if (!bookIds || bookIds.length === 0) return true;
    const allowed = new Set(bookIds);
    for (const entry of publicBookCache.values()) {
      if (!allowed.has(entry.bookId)) continue;
      for (const chunk of entry.chunks) {
        if (embeddingsByChunkId.has(chunk.chunkId)) return true;
      }
    }
    for (const chunkId of embeddingsByChunkId.keys()) {
      for (const id of allowed) {
        if (chunkId.startsWith(`${id}_`)) return true;
      }
    }
    return false;
  }

  function invalidateBook(bookId: string): void {
    bookInvalidationEpoch.set(bookId, (bookInvalidationEpoch.get(bookId) ?? 0) + 1);
    const pub = publicBookCache.get(bookId);
    if (pub) {
      removeBookEmbeddings(pub);
      publicBookCache.delete(bookId);
      compiledPublicPool = null;
      compiledPrivatePool = null;
    }
    const priv = privateBookCache.get(bookId);
    if (priv) {
      removeBookEmbeddings(priv);
      privateBookCache.delete(bookId);
      compiledPrivatePool = null;
    }
  }

  function clear(): void {
    clearEpoch += 1;
    bookInvalidationEpoch.clear();
    publicBookCache.clear();
    privateBookCache.clear();
    embeddingsByChunkId.clear();
    inFlightLoads.clear();
    compiledPublicPool = null;
    compiledPrivatePool = null;
  }

  function getStats(books?: ReadonlyArray<WebRagBookInput>): RagIndexStats {
    const list: ReadonlyArray<WebRagBookInput> = books
      ?? Array.from(publicBookCache.values()).map((entry) => ({
        id: entry.bookId,
        title: entry.bookTitle,
        isPrivate: entry.isPrivate,
      }));

    let indexedBooks = 0;
    let totalChunks = 0;
    let totalVectors = 0;
    const statuses: RagBookStatus[] = [];

    for (const book of list) {
      const cached = book.isPrivate ? undefined : publicBookCache.get(book.id);
      const valid = Boolean(
        cached && (!books || cached.fingerprint === computeBookFingerprint(book)),
      );
      let chunkCount = 0;
      let vectorCount = 0;
      let embeddingModel: string | null = null;
      let updatedAt: number | null = null;

      if (valid && cached) {
        indexedBooks += 1;
        chunkCount = cached.chunks.length;
        updatedAt = cached.indexedAt;
        for (const chunk of cached.chunks) {
          const emb = embeddingsByChunkId.get(chunk.chunkId);
          if (emb) {
            vectorCount += 1;
            if (!embeddingModel && emb.model) embeddingModel = emb.model;
          }
        }
      }

      totalChunks += chunkCount;
      totalVectors += vectorCount;
      statuses.push({
        bookId: book.id,
        bookTitle: book.title,
        chunkCount,
        vectorCount,
        embeddingModel,
        indexed: valid,
        updatedAt,
      });
    }

    return {
      totalBooks: statuses.length,
      indexedBooks,
      totalChunks,
      totalVectors,
      books: statuses,
    };
  }

  async function indexBook(
    bookId: string,
    opts?: { allowPrivateBooks?: boolean; signal?: AbortSignal },
  ): Promise<number> {
    opts?.signal?.throwIfAborted();
    const allBooks = await options.loadBooks();
    evictStaleAndDeletedBooks(allBooks);
    const target = allBooks.find((b) => b.id === bookId);
    if (!target) {
      invalidateBook(bookId);
      return 0;
    }
    if (target.isPrivate && !opts?.allowPrivateBooks) {
      return 0;
    }
    invalidateBook(bookId);
    const entry = await loadAndCacheBook(target, opts?.signal);
    if (!target.isPrivate) {
      const entries = Array.from(publicBookCache.values());
      const signature = buildPoolSignature(entries);
      compiledPublicPool = await compileOramaPool(entries, signature);
    }
    return entry.chunks.length;
  }

  async function indexAllBooks(
    onlyMissing = true,
    opts?: { allowPrivateBooks?: boolean; signal?: AbortSignal },
  ): Promise<RagIndexStats> {
    opts?.signal?.throwIfAborted();
    const allBooks = await options.loadBooks();
    evictStaleAndDeletedBooks(allBooks);
    const allowPrivate = Boolean(opts?.allowPrivateBooks);
    const eligible = allBooks.filter((b) => allowPrivate || !b.isPrivate);
    if (!onlyMissing) {
      for (const book of eligible) {
        invalidateBook(book.id);
      }
    }
    if (eligible.length > 0) {
      await ensureCompiledPool(eligible, allowPrivate, opts?.signal);
    }
    return getStats(allBooks);
  }

  async function searchIndex(searchOptions: WebRagSearchOptions): Promise<RagSearchResult[]> {
    const {
      query,
      bookIds,
      topK = 6,
      allowPrivateBooks = false,
      queryEmbedding,
      embeddingModel,
      signal,
    } = searchOptions;

    signal?.throwIfAborted();
    const cleanQuery = query.trim();
    const normalizedQueryVec = normalizeVectorInput(queryEmbedding);

    if (!cleanQuery && !normalizedQueryVec) return [];
    if (bookIds !== undefined && bookIds.length === 0) return [];

    const limit = Math.max(1, Math.min(24, Math.floor(topK || 6)));
    const allBooks = await options.loadBooks();
    signal?.throwIfAborted();
    evictStaleAndDeletedBooks(allBooks);

    const requestedIds = bookIds ? new Set(bookIds) : null;
    const eligibleBooks = allBooks.filter(
      (book) => (allowPrivateBooks || !book.isPrivate) && (!requestedIds || requestedIds.has(book.id)),
    );
    if (eligibleBooks.length === 0) return [];

    const pool = await ensureCompiledPool(eligibleBooks, allowPrivateBooks, signal);
    signal?.throwIfAborted();
    if (pool.chunkCount === 0) return [];

    const scopedBookIds = eligibleBooks.map((b) => b.id);
    const scopedBookIdSet = new Set(scopedBookIds);
    const fusionPool = Math.max(limit * 6, 24);
    const oramaCandidateLimit = Math.max(fusionPool * 2, 64);

    const qTerms = extractWebRagQueryTerms(cleanQuery);
    const qTermSpecs = qTerms.map((term) => ({
      term,
      isAsciiWord: isPureAsciiAlnum(term),
      termWeight: term.length >= 3 ? 1.35 : 1.0,
    }));

    const qLower = foldForMatch(cleanQuery);
    const checkExactPhrase = qLower.length >= 2;
    const exactIsAsciiWord = checkExactPhrase && isPureAsciiAlnum(qLower);

    // Stage 1A: Orama BM25 full-text candidate retrieval.
    interface Bm25Candidate {
      chunk: WebRagChunk;
      bm25: number;
      matchedTerms: string[];
      matchedActiveCount: number;
      exactMatch: ExactPhraseMatch;
    }

    const bm25Candidates: Bm25Candidate[] = [];
    if (qTerms.length > 0) {
      const oramaResults = await search(pool.db, {
        term: qTerms.join(' '),
        properties: ['searchTokens', 'chapterTitleTokens', 'bookTitleTokens'],
        boost: {
          searchTokens: 1.0,
          chapterTitleTokens: 1.6,
          bookTitleTokens: 0.65,
        },
        limit: oramaCandidateLimit,
        threshold: 1,
        relevance: { k: 1.2, b: 0.75, d: 0.5 },
        where: { bookId: { in: scopedBookIds } },
      }) as Results<OramaChunkDocument>;

      const k1 = 1.5;
      const b = 0.75;
      const avgdl = Math.max(1, pool.avgChunkChars);

      for (const hit of oramaResults.hits) {
        if (!Number.isFinite(hit.score) || hit.score <= 0) continue;
        const chunk = pool.chunkById.get(hit.id);
        if (!chunk || !scopedBookIdSet.has(chunk.bookId)) continue;

        const contentLower = foldForMatch(chunk.content);
        const chapterLower = foldForMatch(chunk.chapterTitle);
        const bookLower = foldForMatch(chunk.bookTitle);
        const lengthNorm = k1 * (1 - b + (b * Math.max(1, chunk.charCount)) / avgdl);

        let tfBonus = 0;
        let matchedActiveCount = 0;
        const matchedTerms: string[] = [];

        for (const spec of qTermSpecs) {
          const contentFreq = spec.isAsciiWord
            ? countAsciiWordOccurrences(contentLower, spec.term)
            : countOverlappingOccurrences(contentLower, spec.term);
          const chapterFreq = spec.isAsciiWord
            ? countAsciiWordOccurrences(chapterLower, spec.term)
            : countOverlappingOccurrences(chapterLower, spec.term);
          const bookFreq = spec.isAsciiWord
            ? countAsciiWordOccurrences(bookLower, spec.term)
            : countOverlappingOccurrences(bookLower, spec.term);

          const effectiveFreq = contentFreq + chapterFreq * 1.5 + bookFreq * 0.5;
          if (effectiveFreq > 0) {
            matchedActiveCount += 1;
            tfBonus += spec.termWeight * ((effectiveFreq * (k1 + 1)) / (effectiveFreq + lengthNorm));
            if (matchedTerms.length < 8) {
              matchedTerms.push(spec.term);
            }
          }
        }

        let exactMatch: ExactPhraseMatch = 'none';
        let phraseBonus = 0;
        if (checkExactPhrase) {
          const inContent = exactIsAsciiWord
            ? countAsciiWordOccurrences(contentLower, qLower) > 0
            : contentLower.includes(qLower);
          if (inContent) {
            exactMatch = 'content';
            phraseBonus = 4.5;
            if (!matchedTerms.some((m) => foldForMatch(m) === qLower)) {
              matchedTerms.unshift(cleanQuery);
              if (matchedTerms.length > 8) matchedTerms.length = 8;
            }
          } else {
            const inChapter = exactIsAsciiWord
              ? countAsciiWordOccurrences(chapterLower, qLower) > 0
              : chapterLower.includes(qLower);
            const inBook = !inChapter && (exactIsAsciiWord
              ? countAsciiWordOccurrences(bookLower, qLower) > 0
              : bookLower.includes(qLower));
            if (inChapter) {
              exactMatch = 'title';
              phraseBonus = 3.0;
            } else if (inBook) {
              exactMatch = 'title';
              phraseBonus = 2.0;
            }
          }
        }

        const combinedBm25 = hit.score + tfBonus + phraseBonus;
        if (combinedBm25 > 0 && (matchedActiveCount > 0 || exactMatch !== 'none')) {
          bm25Candidates.push({
            chunk,
            bm25: combinedBm25,
            matchedTerms,
            matchedActiveCount,
            exactMatch,
          });
        }
      }

      bm25Candidates.sort((a, bCand) => {
        if (bCand.bm25 !== a.bm25) return bCand.bm25 - a.bm25;
        return a.chunk.chunkId < bCand.chunk.chunkId ? -1 : a.chunk.chunkId > bCand.chunk.chunkId ? 1 : 0;
      });
    }

    // Stage 1B: Optional cosine vector retrieval when query embedding + chunk embeddings exist.
    const vectorCandidates: Array<{ chunk: WebRagChunk; sim: number }> = [];
    const targetModel = embeddingModel?.trim() || null;
    if (normalizedQueryVec && embeddingsByChunkId.size > 0) {
      for (const [chunkId, stored] of embeddingsByChunkId) {
        const chunk = pool.chunkById.get(chunkId);
        if (!chunk || !scopedBookIdSet.has(chunk.bookId)) continue;
        if (targetModel && stored.model && stored.model !== targetModel) continue;
        const sim = cosineSimilarity(
          normalizedQueryVec.vector,
          normalizedQueryVec.norm,
          stored.vector,
          stored.norm,
        );
        if (Number.isFinite(sim) && sim > MIN_VECTOR_SIMILARITY) {
          vectorCandidates.push({ chunk, sim });
        }
      }
      vectorCandidates.sort((a, bCand) => {
        if (bCand.sim !== a.sim) return bCand.sim - a.sim;
        return a.chunk.chunkId < bCand.chunk.chunkId ? -1 : a.chunk.chunkId > bCand.chunk.chunkId ? 1 : 0;
      });
    }

    if (bm25Candidates.length === 0 && vectorCandidates.length === 0) {
      return [];
    }

    // Stage 2: Reciprocal Rank Fusion (RRF, k = 60) + honest relevance calibration.
    interface FusedEntry {
      chunk: WebRagChunk;
      sortScore: number;
      rawRrfScore: number;
      honestScore: number;
      bm25: number;
      vectorSim: number | null;
      bm25Rank: number | null;
      vectorRank: number | null;
      matchedActiveCount: number;
      exactMatch: ExactPhraseMatch;
      matchedTerms: string[];
      fromBm25: boolean;
      fromVector: boolean;
    }

    const fused = new Map<string, FusedEntry>();
    const maxBm25 = Math.max(bm25Candidates[0]?.bm25 ?? 1, 1e-6);

    const topBm25 = bm25Candidates.slice(0, fusionPool);
    for (let rank = 0; rank < topBm25.length; rank += 1) {
      const cand = topBm25[rank]!;
      const rrf = 1.0 / (RRF_K + rank + 1);
      const normBm25 = cand.bm25 / maxBm25;
      fused.set(cand.chunk.chunkId, {
        chunk: cand.chunk,
        sortScore: rrf + normBm25 * 0.015,
        rawRrfScore: rrf,
        honestScore: 0,
        bm25: cand.bm25,
        vectorSim: null,
        bm25Rank: rank + 1,
        vectorRank: null,
        matchedActiveCount: cand.matchedActiveCount,
        exactMatch: cand.exactMatch,
        matchedTerms: [...cand.matchedTerms],
        fromBm25: true,
        fromVector: false,
      });
    }

    const topVec = vectorCandidates.slice(0, fusionPool);
    for (let rank = 0; rank < topVec.length; rank += 1) {
      const cand = topVec[rank]!;
      const rrf = 1.15 / (RRF_K + rank + 1);
      const existing = fused.get(cand.chunk.chunkId);
      if (existing) {
        existing.sortScore += rrf + cand.sim * 0.02;
        existing.rawRrfScore += rrf;
        existing.vectorSim = cand.sim;
        existing.vectorRank = rank + 1;
        existing.fromVector = true;
      } else {
        fused.set(cand.chunk.chunkId, {
          chunk: cand.chunk,
          sortScore: rrf + cand.sim * 0.02,
          rawRrfScore: rrf,
          honestScore: 0,
          bm25: 0,
          vectorSim: cand.sim,
          bm25Rank: null,
          vectorRank: rank + 1,
          matchedActiveCount: 0,
          exactMatch: 'none',
          matchedTerms: [],
          fromBm25: false,
          fromVector: true,
        });
      }
    }

    const ranked = Array.from(fused.values());
    for (const entry of ranked) {
      entry.honestScore = computeHonestRelevanceScore({
        fromBm25: entry.fromBm25,
        bm25: entry.bm25,
        matchedActiveCount: entry.matchedActiveCount,
        totalActiveTerms: qTermSpecs.length,
        exactMatch: entry.exactMatch,
        vectorSim: entry.vectorSim,
      });
    }

    ranked.sort((a, bEntry) => {
      if (bEntry.sortScore !== a.sortScore) return bEntry.sortScore - a.sortScore;
      if (bEntry.honestScore !== a.honestScore) return bEntry.honestScore - a.honestScore;
      return a.chunk.chunkId < bEntry.chunk.chunkId ? -1 : a.chunk.chunkId > bEntry.chunk.chunkId ? 1 : 0;
    });

    // Stage 3: Deduplicate overlapping block ranges within the same (bookId, chapterIndex).
    const deduped: FusedEntry[] = [];
    for (const cand of ranked) {
      const overlap = deduped.find(
        (kept) =>
          kept.chunk.bookId === cand.chunk.bookId
          && kept.chunk.chapterIndex === cand.chunk.chapterIndex
          && kept.chunk.blockStart <= cand.chunk.blockEnd
          && cand.chunk.blockStart <= kept.chunk.blockEnd,
      );
      if (overlap) {
        for (const term of cand.matchedTerms) {
          if (overlap.matchedTerms.length >= 10) break;
          if (!overlap.matchedTerms.includes(term)) {
            overlap.matchedTerms.push(term);
          }
        }
      } else {
        deduped.push(cand);
      }
    }

    // Stage 4: Soft per-chapter diversity with overflow backfill for single-chapter books.
    const perChapterCap = Math.max(2, Math.ceil(limit / 2));
    const chapterCounts = new Map<string, number>();
    const selected: FusedEntry[] = [];
    const overflow: FusedEntry[] = [];

    for (const entry of deduped) {
      if (selected.length >= limit) break;
      const chapterKey = `${entry.chunk.bookId}\0${entry.chunk.chapterIndex}`;
      const count = chapterCounts.get(chapterKey) ?? 0;
      if (count < perChapterCap) {
        chapterCounts.set(chapterKey, count + 1);
        selected.push(entry);
      } else {
        overflow.push(entry);
      }
    }

    if (selected.length < limit && overflow.length > 0) {
      selected.push(...overflow.slice(0, limit - selected.length));
    }

    return selected.map((entry) => {
      const { chunk } = entry;
      const matchMode = entry.fromBm25 && entry.fromVector
        ? 'hybrid'
        : entry.fromVector
          ? 'vector'
          : 'bm25';
      return {
        chunkId: chunk.chunkId,
        bookId: chunk.bookId,
        bookTitle: chunk.bookTitle,
        chapterIndex: chunk.chapterIndex,
        chapterTitle: chunk.chapterTitle,
        blockStart: chunk.blockStart,
        blockEnd: chunk.blockEnd,
        content: chunk.content,
        snippet: makeSnippet(chunk.content, entry.matchedTerms, cleanQuery),
        score: Math.round(entry.honestScore * 100) / 100,
        bm25Score: Math.round(entry.bm25 * 100) / 100,
        vectorScore: entry.vectorSim !== null ? Math.round(entry.vectorSim * 1000) / 1000 : null,
        matchMode,
        matchedTerms: entry.matchedTerms,
        contentHash: chunk.contentHash,
        rawRrfScore: Math.round(entry.rawRrfScore * 1_000_000) / 1_000_000,
        bm25Rank: entry.bm25Rank,
        vectorRank: entry.vectorRank,
      };
    });
  }

  return {
    search: searchIndex,
    indexBook,
    indexAllBooks,
    getStats,
    setChunkEmbeddings,
    hasStoredVectors,
    invalidateBook,
    clear,
  };
}

/** Default Web/PWA Orama RAG index singleton backed by local IndexedDB book & chapter stores. */
export const webRagIndex = createWebRagIndexManager({
  loadBooks: () => getAllBooks(),
  loadChapters: (bookId) => getAllChaptersForBook(bookId),
});

export function invalidateWebRagBook(bookId: string): void {
  webRagIndex.invalidateBook(bookId);
}

export function clearWebRagIndex(): void {
  webRagIndex.clear();
}

// Keep the Web/PWA in-memory Orama cache aligned with local IndexedDB book mutations.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('plip:library-local-mutation', (event) => {
    const detail = (event as CustomEvent<{ kind?: string; bookId?: string }>).detail;
    if (!detail) return;
    if ((detail.kind === 'book.updated' || detail.kind === 'book.created') && typeof detail.bookId === 'string') {
      webRagIndex.invalidateBook(detail.bookId);
    }
  });
}
