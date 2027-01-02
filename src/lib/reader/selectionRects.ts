export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const IGNORED_SELECTION_ANCESTOR_SELECTOR =
  'button, [data-plip-ui], [data-ignore-offset="true"], [aria-hidden="true"], rt, rp';

const MIN_RECT_SIZE = 0.5;
/** Maximum horizontal gap (px) bridged when coalescing adjacent glyph rects on the same visual line. */
const SAME_LINE_GAP_PX = 6;

interface BoxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function isSameVisualLine(a: { top: number; bottom: number }, b: { top: number; bottom: number }): boolean {
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const minHeight = Math.min(a.bottom - a.top, b.bottom - b.top);
  if (minHeight <= 0) return false;
  return overlap >= minHeight * 0.55;
}

function touchesHorizontally(a: BoxRect, b: BoxRect, maxGapPx: number): boolean {
  return a.left <= b.right + maxGapPx && b.left <= a.right + maxGapPx;
}

/**
 * Merges horizontally adjacent or overlapping glyph client rects on the same visual line
 * into clean line-level highlight bars without bridging across wide inline gloss pills or
 * dual-column spread gutters.
 *
 * Uses strict total-order sorting (`left`, then `top`) before coalescing so slightly offset
 * baselines in side-by-side dual columns never violate comparator transitivity.
 */
export function mergeLineSelectionRects(
  rawRects: readonly SelectionRect[],
  maxGapPx: number = SAME_LINE_GAP_PX,
): SelectionRect[] {
  const valid: BoxRect[] = [];
  for (let i = 0; i < rawRects.length; i += 1) {
    const r = rawRects[i];
    if (r.width >= MIN_RECT_SIZE && r.height >= MIN_RECT_SIZE) {
      valid.push({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height });
    }
  }

  if (valid.length <= 1) {
    return valid.map((r) => ({ left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top }));
  }

  valid.sort((a, b) => a.left - b.left || a.top - b.top);

  const merged: BoxRect[] = [];
  for (const rect of valid) {
    let targetIndex = -1;
    for (let i = 0; i < merged.length; i += 1) {
      const existing = merged[i];
      if (isSameVisualLine(existing, rect) && touchesHorizontally(existing, rect, maxGapPx)) {
        if (targetIndex === -1) {
          existing.left = Math.min(existing.left, rect.left);
          existing.top = Math.min(existing.top, rect.top);
          existing.right = Math.max(existing.right, rect.right);
          existing.bottom = Math.max(existing.bottom, rect.bottom);
          targetIndex = i;
        } else {
          // Rect bridged two previously separate segments on the same visual line.
          const primary = merged[targetIndex];
          primary.left = Math.min(primary.left, existing.left);
          primary.top = Math.min(primary.top, existing.top);
          primary.right = Math.max(primary.right, existing.right);
          primary.bottom = Math.max(primary.bottom, existing.bottom);
          merged.splice(i, 1);
          i -= 1;
        }
      }
    }
    if (targetIndex === -1) {
      merged.push({ ...rect });
    }
  }

  merged.sort((a, b) => a.top - b.top || a.left - b.left);

  return merged.map((r) => ({
    left: r.left,
    top: r.top,
    width: r.right - r.left,
    height: r.bottom - r.top,
  }));
}

function pushClientRects(target: SelectionRect[], rects: ArrayLike<DOMRectReadOnly>): void {
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (r && r.width >= MIN_RECT_SIZE && r.height >= MIN_RECT_SIZE) {
      target.push({ left: r.left, top: r.top, width: r.width, height: r.height });
    }
  }
}

function resolveTextSliceInRange(range: Range, textNode: Text): [number, number] | null {
  const len = textNode.nodeValue?.length ?? 0;
  if (len === 0) return null;

  let startOffset: number;
  if (textNode === range.startContainer) {
    startOffset = range.startOffset;
  } else {
    const startCmp = range.comparePoint(textNode, 0);
    if (startCmp > 0) return null;
    startOffset = startCmp < 0 ? len : 0;
  }

  let endOffset: number;
  if (textNode === range.endContainer) {
    endOffset = range.endOffset;
  } else {
    const endCmp = range.comparePoint(textNode, len);
    if (endCmp < 0) return null;
    endOffset = endCmp > 0 ? 0 : len;
  }

  if (endOffset <= startOffset) return null;
  return [startOffset, endOffset];
}

