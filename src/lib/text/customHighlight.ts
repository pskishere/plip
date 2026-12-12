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

/**
 * Maps UTF-16 character intervals against a block element's plain text into native DOM Ranges
 * without mutating DOM nodes or disrupting active text selection.
 */
export function buildRangesInBlock(
  blockEl: Element,
  intervals: readonly TextOffsetInterval[],
): Range[] {
  if (!intervals.length) return [];
  const textNodes: Array<{ node: Text; start: number; end: number }> = [];
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('button, [data-plip-ui], [aria-hidden="true"]')) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && node.nodeValue.length > 0
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });

  let cursor = 0;
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const textNode = current as Text;
    const len = textNode.nodeValue?.length ?? 0;
    if (len > 0) {
      textNodes.push({ node: textNode, start: cursor, end: cursor + len });
      cursor += len;
    }
  }
  if (!textNodes.length) return [];

  const ranges: Range[] = [];
  for (const { start, end } of intervals) {
    if (end <= start || start >= cursor) continue;
    const clampedEnd = Math.min(end, cursor);
    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;

    for (const entry of textNodes) {
      if (!startNode && start >= entry.start && start < entry.end) {
        startNode = entry.node;
        startOffset = start - entry.start;
      }
      if (clampedEnd > entry.start && clampedEnd <= entry.end) {
        endNode = entry.node;
        endOffset = clampedEnd - entry.start;
        break;
      }
    }
    if (startNode && endNode) {
      try {
        const range = document.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(endNode, endOffset);
        ranges.push(range);
      } catch {
        // Ignore stale range errors if DOM changed mid-frame.
      }
    }
  }
  return ranges;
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
