import { startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';

/**
 * Segmented rendering for long chapters.
 *
 * A long chapter used to be rendered in one go: every paragraph became a DOM
 * node before the reader could show the first screen, and the whole chapter
 * stayed in the DOM afterwards. The chapter is now cut into segments, and only
 * the segments around the viewport are mounted. The ones further away stand in
 * as placeholders that keep the height they had, so the scroll geometry does
 * not move while the reader walks through the chapter.
 *
 * The reader keeps the segments it needs mounted: the paragraph being narrated,
 * the paragraph a search jumped to, and the one the book was opened at.
 */

export interface SegmentWindow {
  /** First mounted segment (inclusive). */
  start: number;
  /** Last mounted segment (exclusive). */
  end: number;
}

export interface ChapterSegment {
  index: number;
  /** First block of the segment (inclusive). */
  start: number;
  /** Last block of the segment (exclusive). */
  end: number;
  elements: ReactNode[];
}

interface UseChapterSegmentsOptions {
  /** The rendered blocks of the chapter, or null when the chapter is not segmented. */
  blocks: ReactNode[] | null;
  /** Blocks per segment. */
  segmentSize: number;
  /** Segments kept mounted above and below the viewport. */
  marginSegments: number;
  /** Blocks that must stay mounted wherever they are (narration, search hit). */
  pinnedBlocks: () => number[];
  /** The block the reader is about to scroll to, if any. */
  jumpBlock?: () => number | undefined;
  /** The block the book was opened at: everything above it mounts up front. */
  initialMountBlock?: number;
  /** Height of one block when nothing has been measured yet. */
  estimateBlockHeight: number;
  /** The scrolling viewport, used to work out which segments are on screen. */
  viewportRef: RefObject<HTMLElement | null>;
  /** Changes when the reader moves to another chapter. */
  chapterKey: string;
  /** Changes when typography or inline translation alters block heights (invalidates cached heights). */
  layoutKey?: string;
  /** Called when a block the reader points at has just been mounted. */
  onNeedsMount?: () => void;
  /** Called after the mounted segment window commits to the DOM (e.g. to refresh CSS Custom Highlights). */
  onWindowMounted?: () => void;
}

function initialWindowFor(
  segments: ChapterSegment[] | null,
  initialMountBlock: number | undefined,
  segmentSize: number,
): SegmentWindow {
  if (!segments || segments.length === 0) return { start: 0, end: 0 };
  const target = initialMountBlock === undefined ? -1 : Math.floor(initialMountBlock / segmentSize);
  return { start: 0, end: Math.min(segments.length, Math.max(1, target + 1)) };
}

function sameIndices(a: number[], b: number[]) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export function useChapterSegments({
  blocks,
  segmentSize,
  marginSegments,
  pinnedBlocks,
  jumpBlock,
  initialMountBlock,
  estimateBlockHeight,
  viewportRef,
  chapterKey,
  layoutKey = '',
  onNeedsMount,
  onWindowMounted,
}: UseChapterSegmentsOptions) {
  const segments = useMemo<ChapterSegment[] | null>(() => {
    if (!blocks || blocks.length === 0) return null;
    const count = Math.ceil(blocks.length / segmentSize);
    const out: ChapterSegment[] = [];
    for (let index = 0; index < count; index += 1) {
      const start = index * segmentSize;
      const end = Math.min(blocks.length, start + segmentSize);
      out.push({ index, start, end, elements: blocks.slice(start, end) });
    }
    return out;
  }, [blocks, segmentSize]);

  const segmentEls = useRef(new Map<number, HTMLElement>());
  /** Whether a segment really holds its blocks, rather than standing in for them. */
  const holdsBlocks = useCallback((index: number) => {
    const element = segmentEls.current.get(index);
    return !!element && element.childElementCount > 0;
  }, []);
  // The height each segment had the last time it was on screen. A segment that
  // is not mounted stands in with this height, so the text below it stays put.
  const segmentHeights = useRef(new Map<string, number>());
  const measuredBlockHeight = useRef(new Map<string, number>());
  const onWindowMountedRef = useRef(onWindowMounted);
  onWindowMountedRef.current = onWindowMounted;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const pinnedRef = useRef(pinnedBlocks);
  pinnedRef.current = pinnedBlocks;
  const jumpRef = useRef(jumpBlock);
  jumpRef.current = jumpBlock;

  // The window the reader moved to. Until it does, the chapter opens with the
  // segments above the place the book was left on.
  const [movedWindow, setMovedWindow] = useState<{ chapterKey: string; window: SegmentWindow } | null>(null);
  const liveWindow = useMemo<SegmentWindow>(() => {
    if (movedWindow && movedWindow.chapterKey === chapterKey) return movedWindow.window;
    return initialWindowFor(segments, initialMountBlock, segmentSize);
  }, [movedWindow, chapterKey, segments, initialMountBlock, segmentSize]);
  const liveWindowRef = useRef<SegmentWindow>(liveWindow);
  liveWindowRef.current = liveWindow;
  // The window the reader moved to last, kept apart from the window that is
  // rendered: the rendered one starts at the place the book was opened.
  const previousWindow = useRef<SegmentWindow>({ start: 0, end: 0 });
  // The last scroll position whose segments were actually measured. A short move
  // stays inside the off-screen margin, so the scroll frame can skip the walk.
  const geometrySample = useRef({ top: -1, height: 0, width: 0, ready: false });
  const previousLayoutKeyRef = useRef(layoutKey);
  if (previousLayoutKeyRef.current !== layoutKey) {
    previousLayoutKeyRef.current = layoutKey;
    segmentHeights.current.clear();
    measuredBlockHeight.current.clear();
    geometrySample.current = { top: -1, height: 0, width: 0, ready: false };
  }
  // Segments that are mounted on their own, away from the window, because the
  // reader points at them.
  const [pinnedSegments, setPinnedSegments] = useState<number[]>([]);
  const pinnedSegmentsRef = useRef<number[]>([]);

  const registerSegment = useCallback((index: number) => (element: HTMLElement | null) => {
    if (element) segmentEls.current.set(index, element);
    else segmentEls.current.delete(index);
  }, []);

  // One stable callback per segment, so React does not detach and re-attach
  // the element on every render.
  const segmentCallbacks = useRef(new Map<number, (element: HTMLElement | null) => void>());
  const register = useCallback((index: number) => {
    const existing = segmentCallbacks.current.get(index);
    if (existing) return existing;
    const callback = registerSegment(index);
    segmentCallbacks.current.set(index, callback);
    return callback;
  }, [registerSegment]);

  /** The height a segment stands in with while it is not mounted. */
  const placeholderHeight = useCallback((segment: ChapterSegment) => {
    const key = `${chapterKey}:${segment.index}`;
    const known = segmentHeights.current.get(key);
    if (known !== undefined) return known;
    const perBlock = measuredBlockHeight.current.get(chapterKey) || estimateBlockHeight;
    return perBlock * (segment.end - segment.start);
  }, [chapterKey, estimateBlockHeight]);

  /**
   * Work out which segments are on screen and mount those.
   *
   * Called from the reader's scroll handler, which already runs once per
   * frame, so this never adds a listener of its own.
   */
  const updateWindow = useCallback(() => {
    const list = segmentsRef.current;
    const viewport = viewportRef.current;
    if (!list || !viewport) return;
    const top = viewport.scrollTop;
    const height = viewport.clientHeight;
    const width = viewport.clientWidth;
    const sample = geometrySample.current;
    const jump = jumpRef.current?.();
    // The blocks the reader points at keep their segment mounted, wherever it
    // is: the paragraph being narrated, the one a search jumped to.
    const pinned: number[] = [];
    for (const block of pinnedRef.current()) {
      const index = Math.floor(block / segmentSize);
      if (index < 0 || index >= list.length || pinned.includes(index)) continue;
      pinned.push(index);
    }
    const pinsChanged = !sameIndices(pinned, pinnedSegmentsRef.current);
    const delta = Math.abs(top - sample.top);
    // The mounted window already keeps a full viewport of text on either side,
    // so a short scroll cannot reach a segment that is not measured yet.
    if (
      sample.ready &&
      sample.height === height &&
      sample.width === width &&
      delta < Math.max(48, height * 0.2) &&
      jump === undefined &&
      !pinsChanged &&
      previousWindow.current.end > previousWindow.current.start
    ) {
      return;
    }

    const box = viewport.getBoundingClientRect();
    const margin = height;
    let first = -1;
    let last = -1;
    const consider = (segment: ChapterSegment) => {
      const element = segmentEls.current.get(segment.index);
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (rect.bottom >= box.top - margin && rect.top <= box.bottom + margin) {
        if (first < 0) first = segment.index;
        last = segment.index;
      }
    };
    // A fling only needs the segments around the window it just left, plus as
    // many as this frame's scroll could have crossed. The first sample, and any
    // sample that misses, still walks the whole chapter.
    const windowReady = previousWindow.current.end > previousWindow.current.start;
    let rangeStart = 0;
    let rangeEnd = list.length;
    if (sample.ready && windowReady) {
      const estimated = measuredBlockHeight.current.get(chapterKey) || estimateBlockHeight;
      const segmentPx = Math.max(80, estimated * segmentSize);
      const hop = Math.ceil(delta / segmentPx) + marginSegments + 2;
      rangeStart = Math.max(0, previousWindow.current.start - hop);
      rangeEnd = Math.min(list.length, previousWindow.current.end + hop);
    }
    for (let index = rangeStart; index < rangeEnd; index += 1) consider(list[index]);
    // The range was only a guess. If a segment at its edge is still on screen,
    // more of the chapter may be too, so measure the whole chapter once.
    const missedEdge =
      (rangeStart > 0 && first === rangeStart) ||
      (rangeEnd < list.length && last === rangeEnd - 1);
    if ((first < 0 && (rangeStart > 0 || rangeEnd < list.length)) || missedEdge) {
      first = -1;
      last = -1;
      for (let index = 0; index < list.length; index += 1) consider(list[index]);
    }
    if (first >= 0 || list.length === 0) {
      sample.top = top;
      sample.height = height;
      sample.width = width;
      sample.ready = true;
    }

    let start = first >= 0 ? Math.max(0, first - marginSegments) : list.length;
    let end = first >= 0 ? Math.min(list.length, last + 1 + marginSegments) : 0;
    // A jump needs the whole stretch between here and there: the paragraphs in
    // between have to be in the DOM for the reader to land on the right one.
    if (jump !== undefined) {
      const index = Math.floor(jump / segmentSize);
      if (index >= 0 && index < list.length) {
        start = Math.min(start, index);
        end = Math.max(end, index + 1);
      }
    }
    if (end <= start && pinned.length === 0) return;

    // Remember how tall the currently mounted segments are, so unmounted ones
    // can stand in with the same height and text below stays put. Walking only
    // the live window + pinned segments avoids scanning hundreds of placeholders.
    const measureMountedSegment = (index: number) => {
      if (index < 0 || index >= list.length) return;
      const segment = list[index];
      const element = segmentEls.current.get(index);
      if (!element || element.childElementCount === 0) return;
      const key = `${chapterKey}:${index}`;
      if (segmentHeights.current.has(key)) return;
      const segmentHeight = element.getBoundingClientRect().height;
      if (segmentHeight > 0) {
        segmentHeights.current.set(key, segmentHeight);
        measuredBlockHeight.current.set(chapterKey, segmentHeight / (segment.end - segment.start));
      }
    };
    const mountedWindow = liveWindowRef.current;
    for (let index = Math.max(0, mountedWindow.start); index < Math.min(list.length, mountedWindow.end); index += 1) {
      measureMountedSegment(index);
    }
    for (const index of pinnedSegmentsRef.current) {
      measureMountedSegment(index);
    }

    if (previousWindow.current.start !== start || previousWindow.current.end !== end) {
      previousWindow.current = { start, end };
      if (jump !== undefined) {
        setMovedWindow({ chapterKey, window: { start, end } });
      } else {
        startTransition(() => {
          setMovedWindow({ chapterKey, window: { start, end } });
        });
      }
    }
    if (!sameIndices(pinned, pinnedSegmentsRef.current)) {
      pinnedSegmentsRef.current = pinned;
      setPinnedSegments(pinned);
    }

    // A block the reader points at has just been mounted: tell the reader, so
    // it can try again whatever it was waiting for. Every segment keeps its
    // place in the DOM, so a segment that holds its blocks is the one that
    // counts as mounted.
    for (const index of pinned) {
      if (holdsBlocks(index)) continue;
      onNeedsMount?.();
      break;
    }
    if (jump !== undefined) {
      const index = Math.floor(jump / segmentSize);
      if (index >= 0 && index < list.length && !holdsBlocks(index)) onNeedsMount?.();
    }
  }, [chapterKey, estimateBlockHeight, marginSegments, onNeedsMount, segmentSize, viewportRef]);

  // A chapter change starts a new set of segments: the heights of the old ones
  // say nothing about the new ones.
  useEffect(() => {
    previousWindow.current = { start: -1, end: -1 };
    pinnedSegmentsRef.current = [];
    geometrySample.current = { top: -1, height: 0, width: 0, ready: false };
    setPinnedSegments([]);
    setMovedWindow(current => (current && current.chapterKey === chapterKey ? current : null));
  }, [chapterKey]);

  // Notify observers (e.g. native CSS Custom Highlights for in-book search) after
  // newly mounted segments have committed to the DOM, without re-rendering the parent.
  useEffect(() => {
    if (!segments) return;
    onWindowMountedRef.current?.();
  }, [chapterKey, liveWindow.start, liveWindow.end, pinnedSegments, segments]);

  return {
    segments,
    liveWindow,
    pinnedSegments,
    register: register as (index: number) => (element: HTMLElement | null) => void,
    placeholderHeight,
    updateWindow,
  };
}
