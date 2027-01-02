import type { RagSearchResult } from '../../types/book';

export interface RagRerankOptions {
  /** Maximum number of results to return after reranking (defaults to `hits.length`). */
  topK?: number;
  /** Optional supplemental query hints (e.g. cross-lingual `alternate_query`). */
  queryHints?: string[];
  /** Soft cap on hits from the same `(bookId, chapterIndex)` before overflow backfill. */
  maxPerChapter?: number;
}

interface QueryPhrase {
  text: string;
  isAsciiBounded: boolean;
  specificity: number;
}

interface QueryTerm {
  text: string;
  isAsciiWord: boolean;
  weight: number;
}

interface QueryProfile {
  normalized: string;
  phrases: QueryPhrase[];
  terms: QueryTerm[];
  totalTermWeight: number;
}

interface LexicalEvaluation {
  phraseScore: number;
  proximityScore: number;
  coverageRatio: number;
  titleScore: number;
  lexicalScore: number;
  matchedTermCount: number;
}

const MAX_RERANK_TERMS = 24;
const MAX_RERANK_PHRASES = 8;
const MAX_PASSAGE_SCAN_CHARS = 2_400;
const MAX_OCCURRENCES_PER_TERM = 16;
const MAX_QUERY_HINTS = 4;

// Stopwords aligned with `webRagIndex.ts` and `readingMemory.ts`.
const ZH_STOPWORDS = new Set([
  '我们', '你们', '他们', '自己', '什么', '怎么', '为什么', '一个', '没有',
  '不是', '就是', '这个', '那个', '这些', '那些', '但是', '可是', '因为',
  '所以', '如果', '虽然', '已经', '可以', '应该', '可能', '觉得', '知道',
  '时候', '地方', '这样', '那样', '现在', '以后', '以前', '还是', '或者',
  '而且', '并且', '以及', '一切', '有些', '一种', '一样', '非常', '开始',
  '其实', '不过', '只是', '一直', '一起', '出来', '起来', '下去', '过来',
  '请问', '帮我', '如何', '哪些', '怎样',
]);

const ZH_SINGLE_PARTICLES = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '着', '过', '得', '地', '和', '与', '或', '是', '在', '么',
]);

const ZH_GLUE_CHARS = new Set(['的', '了', '吗', '呢', '吧', '啊', '呀']);
const ZH_KEEP_GLUE_BIGRAMS = new Set(['目的', '的确']);

const JA_STOPWORDS = new Set([
  'です', 'ます', 'した', 'して', 'する', 'ある', 'いる', 'こと', 'これ',
  'それ', 'あれ', 'ため', 'から', 'まで', 'ない', 'など', 'ので', 'のに',
  'という', 'について', 'ました', 'ません', 'でした', 'とは',
]);

const JA_PARTICLES = new Set([
  'の', 'は', 'が', 'を', 'に', 'で', 'と', 'も', 'へ', 'や', 'か', 'ね', 'よ',
]);

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'were', 'they',
  'their', 'about', 'would', 'there', 'which', 'could', 'into', 'your', 'what',
  'when', 'where', 'been', 'will', 'more', 'some', 'than', 'then', 'them',
  'of', 'to', 'in', 'is', 'it', 'on', 'at', 'by', 'an', 'be', 'are', 'was', 'not',
  'how', 'does', 'do', 'did', 'why', 'who', 'can', 'has', 'had', 'its', 'or', 'as',
]);

const OUTER_PUNCT_RE = /^[\s?!。？！、，,.;:：；"'“”‘’「」『』《》()（）\[\]【】<>·—\-]+|[\s?!。？！、，,.;:：；"'“”‘’「」『』《》()（）\[\]【】<>·—\-]+$/g;
const QUOTED_PHRASE_RE = /"([^"\n]{2,80})"|“([^”\n]{2,80})”|「([^」\n]{2,80})」|『([^』\n]{2,80})』|《([^》\n]{2,80})》/g;
const CLAUSE_SPLIT_RE = /[,，.。?？!！;；:：、()（）\[\]【】/\\|]+/;
const QUESTION_PREFIX_RE = /^(?:请问|帮我(?:查|找|搜索|分析|解释|看看)?|什么是|为什么会有|为什么|如何理解|如何|怎么理解|怎么|what\s+(?:is|are)\s+(?:the\s+)?|how\s+(?:does|do)\s+(?:the\s+)?|explain\s+(?:the\s+)?|describe\s+(?:the\s+)?)/i;
const QUESTION_SUFFIX_RE = /(?:是什么意思|是什么|的意思|的含义|吗|呢|について|とは)$/;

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
  return (code >= 0x30a1 && code <= 0x30fa) || (code >= 0x30fd && code <= 0x30ff);
}

