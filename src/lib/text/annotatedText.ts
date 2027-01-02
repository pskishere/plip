import type { Annotation } from '../../types/book';
import type { TranslationLanguage } from '../ai/bookTranslation';

export interface TextSegment {
  text: string;
  start: number;
  end: number;
  annotation?: Annotation;
  endingThoughts: Annotation[];
}

export function buildAnnotatedSegments(text: string, annotations: Annotation[]): TextSegment[] {
  if (!text) return [];
  if (annotations.length === 0) {
    return [{ text, start: 0, end: text.length, endingThoughts: [] }];
  }

  const valid = annotations
    .map((a) => ({
      ...a,
      startOffset: Math.max(0, Math.min(text.length, a.startOffset)),
      endOffset: Math.max(0, Math.min(text.length, a.endOffset)),
    }))
    .filter((a) => a.endOffset > a.startOffset)
    .sort((a, b) => a.createdAt - b.createdAt);

  if (valid.length === 0) {
    return [{ text, start: 0, end: text.length, endingThoughts: [] }];
  }

  const boundaries = new Set<number>([0, text.length]);
  for (const a of valid) {
    boundaries.add(a.startOffset);
    boundaries.add(a.endOffset);
  }
  const sortedPoints = Array.from(boundaries).sort((a, b) => a - b);

  const segments: TextSegment[] = [];
  for (let i = 0; i < sortedPoints.length - 1; i++) {
    const start = sortedPoints[i];
    const end = sortedPoints[i + 1];
    if (end <= start) continue;

    const covering = valid.filter((a) => a.startOffset <= start && a.endOffset >= end);
    const chosen =
      covering.length > 0
        ? covering.reduce((best, cur) => {
            if (cur.thoughts.length > 0 && best.thoughts.length === 0) return cur;
            return cur.updatedAt >= best.updatedAt ? cur : best;
          })
        : undefined;

    const endingThoughts = valid.filter((a) => a.endOffset === end && a.thoughts.length > 0);
    segments.push({ text: text.slice(start, end), start, end, annotation: chosen, endingThoughts });
  }

  return segments;
}

export interface SelectionExtraction {
  chapterIndex?: number;
  blockIndex: number;
  translationLanguage?: TranslationLanguage;
  startOffset: number;
  endOffset: number;
  quote: string;
  fullBlockText: string;
  rect: DOMRect;
  spansBlocks: boolean;
  multiBlockQuote?: string;
}

const READER_TEXT_BLOCK_SELECTOR = '[data-block-idx][data-plain-text], [data-translation-for][data-plain-text]';
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

const IGNORED_READER_TEXT_SELECTOR =
  '[data-ignore-offset="true"], [data-plip-ui], [aria-hidden="true"], button, rt, rp';

function walkReaderText(blockEl: HTMLElement): TreeWalker {
  return document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.parentElement?.closest(IGNORED_READER_TEXT_SELECTOR)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
}

export function getFirstVisibleReaderTextOffset(block: HTMLElement, bounds: DOMRect): number | undefined {
  const walker = walkReaderText(block);
  const range = block.ownerDocument.createRange();
  const intersectsViewport = (end: number, node: Node) => {
    range.setEnd(node, end);
    return Array.from(range.getClientRects()).some(rect =>
      Math.min(rect.right, bounds.right) - Math.max(rect.left, bounds.left) > 1 &&
      Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top) > 2);
  };
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!length) continue;
    range.setStart(node, 0);
    if (intersectsViewport(length, node)) {
      // A prefix grows monotonically. Text-only ranges keep markers and
      // annotation controls out of the geometry and character offsets.
      let first = 1;
      let last = length;
      while (first < last) {
        const middle = (first + last) >>> 1;
        if (intersectsViewport(middle, node)) last = middle;
        else first = middle + 1;
      }
      return offset + first - 1;
    }
    offset += length;
  }
}

export function getTextOffsetInsideBlock(blockEl: HTMLElement, targetNode: Node, targetOffset: number): number {
  let offset = 0;
  const walker = walkReaderText(blockEl);
  let current = walker.nextNode();
  while (current) {
    if (current === targetNode) {
      return offset + targetOffset;
    }
    offset += current.textContent?.length ?? 0;
    current = walker.nextNode();
  }

  if (targetNode.nodeType === Node.ELEMENT_NODE) {
    const range = document.createRange();
    range.selectNodeContents(blockEl);
    try {
      range.setEnd(targetNode, targetOffset);
      const clone = range.cloneContents();
      clone.querySelectorAll(IGNORED_READER_TEXT_SELECTOR).forEach((el) => el.remove());
      return (clone.textContent ?? '').length;
    } catch {
      return offset;
    }
  }

  return offset;
}

