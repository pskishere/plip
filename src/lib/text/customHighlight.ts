export interface TextOffsetInterval {
  start: number;
  end: number;
}

let cachedSupport: boolean | null = null;

export function supportsCustomHighlightApi(): boolean {
  if (cachedSupport !== null) return cachedSupport;
  cachedSupport =
    typeof window !== 'undefined' &&
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof Highlight !== 'undefined';
  return cachedSupport;
}

const IGNORED_HIGHLIGHT_ANCESTOR_SELECTOR =
  'button, [data-plip-ui], [data-ignore-offset="true"], [aria-hidden="true"], rt, rp';

/**
 * Maps UTF-16 character intervals against a block element's plain text into native DOM Ranges
 * grouped per input interval without mutating DOM nodes or disrupting active text selection.
 *
 * Each interval may split into multiple Ranges around ignored inline UI nodes (such as `<rt>`
 * ruby annotations, inline gloss badges, thought counters, and footnote buttons) so highlight
 * painters never cover them while still knowing which fragments belong to the same match.
 */
export function buildRangeGroupsInBlock(
  blockEl: Element,
  intervals: readonly TextOffsetInterval[],
): Range[][] {
  if (!intervals.length) return [];
  const textNodes: Array<{ node: Text; start: number; end: number; group: number }> = [];
  let runGroup = 0;
  let cursor = 0;
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const len = node.nodeValue?.length ?? 0;
      if (len === 0) return NodeFilter.FILTER_SKIP;
      if (parent.closest(IGNORED_HIGHLIGHT_ANCESTOR_SELECTOR)) {
        runGroup += 1;
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current: Node | null;
  while ((current = walker.nextNode())) {
    const textNode = current as Text;
    const len = textNode.nodeValue?.length ?? 0;
    if (len > 0) {
      textNodes.push({ node: textNode, start: cursor, end: cursor + len, group: runGroup });
      cursor += len;
    }
  }
  if (!textNodes.length) return [];

  const groups: Range[][] = [];
  for (const { start, end } of intervals) {
    if (end <= start || start >= cursor) continue;
    const clampedEnd = Math.min(end, cursor);

    const ranges: Range[] = [];
    let activeGroup = -1;
    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;

    const flush = () => {
      if (!startNode || !endNode) return;
      try {
        const range = document.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(endNode, endOffset);
        ranges.push(range);
      } catch {
        // Ignore stale range errors if DOM changed mid-frame.
      }
      startNode = null;
      endNode = null;
    };

    for (const entry of textNodes) {
      if (entry.end <= start) continue;
      if (entry.start >= clampedEnd) break;
      const segStart = Math.max(start, entry.start) - entry.start;
      const segEnd = Math.min(clampedEnd, entry.end) - entry.start;
      if (segEnd <= segStart) continue;

      if (startNode && entry.group !== activeGroup) {
        flush();
      }
      if (!startNode) {
        activeGroup = entry.group;
        startNode = entry.node;
        startOffset = segStart;
      }
      endNode = entry.node;
      endOffset = segEnd;
    }
    flush();
    if (ranges.length > 0) groups.push(ranges);
  }
  return groups;
}

/**
 * Maps UTF-16 character intervals against a block element's plain text into a flat list of
 * native DOM Ranges without mutating DOM nodes or disrupting active text selection.
 */
export function buildRangesInBlock(
  blockEl: Element,
  intervals: readonly TextOffsetInterval[],
): Range[] {
  const groups = buildRangeGroupsInBlock(blockEl, intervals);
  if (groups.length === 0) return [];
  if (groups.length === 1) return groups[0];
  const flat: Range[] = [];
  for (const group of groups) {
    for (const range of group) flat.push(range);
  }
  return flat;
}

/**
 * Builds a single bounding Range covering from the start of the first range to the end of
 * the last range for layout/scroll geometry without using it as a highlight paint target.
 */
export function buildSpanningRange(ranges: readonly Range[]): Range | null {
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  if (!first || !last) return null;
  if (first === last) return first;
  try {
    const range = document.createRange();
    range.setStart(first.startContainer, first.startOffset);
    range.setEnd(last.endContainer, last.endOffset);
    return range;
  } catch {
    return first;
  }
}

export function setCustomHighlight(name: string, ranges: Range[]): void {
  if (!supportsCustomHighlightApi()) return;
  const registry = (CSS as unknown as { highlights: Map<string, Highlight> }).highlights;
  if (ranges.length === 0) {
    registry.delete(name);
    return;
  }
  try {
    registry.set(name, new Highlight(...ranges));
  } catch {
    registry.delete(name);
  }
}

export function clearCustomHighlight(name: string): void {
  if (!supportsCustomHighlightApi()) return;
  const registry = (CSS as unknown as { highlights: Map<string, Highlight> }).highlights;
  registry.delete(name);
}