function isProlongedSoundMark(code: number): boolean {
  return code === 0x30fc;
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x41 && code <= 0x5a)
  );
}

function isPureAsciiAlnum(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (!isAsciiAlnumCode(text.charCodeAt(i))) return false;
  }
  return true;
}

function isUnicodeWordChar(ch: string, code: number): boolean {
  if (isAsciiAlnumCode(code)) return true;
  if (isHanCharCode(code) || isHiraganaCharCode(code) || isKatakanaCharCode(code) || isProlongedSoundMark(code)) {
    return false;
  }
  return /[\p{L}\p{N}]/u.test(ch);
}

function normalizeForSearch(text: string): string {
  if (!text) return '';
  return text.normalize('NFKC').toLowerCase().replace(/[\s\u00A0\u3000]+/g, ' ').trim();
}

function stripOuterPunct(text: string): string {
  return text.replace(OUTER_PUNCT_RE, '').trim();
}

function hasCjkOrKana(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isHanCharCode(code) || isHiraganaCharCode(code) || isKatakanaCharCode(code)) {
      return true;
    }
  }
  return false;
}

function isWordBoundaryMatch(text: string, index: number, length: number, checkStart: boolean, checkEnd: boolean): boolean {
  if (checkStart && index > 0 && isAsciiAlnumCode(text.charCodeAt(index - 1))) {
    return false;
  }
  const end = index + length;
  if (checkEnd && end < text.length && isAsciiAlnumCode(text.charCodeAt(end))) {
    return false;
  }
  return true;
}

function containsPhrase(haystack: string, phrase: QueryPhrase): boolean {
  if (!haystack || !phrase.text || phrase.text.length > haystack.length) return false;
  if (!phrase.isAsciiBounded) {
    return haystack.includes(phrase.text);
  }
  const checkStart = isAsciiAlnumCode(phrase.text.charCodeAt(0));
  const checkEnd = isAsciiAlnumCode(phrase.text.charCodeAt(phrase.text.length - 1));
  let from = 0;
  while (from <= haystack.length - phrase.text.length) {
    const pos = haystack.indexOf(phrase.text, from);
    if (pos < 0) return false;
    if (isWordBoundaryMatch(haystack, pos, phrase.text.length, checkStart, checkEnd)) {
      return true;
    }
    from = pos + 1;
  }
  return false;
}

function findTermOccurrences(
  haystack: string,
  term: QueryTerm,
  tid: number,
  out: Array<{ pos: number; end: number; tid: number }>,
): boolean {
  if (!haystack || !term.text || term.text.length > haystack.length) return false;
  let found = false;
  let count = 0;
  let from = 0;
  const len = term.text.length;
  while (from <= haystack.length - len && count < MAX_OCCURRENCES_PER_TERM) {
    const pos = haystack.indexOf(term.text, from);
    if (pos < 0) break;
    if (!term.isAsciiWord || isWordBoundaryMatch(haystack, pos, len, true, true)) {
      out.push({ pos, end: pos + len, tid });
      found = true;
      count += 1;
      from = pos + (term.isAsciiWord ? len : 1);
    } else {
      from = pos + 1;
    }
  }
  return found;
}

function containsTerm(haystack: string, term: QueryTerm): boolean {
  if (!haystack || !term.text || term.text.length > haystack.length) return false;
  if (!term.isAsciiWord) return haystack.includes(term.text);
  let from = 0;
  const len = term.text.length;
  while (from <= haystack.length - len) {
    const pos = haystack.indexOf(term.text, from);
    if (pos < 0) return false;
    if (isWordBoundaryMatch(haystack, pos, len, true, true)) return true;
    from = pos + 1;
  }
  return false;
}

