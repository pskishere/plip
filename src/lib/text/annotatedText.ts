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

function walkReaderText(blockEl: HTMLElement): TreeWalker {
  return document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.parentElement?.closest('[data-ignore-offset="true"]')) {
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
      clone.querySelectorAll('[data-ignore-offset="true"]').forEach((el) => el.remove());
      return (clone.textContent ?? '').length;
    } catch {
      return offset;
    }
  }

  return offset;
}

export function getReaderSelectionBlocks(readerRoot: HTMLElement | null, range: Range) {
  if (!readerRoot?.contains(range.commonAncestorContainer)) return null;
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement;

  const startTranslation = startEl?.closest<HTMLElement>('[data-translation-for]') ?? null;
  const endTranslation = endEl?.closest<HTMLElement>('[data-translation-for]') ?? null;
  if (startTranslation !== endTranslation || (startTranslation && !startTranslation.lang)) return null;

  const startBlock = startTranslation ?? startEl?.closest<HTMLElement>('[data-block-idx]');
  const endBlock = endTranslation ?? endEl?.closest<HTMLElement>('[data-block-idx]');
  if (!startBlock?.dataset.plainText) return null;
  return { startBlock, endBlock, startTranslation };
}

export function extractSelectionFromReader(readerRoot: HTMLElement | null): SelectionExtraction | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const blocks = getReaderSelectionBlocks(readerRoot, range);
  if (!blocks) return null;
  const { startBlock, endBlock, startTranslation } = blocks;
  const blockEl = startBlock;
  const blockIndex = Number(blockEl.dataset.translationFor ?? blockEl.dataset.blockIdx);
  if (Number.isNaN(blockIndex)) return null;

  const fullText = blockEl.dataset.plainText ?? '';
  if (!fullText) return null;

  const startOffset = Math.max(
    0,
    Math.min(fullText.length, getTextOffsetInsideBlock(blockEl, range.startContainer, range.startOffset))
  );

  let endOffset: number;
  if (endBlock && endBlock === blockEl) {
    endOffset = Math.max(
      startOffset,
      Math.min(fullText.length, getTextOffsetInsideBlock(blockEl, range.endContainer, range.endOffset))
    );
  } else {
    endOffset = fullText.length;
  }

  let s = startOffset;
  let e = endOffset;
  while (s < e && /\s/.test(fullText[s])) s++;
  while (e > s && /\s/.test(fullText[e - 1])) e--;

  const quote = fullText.slice(s, e);
  if (!quote || quote.length < 1) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const spansBlocks = endBlock !== startBlock;
  return {
    blockIndex,
    ...(startTranslation ? { translationLanguage: startTranslation.lang as TranslationLanguage } : {}),
    startOffset: s,
    endOffset: e,
    quote,
    fullBlockText: fullText,
    rect,
    spansBlocks,
    multiBlockQuote: spansBlocks ? selection.toString().trim() || undefined : undefined,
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

export function getReaderTextRange(
  readerRoot: HTMLElement | null,
  blockIndex: number,
  startOffset: number,
  endOffset: number,
  translationLanguage?: TranslationLanguage,
): Range | null {
  const block = getReaderTextBlock(readerRoot, blockIndex, translationLanguage);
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
