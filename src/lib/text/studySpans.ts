import { segmentNarration } from '../audio/narrationSegments';
import type {
  ParagraphStudyAnnotation,
  StudyGrammarItem,
  StudyKeywordItem,
  StudyWordItem,
} from '../ai/studyAnnotations';
import type { SearchRange } from './librarySearch';

export interface StudySentenceSpan {
  index: number;
  text: string;
  start: number;
  end: number;
}

export interface StudyTokenSpan {
  start: number;
  end: number;
  term: string;
  word?: StudyWordItem;
  keyword?: StudyKeywordItem;
}

export interface StudyInlineSlice {
  start: number;
  end: number;
  text: string;
  inTts: boolean;
  inSearch: boolean;
  sentenceIndex?: number;
  /** True only on the final slice of a sentence span (so sentence-end grammar badges render once). */
  isSentenceEnd: boolean;
  token?: StudyTokenSpan;
  /** True only on the first slice of a token span (so ruby phonetic renders once per token). */
  isTokenStart: boolean;
  /** True only on the last slice of a token span. */
  isTokenEnd: boolean;
}

const LATIN_WORD_RE = /^[A-Za-z0-9]/;
const LATIN_WORD_END_RE = /[A-Za-z0-9]$/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HAN_OR_KANA_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Splits a paragraph into sentence spans with exact UTF-16 `[start, end)` offsets
 * matching `segmentNarration`, so sentence audio and grammar linking stay aligned.
 */
export function splitStudySentences(text: string): StudySentenceSpan[] {
  if (!text.trim()) return [];
  const leading = text.length - text.trimStart().length;
  const clean = text.trim();
  const segmented = segmentNarration(clean, leading);
  const out: StudySentenceSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < segmented.length; i += 1) {
    const seg = segmented[i];
    const preferredStart = Math.max(cursor, seg.startOffset);
    let start = text.indexOf(seg.text, preferredStart);
    if (start === -1) start = text.indexOf(seg.text, cursor);
    if (start === -1) {
      start = Math.min(text.length, Math.max(cursor, seg.startOffset));
    }
    const end = Math.min(text.length, start + seg.text.length);
    if (end <= start) continue;
    out.push({
      index: out.length,
      text: text.slice(start, end),
      start,
      end,
    });
    cursor = end;
  }
  return out;
}

function findTermOccurrence(
  text: string,
  lowerText: string,
  term: string,
  fromIndex = 0,
): { start: number; end: number } | null {
  const needle = term.trim();
  if (!needle) return null;
  const isCjk = HAN_OR_KANA_RE.test(needle);
  const requireStartBoundary = !isCjk && LATIN_WORD_RE.test(needle);
  const requireEndBoundary = !isCjk && LATIN_WORD_END_RE.test(needle);
  const lowerNeedle = needle.toLowerCase();

  let pos = fromIndex;
  while (pos <= text.length - needle.length) {
    const idx = isCjk ? text.indexOf(needle, pos) : lowerText.indexOf(lowerNeedle, pos);
    if (idx === -1) return null;
    const end = idx + needle.length;
    const prevOk = !requireStartBoundary || idx === 0 || !WORD_CHAR_RE.test(text[idx - 1]);
    const nextOk = !requireEndBoundary || end >= text.length || !WORD_CHAR_RE.test(text[end]);
    if (prevOk && nextOk) {
      return { start: idx, end };
    }
    pos = idx + 1;
  }
  return null;
}

/**
 * Matches AI-returned difficult words and keywords to non-overlapping character spans
 * inside `text`. Each term is highlighted at its first occurrence in the paragraph
 * to keep reading clean and uncluttered; overlapping terms merge metadata cleanly.
 */
export function matchStudyTokenSpans(
  text: string,
  annotation: ParagraphStudyAnnotation | undefined,
  options: { showDifficultWords: boolean; showKeywords: boolean; showWordTranslations?: boolean },
): StudyTokenSpan[] {
  if (!text || !annotation) return [];
  const lowerText = text.toLowerCase();
  const rawSpans: StudyTokenSpan[] = [];

  if ((options.showDifficultWords || options.showWordTranslations) && annotation.difficultWords?.length) {
    for (const word of annotation.difficultWords) {
      const hit = findTermOccurrence(text, lowerText, word.term);
      if (!hit) continue;
      rawSpans.push({
        start: hit.start,
        end: hit.end,
        term: text.slice(hit.start, hit.end),
        word,
      });
    }
  }

  if (options.showKeywords && annotation.keywords?.length) {
    for (const keyword of annotation.keywords) {
      const hit = findTermOccurrence(text, lowerText, keyword.term);
      if (!hit) continue;
      const existing = rawSpans.find(
        (span) => span.start === hit.start && span.end === hit.end,
      );
      if (existing) {
        existing.keyword = keyword;
      } else {
        rawSpans.push({
          start: hit.start,
          end: hit.end,
          term: text.slice(hit.start, hit.end),
          keyword,
        });
      }
    }
  }

  if (rawSpans.length <= 1) return rawSpans;

  // Prefer earlier spans; on tie prefer difficult words, then longer terms.
  rawSpans.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (Boolean(a.word) !== Boolean(b.word)) return a.word ? -1 : 1;
    return b.end - a.end;
  });

  const accepted: StudyTokenSpan[] = [];
  for (const span of rawSpans) {
    const prev = accepted[accepted.length - 1];
    if (!prev || span.start >= prev.end) {
      accepted.push(span);
    } else if (!prev.keyword && span.keyword && span.start >= prev.start && span.end <= prev.end) {
      // Absorb nested keyword info into the enclosing difficult word span.
      prev.keyword = span.keyword;
    } else if (!prev.word && span.word && span.start >= prev.start && span.end <= prev.end) {
      prev.word = span.word;
    }
  }
  return accepted;
}

function normalizeSentenceForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

/**
 * Matches a list of grammar items back to sentence indices in `sentences`.
 */
export function matchGrammarToSentences(
  grammarItems: readonly StudyGrammarItem[] | undefined,
  sentences: readonly StudySentenceSpan[],
): Map<number, StudyGrammarItem[]> {
  const result = new Map<number, StudyGrammarItem[]>();
  if (!grammarItems?.length || !sentences.length) return result;

  const normalizedSentences = sentences.map((s) => normalizeSentenceForMatch(s.text));

  for (const item of grammarItems) {
    const normTarget = normalizeSentenceForMatch(item.sentence);
    if (!normTarget) continue;

    let bestIndex = -1;
    let bestScore = 0;

    for (let i = 0; i < normalizedSentences.length; i += 1) {
      const candidate = normalizedSentences[i];
      if (!candidate) continue;
      if (candidate === normTarget) {
        bestIndex = i;
        bestScore = 1;
        break;
      }
      if (candidate.includes(normTarget) || normTarget.includes(candidate)) {
        const score = Math.min(candidate.length, normTarget.length) / Math.max(candidate.length, normTarget.length);
        if (score > bestScore) {
          bestScore = score;
          bestIndex = i;
        }
      } else {
        // Fallback: prefix overlap for truncated quotes (e.g. "When I attain...").
        const probe = normTarget.slice(0, Math.min(18, normTarget.length));
        if (probe.length >= 6 && candidate.includes(probe)) {
          const score = probe.length / Math.max(candidate.length, normTarget.length);
          if (score > bestScore) {
            bestScore = score;
            bestIndex = i;
          }
        }
      }
    }

    if (bestIndex >= 0) {
      const list = result.get(bestIndex);
      if (list) list.push(item);
      else result.set(bestIndex, [item]);
    }
  }

  return result;
}

/**
 * Splits `[segStart, segEnd)` across TTS, search, sentence, and study token boundaries
 * while guaranteeing that concatenating every slice's `text` equals `segmentText`.
 */
export function buildStudyInlineSlices(
  segmentText: string,
  segStart: number,
  options: {
    searchRanges: readonly SearchRange[];
    ttsRange?: { start: number; end: number } | null;
    tokenSpans: readonly StudyTokenSpan[];
    sentences: readonly StudySentenceSpan[];
  },
): StudyInlineSlice[] {
  const segEnd = segStart + segmentText.length;
  if (segEnd <= segStart) return [];

  const points = new Set<number>([segStart, segEnd]);
  const addRange = (start: number, end: number) => {
    const s = Math.max(segStart, start);
    const e = Math.min(segEnd, end);
    if (e > s) {
      points.add(s);
      points.add(e);
    }
  };

  if (options.ttsRange) addRange(options.ttsRange.start, options.ttsRange.end);
  for (const r of options.searchRanges) {
    if (r.end <= segStart) continue;
    if (r.start >= segEnd) break;
    addRange(r.start, r.end);
  }
  for (const t of options.tokenSpans) {
    if (t.end <= segStart) continue;
    if (t.start >= segEnd) break;
    addRange(t.start, t.end);
  }
  for (const s of options.sentences) {
    if (s.end <= segStart) continue;
    if (s.start >= segEnd) break;
    addRange(s.start, s.end);
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const slices: StudyInlineSlice[] = [];

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (end <= start) continue;

    const inTts = Boolean(options.ttsRange && start >= options.ttsRange.start && end <= options.ttsRange.end);
    const inSearch = options.searchRanges.some((r) => start >= r.start && end <= r.end);
    const token = options.tokenSpans.find((t) => start >= t.start && end <= t.end);
    const sentence = options.sentences.find((s) => start >= s.start && end <= s.end);

    slices.push({
      start,
      end,
      text: segmentText.slice(start - segStart, end - segStart),
      inTts,
      inSearch,
      sentenceIndex: sentence?.index,
      isSentenceEnd: Boolean(sentence && end === sentence.end),
      token,
      isTokenStart: Boolean(token && start === token.start),
      isTokenEnd: Boolean(token && end === token.end),
    });
  }

  return slices;
}

/**
 * Simple deterministic fast hash (FNV-1a 32-bit hex) to detect paragraph text changes
 * (for example when a translated paragraph is re-translated with another engine).
 */
export function hashStudyText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}