function trimJapaneseParticles(run: string): string {
  let start = 0;
  let end = run.length;
  while (start < end && JA_PARTICLES.has(run[start]!)) start += 1;
  while (end > start && JA_PARTICLES.has(run[end - 1]!)) end -= 1;
  return run.slice(start, end);
}

function extractTermsFromNormalized(normalized: string, filterStopwords: boolean): QueryTerm[] {
  const seen = new Set<string>();
  const terms: QueryTerm[] = [];

  const pushTerm = (text: string, isAsciiWord: boolean, weight: number) => {
    if (!text || seen.has(text) || terms.length >= MAX_RERANK_TERMS) return;
    seen.add(text);
    terms.push({ text, isAsciiWord, weight });
  };

  let hanRun = '';
  let hiraganaRun = '';
  let katakanaRun = '';
  let wordRun = '';

  const flushHan = () => {
    if (!hanRun) return;
    const n = hanRun.length;
    if (n === 1) {
      if (!filterStopwords || !ZH_SINGLE_PARTICLES.has(hanRun)) {
        pushTerm(hanRun, false, 0.75);
      }
    } else if (n === 2) {
      const hasGlue = ZH_GLUE_CHARS.has(hanRun[0]!) || ZH_GLUE_CHARS.has(hanRun[1]!);
      if (!filterStopwords || (!ZH_STOPWORDS.has(hanRun) && (!hasGlue || ZH_KEEP_GLUE_BIGRAMS.has(hanRun)))) {
        pushTerm(hanRun, false, 1.0);
      }
    } else {
      for (let i = 0; i < n - 1; i += 1) {
        const gram = hanRun.slice(i, i + 2);
        const hasGlue = ZH_GLUE_CHARS.has(gram[0]!) || ZH_GLUE_CHARS.has(gram[1]!);
        if (filterStopwords) {
          if (ZH_STOPWORDS.has(gram)) continue;
          if (hasGlue && !ZH_KEEP_GLUE_BIGRAMS.has(gram)) continue;
        }
        pushTerm(gram, false, 1.0);
      }
    }
    hanRun = '';
  };

  const flushKatakana = () => {
    if (!katakanaRun) return;
    const clean = katakanaRun.replace(/^ー+|ー+$/g, '');
    if (clean.length >= 2) {
      if (!filterStopwords || !JA_STOPWORDS.has(clean)) {
        pushTerm(clean.slice(0, 24), false, 1.25);
      }
    }
    katakanaRun = '';
  };

  const flushHiragana = () => {
    if (!hiraganaRun) return;
    const clean = filterStopwords ? trimJapaneseParticles(hiraganaRun) : hiraganaRun;
    if (clean.length >= 2 && (!filterStopwords || !JA_STOPWORDS.has(clean))) {
      if (clean.length <= 8) {
        pushTerm(clean, false, 1.0);
      } else {
        for (let i = 0; i < clean.length - 1; i += 1) {
          const gram = clean.slice(i, i + 2);
          if (!filterStopwords || !JA_STOPWORDS.has(gram)) {
            pushTerm(gram, false, 0.9);
          }
        }
      }
    }
    hiraganaRun = '';
  };

  const flushWord = () => {
    if (!wordRun) return;
    if (wordRun.length >= 2 && (!filterStopwords || !EN_STOPWORDS.has(wordRun))) {
      const ascii = isPureAsciiAlnum(wordRun);
      pushTerm(wordRun, ascii, wordRun.length >= 4 ? 1.25 : 1.0);
    }
    wordRun = '';
  };

  const flushAll = () => {
    flushHan();
    flushKatakana();
    flushHiragana();
    flushWord();
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const code = normalized.charCodeAt(i);
    if (isHanCharCode(code)) {
      flushKatakana();
      flushHiragana();
      flushWord();
      hanRun += ch;
    } else if (isKatakanaCharCode(code) || (isProlongedSoundMark(code) && katakanaRun.length > 0)) {
      flushHan();
      flushHiragana();
      flushWord();
      katakanaRun += ch;
    } else if (isHiraganaCharCode(code) || (isProlongedSoundMark(code) && hiraganaRun.length > 0)) {
      flushHan();
      flushKatakana();
      flushWord();
      hiraganaRun += ch;
    } else if (isUnicodeWordChar(ch, code)) {
      flushHan();
      flushKatakana();
      flushHiragana();
      wordRun += ch;
    } else {
      flushAll();
    }
  }
  flushAll();

  return terms;
}