interface SelectedBlockSlice {
  blockEl: HTMLElement;
  startOffset: number;
  endOffset: number;
  quote: string;
  fullText: string;
}

function getElementFromNode(node: Node): HTMLElement | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
}

function resolveBlockSlice(blockEl: HTMLElement, range: Range): SelectedBlockSlice | null {
  const fullText = blockEl.dataset.plainText ?? '';
  if (!fullText) return null;

  const startOffset = blockEl.contains(range.startContainer)
    ? Math.max(0, Math.min(fullText.length, getTextOffsetInsideBlock(blockEl, range.startContainer, range.startOffset)))
    : 0;

  const endOffset = blockEl.contains(range.endContainer)
    ? Math.max(startOffset, Math.min(fullText.length, getTextOffsetInsideBlock(blockEl, range.endContainer, range.endOffset)))
    : fullText.length;

  let s = startOffset;
  let e = endOffset;
  while (s < e && /\s/.test(fullText[s])) s++;
  while (e > s && /\s/.test(fullText[e - 1])) e--;

  if (s >= e) return null;
  return { blockEl, startOffset: s, endOffset: e, quote: fullText.slice(s, e), fullText };
}

function collectSelectedBlockSlices(readerRoot: HTMLElement, range: Range): SelectedBlockSlice[] {
  const startBlock = getElementFromNode(range.startContainer)?.closest<HTMLElement>(READER_TEXT_BLOCK_SELECTOR) ?? null;
  const endBlock = getElementFromNode(range.endContainer)?.closest<HTMLElement>(READER_TEXT_BLOCK_SELECTOR) ?? null;

  if (startBlock && endBlock && startBlock === endBlock && readerRoot.contains(startBlock)) {
    const slice = resolveBlockSlice(startBlock, range);
    return slice ? [slice] : [];
  }

  const slices: SelectedBlockSlice[] = [];
  const blocks = readerRoot.querySelectorAll<HTMLElement>(READER_TEXT_BLOCK_SELECTOR);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!range.intersectsNode(block)) continue;
    const slice = resolveBlockSlice(block, range);
    if (slice) slices.push(slice);
  }
  return slices;
}

function resolveSelectionContainer(
  roots: readonly (HTMLElement | null | undefined)[],
  range: Range,
): HTMLElement | null {
  const validRoots = roots.filter((root): root is HTMLElement => Boolean(root));
  if (validRoots.length === 0) return null;
  const ancestor = range.commonAncestorContainer;
  for (const root of validRoots) {
    if (root.contains(ancestor)) return root;
  }
  if (ancestor.nodeType === Node.ELEMENT_NODE) {
    const ancestorEl = ancestor as HTMLElement;
    if (validRoots.some((root) => ancestorEl.contains(root))) {
      return ancestorEl;
    }
  }
  return null;
}

function getRangeBoundingRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return rect;
  const rects = range.getClientRects();
  let top = Infinity;
  let left = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (r.width === 0 && r.height === 0) continue;
    top = Math.min(top, r.top);
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return Number.isFinite(top) ? new DOMRect(left, top, right - left, bottom - top) : null;
}

export function getReaderSelectionBlocks(
  readerRoot: HTMLElement | null | readonly (HTMLElement | null | undefined)[],
  range: Range,
) {
  const roots: readonly (HTMLElement | null | undefined)[] = Array.isArray(readerRoot)
    ? readerRoot
    : [readerRoot as HTMLElement | null];
  const container = resolveSelectionContainer(roots, range);
  if (!container) return null;

  const slices = collectSelectedBlockSlices(container, range);
  if (slices.length === 0) return null;

  const startBlock = slices[0].blockEl;
  const endBlock = slices[slices.length - 1].blockEl;
  const startTranslation = startBlock.hasAttribute('data-translation-for') ? startBlock : null;
  if (startTranslation && !startTranslation.lang) return null;

  return { startBlock, endBlock, startTranslation, slices };
}

