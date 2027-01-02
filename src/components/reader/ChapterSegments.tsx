import { forwardRef, useImperativeHandle, type ReactNode, type RefObject } from 'react';
import { useChapterSegments } from '../../hooks/useChapterSegments';

export interface ChapterSegmentsHandle {
  /** Mount the segments around the viewport. */
  updateWindow: () => void;
}

interface ChapterSegmentsProps {
  /** The rendered blocks of the chapter. */
  blocks: ReactNode[] | undefined;
  /** Whether the chapter is long enough to be cut into segments. */
  segmented: boolean;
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
  /** Changes when typography or inline translation alters block heights. */
  layoutKey?: string;
  /** Called when a block the reader points at has just been mounted. */
  onNeedsMount?: () => void;
  /** Called after a new segment window has committed to the DOM. */
  onWindowMounted?: () => void;
}

/**
 * The body of a long chapter, cut into segments.
 *
 * The state of the mounted window lives here rather than in the reader, so
 * that walking through a long chapter does not re-render the reader itself:
 * only this part of it changes.
 */
export const ChapterSegments = forwardRef<ChapterSegmentsHandle, ChapterSegmentsProps>(function ChapterSegments({
  blocks,
  segmented,
  segmentSize,
  marginSegments,
  pinnedBlocks,
  jumpBlock,
  initialMountBlock,
  estimateBlockHeight,
  viewportRef,
  chapterKey,
  layoutKey,
  onNeedsMount,
  onWindowMounted,
}, ref) {
  const segments = useChapterSegments({
    blocks: segmented ? blocks ?? null : null,
    segmentSize,
    marginSegments,
    pinnedBlocks,
    jumpBlock,
    initialMountBlock,
    estimateBlockHeight,
    viewportRef,
    chapterKey,
    layoutKey,
    onNeedsMount,
    onWindowMounted,
  });

  useImperativeHandle(ref, () => ({ updateWindow: segments.updateWindow }), [segments.updateWindow]);

  if (!segments.segments) return <>{blocks}</>;
  return (
    <>
      {segments.segments.map((segment) => {
        const live = (segment.index >= segments.liveWindow.start && segment.index < segments.liveWindow.end)
          || segments.pinnedSegments.includes(segment.index);
        const height = live ? undefined : segments.placeholderHeight(segment);
        return (
          <div
            key={segment.index}
            ref={segments.register(segment.index)}
            className="plip-reader-segment"
            style={height ? { height } : undefined}
          >
            {live ? segment.elements : null}
          </div>
        );
      })}
    </>
  );
});