function phraseSpecificity(phrase: string, fullLength: number, isQuoted: boolean, isFull: boolean): number {
  const cjk = hasCjkOrKana(phrase);
  const words = phrase.split(' ').filter(Boolean);
  const isStrongUnit = isQuoted || words.length >= 2 || (cjk && phrase.length >= 3);
  if (isFull) {
    return isStrongUnit ? 1.0 : 0.42;
  }
  if (isQuoted) {
    return isStrongUnit ? 0.96 : 0.55;
  }
  if (!isStrongUnit) {
    return 0.35;
  }
  const ratio = Math.min(1, phrase.length / Math.max(phrase.length, fullLength));
  return Math.min(0.92, 0.58 + 0.34 * ratio);
}

function buildQueryProfile(rawQuery: string): QueryProfile {
  const normalizedRaw = normalizeForSearch(rawQuery);
  const normalized = stripOuterPunct(normalizedRaw);
  if (!normalized) {
    return { normalized: '', phrases: [], terms: [], totalTermWeight: 0 };
  }

  const phrases: QueryPhrase[] = [];
  const seenPhrases = new Set<string>();
  const addPhrase = (candidate: string, isQuoted: boolean, isFull: boolean) => {
    const cleaned = stripOuterPunct(normalizeForSearch(candidate));
    if (cleaned.length < 2 || cleaned.length > 80) return;
    if (seenPhrases.has(cleaned) || phrases.length >= MAX_RERANK_PHRASES) return;
    if (!isQuoted && !isFull && EN_STOPWORDS.has(cleaned)) return;
    if (!isQuoted && !isFull && ZH_STOPWORDS.has(cleaned)) return;
    seenPhrases.add(cleaned);
    const isAsciiBounded =
      isAsciiAlnumCode(cleaned.charCodeAt(0)) || isAsciiAlnumCode(cleaned.charCodeAt(cleaned.length - 1));
    phrases.push({
      text: cleaned,
      isAsciiBounded,
      specificity: phraseSpecificity(cleaned, normalized.length, isQuoted, isFull),
    });
  };

  // 1. Preserve explicitly quoted phrases first.
  QUOTED_PHRASE_RE.lastIndex = 0;
  for (const match of rawQuery.matchAll(QUOTED_PHRASE_RE)) {
    const extracted = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (extracted) addPhrase(extracted, true, false);
  }

  // 2. Preserve full normalized query as primary contiguous exact phrase.
  addPhrase(normalized, false, true);

  // 3. Extract longest core concept phrases from clauses (stripping question wrappers).
  const clauses = normalized.split(CLAUSE_SPLIT_RE);
  for (const rawClause of clauses) {
    const clause = stripOuterPunct(rawClause);
    if (clause.length < 2) continue;
    const stripped = stripOuterPunct(
      clause.replace(QUESTION_PREFIX_RE, '').replace(QUESTION_SUFFIX_RE, ''),
    );
    if (stripped.length >= 2 && stripped !== normalized) {
      addPhrase(stripped, false, false);
    }

    // Contiguous multi-word non-stopword Latin concept spans (e.g. "dark forest hypothesis").
    const latinWords = stripped.split(/[^a-z0-9]+/).filter(Boolean);
    let currentSpan: string[] = [];
    const flushLatinSpan = () => {
      if (currentSpan.length >= 2) {
        addPhrase(currentSpan.slice(0, 6).join(' '), false, false);
      }
      currentSpan = [];
    };
    for (const w of latinWords) {
      if (w.length >= 2 && !EN_STOPWORDS.has(w)) {
        currentSpan.push(w);
      } else {
        flushLatinSpan();
      }
    }
    flushLatinSpan();

    // Contiguous Han/Katakana concept spans split on Chinese glue particles.
    for (const match of stripped.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u30a1-\u30fa\u30fc-\u30ff]{3,20}/g)) {
      const span = match[0];
      const parts = span.split(/[的了吗呢吧啊呀]+/);
      for (const part of parts) {
        if (part.length >= 3) {
          addPhrase(part, false, false);
        }
      }
    }
  }

  phrases.sort((a, b) => b.specificity - a.specificity || b.text.length - a.text.length);

  let terms = extractTermsFromNormalized(normalized, true);
  if (terms.length === 0) {
    terms = extractTermsFromNormalized(normalized, false);
  }
  const totalTermWeight = terms.reduce((sum, t) => sum + t.weight, 0);

  return {
    normalized,
    phrases,
    terms,
    totalTermWeight,
  };
}