function collectRawRectsForRange(
  range: Range,
  activeRoots: readonly HTMLElement[],
  rawRects: SelectionRect[],
): void {
  if (range.collapsed) return;
  if (!range.startContainer.isConnected || !range.endContainer.isConnected) return;

  // Fast path: range stays within a single body Text node.
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === 3
  ) {
    const textNode = range.startContainer as Text;
    const parent = textNode.parentElement;
    if (
      parent &&
      !parent.closest(IGNORED_SELECTION_ANCESTOR_SELECTOR) &&
      activeRoots.some((root) => root.contains(textNode))
    ) {
      pushClientRects(rawRects, range.getClientRects());
    }
    return;
  }

  const ancestor = range.commonAncestorContainer;
  const ancestorEl = ancestor.nodeType === 1 ? (ancestor as HTMLElement) : ancestor.parentElement;
  if (ancestorEl && ancestorEl.closest(IGNORED_SELECTION_ANCESTOR_SELECTOR)) {
    return;
  }

  const doc = activeRoots[0].ownerDocument ?? document;
  const subRange = doc.createRange();

  for (const root of activeRoots) {
    let intersects = false;
    try {
      intersects = range.intersectsNode(root);
    } catch {
      continue;
    }
    if (!intersects) continue;

    // Narrow the walk to the range's common ancestor when it sits inside this root,
    // avoiding scanning thousands of untouched chapter nodes on every drag frame.
    const walkRoot = ancestorEl && root.contains(ancestorEl) ? ancestorEl : root;
    const walker = doc.createTreeWalker(walkRoot, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || node.nodeValue.length === 0) return NodeFilter.FILTER_SKIP;
        if (parent.closest(IGNORED_SELECTION_ANCESTOR_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let current: Node | null;
    while ((current = walker.nextNode())) {
      const textNode = current as Text;
      let slice: [number, number] | null = null;
      try {
        slice = resolveTextSliceInRange(range, textNode);
      } catch {
        continue;
      }
      if (!slice) continue;
      try {
        subRange.setStart(textNode, slice[0]);
        subRange.setEnd(textNode, slice[1]);
        pushClientRects(rawRects, subRange.getClientRects());
      } catch {
        // Ignore stale node errors mid-layout.
      }
    }
  }
}

/**
 * Computes tight glyph-height selection rectangles for a DOM Range inside the reader roots.
 *
 * Unlike WebKit's native `::selection` and `::highlight(...)` painters (which stretch each
 * line's highlight up across large line-height / ruby leading gaps), per-text-node
 * `getClientRects()` hugs only the actual body text while excluding `<rt>` pinyin, inline
 * gloss badges, thought counters, and footnote buttons.
 */
export function collectTightSelectionRects(
  range: Range,
  roots: readonly (HTMLElement | null | undefined)[],
): SelectionRect[] {
  if (range.collapsed) return [];

  const activeRoots = roots.filter((root): root is HTMLElement => Boolean(root));
  if (activeRoots.length === 0) return [];

  const rawRects: SelectionRect[] = [];
  collectRawRectsForRange(range, activeRoots, rawRects);
  return mergeLineSelectionRects(rawRects);
}

/**
 * Computes tight glyph-height rectangles for grouped DOM Ranges (e.g., search hits or a single
 * TTS sentence split across `<ruby>` / inline UI boundaries).
 *
 * Ranges within the same group are merged horizontally across `<ruby>` boundaries so one logical
 * sentence or hit forms a smooth bar, while distinct groups stay separate so adjacent search hits
 * (e.g. `"the the"`) never fuse across the intervening space.
 */
export function collectTightRectsForRangeGroups(
  groups: readonly (readonly Range[])[],
  roots: readonly (HTMLElement | null | undefined)[],
): SelectionRect[] {
  if (groups.length === 0) return [];

  const activeRoots = roots.filter((root): root is HTMLElement => Boolean(root));
  if (activeRoots.length === 0) return [];

  const out: SelectionRect[] = [];
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g];
    if (group.length === 0) continue;
    const rawRects: SelectionRect[] = [];
    for (let i = 0; i < group.length; i += 1) {
      collectRawRectsForRange(group[i], activeRoots, rawRects);
    }
    if (rawRects.length === 0) continue;
    const merged = mergeLineSelectionRects(rawRects);
    for (let i = 0; i < merged.length; i += 1) {
      out.push(merged[i]);
    }
  }
  return out;
}