export function extractSelectionFromReader(
  readerRoot: HTMLElement | null | readonly (HTMLElement | null | undefined)[],
): SelectionExtraction | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const blocks = getReaderSelectionBlocks(readerRoot, range);
  if (!blocks) return null;
  const { startBlock, endBlock, startTranslation, slices } = blocks;
  const firstSlice = slices[0];
  const blockIndex = Number(startBlock.dataset.translationFor ?? startBlock.dataset.blockIdx);
  if (Number.isNaN(blockIndex)) return null;

  const rect = getRangeBoundingRect(range) ?? startBlock.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const scrollChapterAttr = startBlock.closest<HTMLElement>('[data-scroll-chapter]')?.dataset.scrollChapter;
  const parsedChapter = scrollChapterAttr !== undefined ? Number(scrollChapterAttr) : NaN;
  const spansBlocks = endBlock !== startBlock;
  const multiBlockQuote = spansBlocks
    ? slices.map((slice) => slice.quote).join('\n').trim() || selection.toString().trim() || undefined
    : undefined;

  return {
    ...(Number.isFinite(parsedChapter) ? { chapterIndex: parsedChapter } : {}),
    blockIndex,
    ...(startTranslation ? { translationLanguage: startTranslation.lang as TranslationLanguage } : {}),
    startOffset: firstSlice.startOffset,
    endOffset: firstSlice.endOffset,
    quote: firstSlice.quote,
    fullBlockText: firstSlice.fullText,
    rect,
    spansBlocks,
    multiBlockQuote,
  };
}

export function getReaderTextBlock(
  readerRoot: HTMLElement | null,
  blockIndex: number,
  translationLanguage?: TranslationLanguage,
): HTMLElement | null {
  return readerRoot?.querySelector<HTMLElement>(translationLanguage
    ? `[data-translation-for="${blockIndex}"][lang="${CSS.escape(translationLanguage)}"]`
    : `[data-block-idx="${blockIndex}"]`) ?? null;
}

function getReaderTextRangeInBlock(
  block: HTMLElement | null,
  startOffset: number,
  endOffset: number,
): Range | null {
  if (!block || startOffset < 0 || endOffset <= startOffset) return null;

  const walker = walkReaderText(block);
  let offset = 0;
  let range: Range | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = offset + (node.textContent?.length ?? 0);
    if (!range && startOffset < end) {
      range = document.createRange();
      range.setStart(node, startOffset - offset);
    }
    if (range && endOffset <= end) {
      range.setEnd(node, endOffset - offset);
      return range;
    }
    offset = end;
  }
  return null;
}

export function getReaderTextRange(
  readerRoot: HTMLElement | null,
  blockIndex: number,
  startOffset: number,
  endOffset: number,
  translationLanguage?: TranslationLanguage,
): Range | null {
  const block = getReaderTextBlock(readerRoot, blockIndex, translationLanguage);
  return getReaderTextRangeInBlock(block, startOffset, endOffset);
}

/**
 * Returns true when a single stationary touch / long-press on iOS WebKit
 * accidentally over-selected a huge chunk (e.g. a full paragraph or across
 * original + translation blocks) instead of a single word under the finger.
 */