function computeMinimumSpanProximity(
  occurrences: Array<{ pos: number; end: number; tid: number }>,
  terms: ReadonlyArray<QueryTerm>,
  matchedDistinctCount: number,
  bodyCoverageRatio: number,
): number {
  if (matchedDistinctCount < 2 || occurrences.length < 2) return 0;

  occurrences.sort((a, b) => a.pos - b.pos || a.end - b.end);

  // Verify at least 2 non-overlapping term occurrences exist so overlapping bigrams of a
  // single 3-character CJK word (e.g. "叶文" + "文洁") cannot spoof multi-term proximity.
  let nonOverlapping = 0;
  let lastDisjointEnd = -1;
  for (const occ of occurrences) {
    if (occ.pos >= lastDisjointEnd) {
      nonOverlapping += 1;
      lastDisjointEnd = occ.end;
    }
  }
  if (nonOverlapping < 2) return 0;

  // Classic O(M) two-pointer sliding window for minimum span covering all matched terms.
  const counts = new Int32Array(terms.length);
  let covered = 0;
  let left = 0;
  let bestFullSpan = Number.POSITIVE_INFINITY;
  let matchedCharBudget = 0;
  const seenTid = new Uint8Array(terms.length);
  for (const occ of occurrences) {
    if (!seenTid[occ.tid]) {
      seenTid[occ.tid] = 1;
      matchedCharBudget += terms[occ.tid]!.text.length;
    }
  }

  for (let right = 0; right < occurrences.length; right += 1) {
    const rOcc = occurrences[right]!;
    if (counts[rOcc.tid] === 0) covered += 1;
    counts[rOcc.tid] += 1;

    while (covered === matchedDistinctCount && left <= right) {
      const lOcc = occurrences[left]!;
      // Window span covers from earliest start to furthest end within [left..right].
      let maxEnd = rOcc.end;
      for (let k = right - 1; k >= left && occurrences[k]!.pos + 24 > maxEnd; k -= 1) {
        if (occurrences[k]!.end > maxEnd) maxEnd = occurrences[k]!.end;
      }
      const span = maxEnd - lOcc.pos;
      if (span < bestFullSpan) bestFullSpan = span;

      counts[lOcc.tid] -= 1;
      if (counts[lOcc.tid] === 0) covered -= 1;
      left += 1;
    }
  }

  // Tightest non-overlapping pair of distinct terms in O(M) linear pass.
  let minPairGap = Number.POSITIVE_INFINITY;
  let lastA: { pos: number; end: number; tid: number } | null = null;
  let lastB: { pos: number; end: number; tid: number } | null = null;
  for (const occ of occurrences) {
    if (lastA && lastA.tid !== occ.tid && lastA.end <= occ.pos) {
      const gap = occ.pos - lastA.end;
      if (gap < minPairGap) minPairGap = gap;
    }
    if (lastB && lastB.tid !== occ.tid && lastB.end <= occ.pos) {
      const gap = occ.pos - lastB.end;
      if (gap < minPairGap) minPairGap = gap;
    }
    if (!lastA || lastA.tid === occ.tid) {
      lastA = occ;
    } else {
      lastB = lastA;
      lastA = occ;
    }
  }

  const fullExcessGap = Number.isFinite(bestFullSpan)
    ? Math.max(0, bestFullSpan - matchedCharBudget)
    : Number.POSITIVE_INFINITY;
  const fullTightness = Number.isFinite(fullExcessGap) ? 1 / (1 + fullExcessGap / 70) : 0;
  const pairTightness = Number.isFinite(minPairGap) ? 1 / (1 + minPairGap / 60) : fullTightness;

  const rawProximity = 0.75 * fullTightness + 0.25 * pairTightness;
  return rawProximity * Math.sqrt(Math.max(0, Math.min(1, bodyCoverageRatio)));
}