export interface HostRectMetrics {
  clientLeft: number;
  clientTop: number;
  scrollLeft: number;
  scrollTop: number;
  clientWidth: number;
  /** Visual horizontal transform scale of the host (`rect.width / offsetWidth`). Defaults to 1. */
  scaleX?: number;
  /** Visual vertical transform scale of the host (`rect.height / offsetHeight`). Defaults to 1. */
  scaleY?: number;
}

export interface ToHostLocalRectsOptions {
  isPaginatedMode: boolean;
  /** Subtle vertical breathing room (px) added above & below raw glyph bounds. Defaults to 1. */
  padY?: number;
}

/**
 * Translates viewport-space tight rects into overlay-host local coordinates, compensating
 * for any ancestor CSS transform scale (e.g. `.plip-reader-screen`'s `scale(0.86)` during
 * book-open flight), applying subtle vertical breathing room around glyphs, and culling
 * off-page rects in paginated mode.
 */
export function toHostLocalRects(
  rects: readonly SelectionRect[],
  hostRect: { left: number; top: number },
  hostMetrics: HostRectMetrics,
  { isPaginatedMode, padY = 1 }: ToHostLocalRectsOptions,
): SelectionRect[] {
  if (rects.length === 0) return [];

  const scaleX = hostMetrics.scaleX && hostMetrics.scaleX > 0.01 ? hostMetrics.scaleX : 1;
  const scaleY = hostMetrics.scaleY && hostMetrics.scaleY > 0.01 ? hostMetrics.scaleY : 1;
  const scrollX = isPaginatedMode ? 0 : hostMetrics.scrollLeft;
  const scrollY = isPaginatedMode ? 0 : hostMetrics.scrollTop;
  const cullMargin = 2;
  const maxRight = hostMetrics.clientWidth + cullMargin;

  const local: SelectionRect[] = [];
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    const left = (rect.left - hostRect.left) / scaleX - hostMetrics.clientLeft + scrollX;
    const width = rect.width / scaleX;
    if (isPaginatedMode && (left + width <= -cullMargin || left >= maxRight)) {
      continue;
    }
    const top = (rect.top - hostRect.top) / scaleY - hostMetrics.clientTop + scrollY - padY;
    const height = rect.height / scaleY + padY * 2;
    local.push({
      left,
      top,
      width,
      height,
    });
  }
  return local;
}

/**
 * Drops rects from `rects` that are already fully covered by any rect in `covering`
 * (within a small subpixel tolerance), avoiding double-blended paint when an active
 * search hit sits on top of the matching all-hits layer.
 */
export function subtractCoveredRects(
  rects: readonly SelectionRect[],
  covering: readonly SelectionRect[],
  tolerancePx: number = 1.5,
): SelectionRect[] {
  if (rects.length === 0 || covering.length === 0) return rects as SelectionRect[];

  return rects.filter((rect) => {
    const rRight = rect.left + rect.width;
    const rBottom = rect.top + rect.height;
    for (let i = 0; i < covering.length; i += 1) {
      const cover = covering[i];
      if (
        rect.left >= cover.left - tolerancePx &&
        rect.top >= cover.top - tolerancePx &&
        rRight <= cover.left + cover.width + tolerancePx &&
        rBottom <= cover.top + cover.height + tolerancePx
      ) {
        return false;
      }
    }
    return true;
  });
}