export function isOverSelectedInitialTouch(selectedText: string, spansBlocks: boolean): boolean {
  if (spansBlocks) return true;
  const trimmed = selectedText.trim();
  if (!trimmed) return false;
  if (CJK_SCRIPT_RE.test(trimmed)) {
    return trimmed.length > 14;
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length >= 4 || trimmed.length > 32;
}

type WordSegmenter = { segment(input: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }> };
const wordSegmenterCache = new Map<string, WordSegmenter>();

/**
 * Resolves a single natural word boundary around `offset` inside `text`
 * using `Intl.Segmenter` when available, with a CJK/Unicode fallback.
 */
function getWordOffsetsAtOffset(
  text: string,
  offset: number,
  lang?: string,
): { startOffset: number; endOffset: number } | null {
  if (!text) return null;
  const clamped = Math.max(0, Math.min(text.length - 1, offset >= text.length ? text.length - 1 : offset));

  const SegmenterCtor = (Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' },
    ) => WordSegmenter;
  }).Segmenter;

  if (typeof SegmenterCtor === 'function') {
    try {
      const locale = lang || (CJK_SCRIPT_RE.test(text) ? 'zh-CN' : 'en');
      let segmenter = wordSegmenterCache.get(locale);
      if (!segmenter) {
        segmenter = new SegmenterCtor(locale, { granularity: 'word' });
        if (wordSegmenterCache.size >= 16) wordSegmenterCache.clear();
        wordSegmenterCache.set(locale, segmenter);
      }
      const segments = Array.from(segmenter.segment(text));
      let hitIndex = segments.findIndex((seg) => clamped >= seg.index && clamped < seg.index + seg.segment.length);
      if (hitIndex === -1 && segments.length > 0) hitIndex = segments.length - 1;
      if (hitIndex >= 0) {
        const hit = segments[hitIndex];
        if (hit.isWordLike) {
          return { startOffset: hit.index, endOffset: hit.index + hit.segment.length };
        }
        // Finger landed on punctuation or whitespace: snap to the nearest adjacent word-like token.
        const prev = hitIndex > 0 ? segments[hitIndex - 1] : null;
        const next = hitIndex + 1 < segments.length ? segments[hitIndex + 1] : null;
        const prevWord = prev?.isWordLike ? prev : null;
        const nextWord = next?.isWordLike ? next : null;
        const chosen = prevWord && nextWord
          ? (clamped - (prevWord.index + prevWord.segment.length) <= nextWord.index - clamped ? prevWord : nextWord)
          : (prevWord ?? nextWord);
        if (chosen) {
          return { startOffset: chosen.index, endOffset: chosen.index + chosen.segment.length };
        }
      }
    } catch {
      // Fall back to lightweight regex segmentation below.
    }
  }

  const char = text[clamped];
  if (CJK_SCRIPT_RE.test(char)) {
    const startOffset = clamped;
    const endOffset = Math.min(text.length, clamped + (clamped + 1 < text.length && CJK_SCRIPT_RE.test(text[clamped + 1]) ? 2 : 1));
    return { startOffset, endOffset };
  }

  if (/[\p{L}\p{N}_'-]/u.test(char)) {
    let startOffset = clamped;
    let endOffset = clamped + 1;
    while (startOffset > 0 && /[\p{L}\p{N}_'-]/u.test(text[startOffset - 1])) startOffset--;
    while (endOffset < text.length && /[\p{L}\p{N}_'-]/u.test(text[endOffset])) endOffset++;
    return { startOffset, endOffset };
  }

  // Fallback for standalone punctuation / symbol: expand to nearest non-whitespace char.
  let idx = clamped;
  while (idx < text.length && /\s/.test(text[idx])) idx++;
  if (idx >= text.length) {
    idx = clamped;
    while (idx > 0 && /\s/.test(text[idx])) idx--;
  }
  return /\s/.test(text[idx] ?? '') ? null : { startOffset: idx, endOffset: Math.min(text.length, idx + 1) };
}

/**
 * Maps a viewport touch point `(clientX, clientY)` inside the reader to a DOM
 * Range covering the single word under that point.
 */
export function getWordRangeAtPoint(
  roots: readonly (HTMLElement | null | undefined)[],
  clientX: number,
  clientY: number,
): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let nodeOffset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const caret = doc.caretRangeFromPoint(clientX, clientY);
    if (caret) {
      node = caret.startContainer;
      nodeOffset = caret.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      nodeOffset = pos.offset;
    }
  }
  if (!node) return null;

  const block = getElementFromNode(node)?.closest<HTMLElement>(READER_TEXT_BLOCK_SELECTOR) ?? null;
  if (!block || !block.dataset.plainText) return null;
  const inReader = roots.some((root) => root?.contains(block));
  if (!inReader) return null;

  const offset = getTextOffsetInsideBlock(block, node, nodeOffset);
  const word = getWordOffsetsAtOffset(block.dataset.plainText, offset, block.lang || undefined);
  if (!word) return null;
  return getReaderTextRangeInBlock(block, word.startOffset, word.endOffset);
}

const SENTENCE_END_RE = /(?:[。！？!?]+|\.{2,}|…+|\.(?=$|[\s”"’'」』）】》〉»\)\]]))[。！？!?…”"’'」』）】》〉»\)\]]*|\r\n?|\n/g;
const TITLE_ABBREVIATION_RE = /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof|Rev|Fr|St|Capt|Col|Lt|Gen|Sgt|Hon|vs|e\.g|i\.e)\.$/i;
const INITIALS_RE = /(?:^|[^\p{L}\p{N}.])(?:[A-Z]\.)+$/u;

/** Expands a selection to sentence boundaries inside the same text block. */
export function snapOffsetsToSentence(
  fullText: string,
  startOffset: number,
  endOffset: number
): { startOffset: number; endOffset: number; quote: string } {
  let start = 0;
  let end = fullText.length;
  for (const match of fullText.matchAll(SENTENCE_END_RE)) {
    const boundary = match.index + match[0].length;
    if (match[0] === '.') {
      const preceding = fullText.slice(start, boundary);
      if (TITLE_ABBREVIATION_RE.test(preceding) || INITIALS_RE.test(preceding)) continue;
    }
    if (boundary <= startOffset) {
      start = boundary;
    } else if (boundary >= endOffset) {
      end = boundary;
      break;
    }
  }

  while (start < startOffset && /\s/.test(fullText[start])) start++;
  while (end > endOffset && /\s/.test(fullText[end - 1])) end--;
  return { startOffset: start, endOffset: end, quote: fullText.slice(start, end) };
}