function evaluateTitleAlignment(profile: QueryProfile, chapterTitleNorm: string, bookTitleNorm: string): number {
  if (!chapterTitleNorm && !bookTitleNorm) return 0;

  let chapterScore = 0;
  if (chapterTitleNorm) {
    for (const phrase of profile.phrases) {
      if (containsPhrase(chapterTitleNorm, phrase)) {
        chapterScore = Math.max(chapterScore, Math.min(1.0, 0.55 + 0.45 * phrase.specificity));
        break;
      }
    }
    if (profile.totalTermWeight > 0) {
      let matchedWeight = 0;
      for (const term of profile.terms) {
        if (containsTerm(chapterTitleNorm, term)) matchedWeight += term.weight;
      }
      chapterScore = Math.max(chapterScore, 0.85 * (matchedWeight / profile.totalTermWeight));
    }
  }

  let bookScore = 0;
  if (bookTitleNorm) {
    for (const phrase of profile.phrases) {
      if (containsPhrase(bookTitleNorm, phrase)) {
        bookScore = Math.max(bookScore, Math.min(0.6, 0.35 + 0.25 * phrase.specificity));
        break;
      }
    }
    if (profile.totalTermWeight > 0) {
      let matchedWeight = 0;
      for (const term of profile.terms) {
        if (containsTerm(bookTitleNorm, term)) matchedWeight += term.weight;
      }
      bookScore = Math.max(bookScore, 0.42 * (matchedWeight / profile.totalTermWeight));
    }
  }

  return Math.min(1.0, Math.max(chapterScore, bookScore) + 0.15 * Math.min(chapterScore, bookScore));
}

function evaluateProfileAgainstHit(
  profile: QueryProfile,
  contentNorm: string,
  snippetNorm: string,
  chapterTitleNorm: string,
  bookTitleNorm: string,
): LexicalEvaluation {
  if (!profile.normalized || profile.terms.length === 0) {
    return {
      phraseScore: 0,
      proximityScore: 0,
      coverageRatio: 0,
      titleScore: 0,
      lexicalScore: 0,
      matchedTermCount: 0,
    };
  }

  // 1. Exact phrase / contiguous concept match bonus.
  let phraseScore = 0;
  for (const phrase of profile.phrases) {
    const inContent = containsPhrase(contentNorm, phrase);
    const inSnippet = containsPhrase(snippetNorm, phrase);
    if (inContent || inSnippet) {
      const candidate = Math.min(1.0, phrase.specificity + (inSnippet ? 0.04 : 0));
      if (candidate > phraseScore) phraseScore = candidate;
      if (phraseScore >= 1.0) break;
    }
  }

  // 2. Term coverage & occurrence collection for minimum-span proximity.
  const primaryText = contentNorm || snippetNorm;
  const occurrences: Array<{ pos: number; end: number; tid: number }> = [];
  let bodyMatchedWeight = 0;
  let bodyMatchedDistinct = 0;
  let totalMatchedWeight = 0;
  let matchedTermCount = 0;

  for (let tid = 0; tid < profile.terms.length; tid += 1) {
    const term = profile.terms[tid]!;
    const inPrimary = findTermOccurrences(primaryText, term, tid, occurrences);
    if (inPrimary) {
      bodyMatchedWeight += term.weight;
      bodyMatchedDistinct += 1;
      totalMatchedWeight += term.weight;
      matchedTermCount += 1;
    } else if (snippetNorm && primaryText !== snippetNorm && containsTerm(snippetNorm, term)) {
      totalMatchedWeight += term.weight * 0.95;
      matchedTermCount += 1;
    } else if (
      (chapterTitleNorm && containsTerm(chapterTitleNorm, term))
      || (bookTitleNorm && containsTerm(bookTitleNorm, term))
    ) {
      totalMatchedWeight += term.weight * 0.35;
    }
  }

  const bodyCoverageRatio = profile.totalTermWeight > 0
    ? Math.min(1.0, bodyMatchedWeight / profile.totalTermWeight)
    : 0;
  const coverageRatio = profile.totalTermWeight > 0
    ? Math.min(1.0, totalMatchedWeight / profile.totalTermWeight)
    : 0;

  // 3. Minimum-span proximity score.
  const proximityScore = computeMinimumSpanProximity(
    occurrences,
    profile.terms,
    bodyMatchedDistinct,
    bodyCoverageRatio,
  );

  // 4. Chapter / book title alignment bonus.
  const titleScore = evaluateTitleAlignment(profile, chapterTitleNorm, bookTitleNorm);

  // Normalized lexical sub-score in [0, 1] matching the composite weights (0.20 + 0.16 + 0.14 + 0.08 = 0.58).
  const lexicalScore =
    (0.20 * phraseScore + 0.16 * proximityScore + 0.14 * coverageRatio + 0.08 * titleScore) / 0.58;

  return {
    phraseScore,
    proximityScore,
    coverageRatio,
    titleScore,
    lexicalScore,
    matchedTermCount,
  };
}

function clampBaseScore(score: number | undefined): number {
  if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) return 0;
  return Math.min(0.99, score);
}

function calibrateHonestScore(
  hit: RagSearchResult,
  lexicalEvidence: number,
  hasQuery: boolean,
): number {
  const rawScore = clampBaseScore(hit.score);
  if (!hasQuery) {
    const bounded = rawScore > 0 ? rawScore : 0.01;
    return Math.round(Math.min(0.99, Math.max(0.01, bounded)) * 100) / 100;
  }

  const isSemanticOnly =
    hit.matchMode === 'vector'
    || (typeof hit.vectorScore === 'number' && hit.vectorScore >= 0.45 && hit.bm25Score <= 0);

  let calibrated: number;
  if (isSemanticOnly && lexicalEvidence < 0.05) {
    // Preserve honest pure-vector semantic scores without penalizing zero lexical overlap.
    calibrated = rawScore * 0.96;
  } else {
    // Anchored on base retrieval credibility so weak hits never inflate, while strong
    // exact-phrase + tight-proximity hits honestly edge above scattered matches.
    const credibilityCap = Math.min(0.99, rawScore + 0.22);
    calibrated = rawScore * 0.72 + lexicalEvidence * credibilityCap * 0.28;
  }

  return Math.round(Math.min(0.99, Math.max(0.01, calibrated)) * 100) / 100;
}

/**
 * Deterministic, cross-platform second-stage lexical + proximity reranker for Plip RAG hits.
 *
 * Combines base retrieval strength (`rawRrfScore` / `score`), exact phrase match bonus,
 * minimum-span term proximity, query term coverage, and chapter/book title alignment,
 * then applies soft chapter diversity with overflow backfill and honest score calibration.
 */
export function rerankRagHits(
  query: string,
  hits: ReadonlyArray<RagSearchResult>,
  options?: RagRerankOptions,
): RagSearchResult[] {
  if (hits.length === 0) return [];

  const topK = options?.topK !== undefined
    ? Math.max(0, Math.floor(options.topK))
    : hits.length;
  if (topK === 0) return [];

  const defaultMaxPerChapter = Math.max(2, Math.ceil(topK / 2));
  const maxPerChapter = options?.maxPerChapter !== undefined
    ? Math.max(1, Math.floor(options.maxPerChapter))
    : defaultMaxPerChapter;

  // Build query profiles for primary query + optional cross-lingual/supplemental hints.
  const variants: Array<{ profile: QueryProfile; weight: number }> = [];
  const seenNormalized = new Set<string>();
  const primaryProfile = buildQueryProfile(query);
  if (primaryProfile.normalized) {
    variants.push({ profile: primaryProfile, weight: 1.0 });
    seenNormalized.add(primaryProfile.normalized);
  }
  if (options?.queryHints?.length) {
    for (const rawHint of options.queryHints) {
      if (variants.length >= 1 + MAX_QUERY_HINTS) break;
      if (typeof rawHint !== 'string' || !rawHint.trim()) continue;
      const hintProfile = buildQueryProfile(rawHint);
      if (hintProfile.normalized && !seenNormalized.has(hintProfile.normalized)) {
        seenNormalized.add(hintProfile.normalized);
        variants.push({ profile: hintProfile, weight: 0.94 });
      }
    }
  }
  const hasQuery = variants.length > 0;

  // Find max positive rawRrfScore across candidates for relative base anchoring.
  let maxRawRrf = 0;
  for (const hit of hits) {
    if (typeof hit.rawRrfScore === 'number' && Number.isFinite(hit.rawRrfScore) && hit.rawRrfScore > maxRawRrf) {
      maxRawRrf = hit.rawRrfScore;
    }
  }

  interface ScoredCandidate {
    hit: RagSearchResult;
    rankSignal: number;
    lexicalEvidence: number;
    calibratedScore: number;
    rawScore: number;
    originalIndex: number;
  }

  const scored: ScoredCandidate[] = hits.map((hit, originalIndex) => {
    const rawScore = clampBaseScore(hit.score);
    const normRrf =
      maxRawRrf > 0 && typeof hit.rawRrfScore === 'number' && Number.isFinite(hit.rawRrfScore) && hit.rawRrfScore > 0
        ? hit.rawRrfScore / maxRawRrf
        : rawScore;
    const baseSignal = 0.55 * rawScore + 0.45 * normRrf;

    let bestWeightedLexical = 0;
    let bestRawLexical = 0;
    let secondBestLexical = 0;

    if (hasQuery) {
      const contentNorm = normalizeForSearch((hit.content || '').slice(0, MAX_PASSAGE_SCAN_CHARS));
      const snippetNorm = normalizeForSearch((hit.snippet || '').slice(0, 600));
      const chapterTitleNorm = normalizeForSearch(hit.chapterTitle || '');
      const bookTitleNorm = normalizeForSearch(hit.bookTitle || '');

      for (const variant of variants) {
        const evalResult = evaluateProfileAgainstHit(
          variant.profile,
          contentNorm,
          snippetNorm,
          chapterTitleNorm,
          bookTitleNorm,
        );
        const weighted = evalResult.lexicalScore * variant.weight;
        if (weighted > bestWeightedLexical) {
          secondBestLexical = bestWeightedLexical;
          bestWeightedLexical = weighted;
          bestRawLexical = evalResult.lexicalScore;
        } else if (weighted > secondBestLexical) {
          secondBestLexical = weighted;
        }
      }
    }

    const crossVariantBonus = secondBestLexical > 0 ? Math.min(0.03, secondBestLexical * 0.03) : 0;
    const lexicalEvidence = Math.min(1.0, bestRawLexical + crossVariantBonus);
    const rankSignal = hasQuery
      ? 0.42 * baseSignal + 0.58 * Math.min(1.0, bestWeightedLexical + crossVariantBonus)
      : baseSignal;
    const calibratedScore = calibrateHonestScore(hit, lexicalEvidence, hasQuery);

    return {
      hit,
      rankSignal,
      lexicalEvidence,
      calibratedScore,
      rawScore,
      originalIndex,
    };
  });

  scored.sort((a, b) => {
    if (b.rankSignal !== a.rankSignal) return b.rankSignal - a.rankSignal;
    if (b.lexicalEvidence !== a.lexicalEvidence) return b.lexicalEvidence - a.lexicalEvidence;
    if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
    return a.originalIndex - b.originalIndex;
  });

  // Soft chapter diversity with deterministic overflow backfill (so single-chapter books still return topK).
  const chapterCounts = new Map<string, number>();
  const selected: ScoredCandidate[] = [];
  const overflow: ScoredCandidate[] = [];

  for (const cand of scored) {
    if (selected.length >= topK) break;
    const chapterKey = `${cand.hit.bookId}\0${cand.hit.chapterIndex}`;
    const used = chapterCounts.get(chapterKey) ?? 0;
    if (used < maxPerChapter) {
      chapterCounts.set(chapterKey, used + 1);
      selected.push(cand);
    } else {
      overflow.push(cand);
    }
  }

  for (const cand of overflow) {
    if (selected.length >= topK) break;
    selected.push(cand);
  }

  return selected.map((cand) => ({
    ...cand.hit,
    score: cand.calibratedScore,
  }));
}
