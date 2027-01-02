import React, { memo, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { formatDuration } from '../../lib/native/mediaArchive';
import { groupCues } from '../../lib/text/cueGroups';
import type { MediaPlaybackController } from '../../hooks/useMediaPlayback';

export interface VideoTranscriptListProps {
  chapters: MediaPlaybackController['chapters'];
  chapterIndex: number;
  activeCueIndex: number | null;
  seekToCue: MediaPlaybackController['seekToCue'];
  followResumeTick: number;
  searchJumpTick?: number;
  /**
   * Memoized cue renderer from the reader: passing it as a direct prop keeps
   * highlights, thoughts, and streaming translations reactive even while the
   * video is paused, while staying decoupled from 4 Hz playback clock ticks.
   */
  renderCue?: (
    chapterIndex: number,
    blockIndex: number,
    text: string,
    isFlashing: boolean,
    blockIndices?: number[],
  ) => ReactNode;
  contentRef?: React.RefObject<HTMLDivElement | null>;
  highlightOverlayRef?: React.RefObject<HTMLDivElement | null>;
  onContentMouseUp?: () => void;
  fontSize: number;
  fontClass?: string;
  lineHeight?: number;
  onToggleControls: () => void;
  ttsActiveCue?: { chapterIndex: number; blockIndex: number } | null;
  desktopJobSlot?: ReactNode;
  /** Safe-area clearance lives in the scrolling text, so the top and bottom
   *  of the page are not a permanent empty band. */
  edgeToEdge?: boolean;
}

const VideoTranscriptListInner = function VideoTranscriptList({
  chapters,
  chapterIndex,
  activeCueIndex,
  seekToCue,
  followResumeTick,
  searchJumpTick = 0,
  renderCue,
  contentRef,
  highlightOverlayRef,
  onContentMouseUp,
  fontSize,
  fontClass,
  lineHeight,
  onToggleControls,
  ttsActiveCue,
  desktopJobSlot,
  edgeToEdge = false,
}: VideoTranscriptListProps) {
  const activeRef = useRef<HTMLDivElement | null>(null);
  // Same follow model as AI 听书: while the video plays, the active cue is kept
  // in view — but only while the user is "following". Any manual scroll away
  // suspends following; scrolling back to the active cue resumes it. Never use
  // scrollIntoView: it scrolls every scrollable ancestor, including the reader
  // root that hosts the pinned top bar and floating bottom HUD.
  const followActiveRef = useRef(true);
  const lastAutoFollowAtRef = useRef(0);
  const prevFollowResumeRef = useRef(followResumeTick);
  if (followResumeTick !== prevFollowResumeRef.current) {
    prevFollowResumeRef.current = followResumeTick;
    followActiveRef.current = true;
  }
  const prevSearchJumpRef = useRef(searchJumpTick);
  if (searchJumpTick !== prevSearchJumpRef.current) {
    prevSearchJumpRef.current = searchJumpTick;
    followActiveRef.current = false;
    lastAutoFollowAtRef.current = performance.now();
  }

  // Group cues once per chapters update instead of re-running regex/grouping on every active-cue tick.
  const groupedChapters = useMemo(
    () =>
      chapters.map((chapter) => ({
        index: chapter.index,
        groups: groupCues(chapter.cues).map((group) => {
          const blockIndices = group.cues.map((cue) => cue.blockIndex);
          return {
            group,
            firstCue: group.cues[0]!,
            blockIndices,
            blockIndexSet: new Set(blockIndices),
          };
        }),
      })),
    [chapters],
  );
  const hasAnyCues = useMemo(() => chapters.some((chapter) => chapter.cues.length > 0), [chapters]);
  const placeholderText = translate('该视频暂无字幕文本，可直接播放。');
  const activeCue = chapters[chapterIndex]?.cues[activeCueIndex ?? -1];

  useEffect(() => {
    const container = contentRef?.current;
    if (!container) return;
    let rafId = 0;
    const onScroll = () => {
      if (rafId || performance.now() - lastAutoFollowAtRef.current < 850) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (performance.now() - lastAutoFollowAtRef.current < 850) return;
        const mark = activeRef.current;
        if (!mark) return;
        const vpRect = container.getBoundingClientRect();
        const mRect = mark.getBoundingClientRect();
        const visible = mRect.bottom > vpRect.top - 80 && mRect.top < vpRect.bottom + 80;
        followActiveRef.current = visible;
      });
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [contentRef]);

  useEffect(() => {
    if (!followActiveRef.current) return;
    const target = activeRef.current;
    const container = contentRef?.current;
    if (!target || !container) return;
    const vpRect = container.getBoundingClientRect();
    const mRect = target.getBoundingClientRect();
    if (!vpRect.height) return;
    const metrics = getComputedStyle(container);
    const padTop = Number.parseFloat(metrics.scrollPaddingTop) || 0;
    const padBottom = Number.parseFloat(metrics.scrollPaddingBottom) || 0;
    const topSafe = vpRect.top + Math.max(24, padTop);
    const bottomSafe = vpRect.bottom - Math.max(56, padBottom + 8);
    if (mRect.top >= topSafe && mRect.bottom <= bottomSafe) return;
    const usableHeight = Math.max(120, bottomSafe - topSafe);
    const desiredTop = topSafe + usableHeight * 0.28;
    const nextTop = Math.max(0, container.scrollTop + (mRect.top - desiredTop));
    if (Math.abs(nextTop - container.scrollTop) <= 4) return;
    lastAutoFollowAtRef.current = performance.now();
    container.scrollTo({ top: nextTop, behavior: 'smooth' });
  }, [chapterIndex, activeCueIndex, followResumeTick, contentRef]);

  return (
    <div
      ref={contentRef}
      onMouseUp={onContentMouseUp}
      onClick={(event) => {
        // Ebook parity: any tap on the transcript toggles the top toolbar,
        // except when the user just finished dragging a text selection.
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) return;
        const target = event.target as HTMLElement;
        if (target.closest('button, a, input, .plip-mark, .plip-annotation, sup, iframe')) return;
        onToggleControls();
      }}
      style={{ fontSize: `${fontSize}px`, lineHeight }}
      className={`relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pointer-fine:md:pr-20 plip-content plip-reading-width ${
        edgeToEdge ? '[scroll-padding-top:var(--plip-top-inset,env(safe-area-inset-top,0px))] [scroll-padding-bottom:var(--plip-safe-bottom)]' : ''
      } ${fontClass ?? ''}`}
    >
      <div
        className={
          edgeToEdge
            ? 'pt-[max(8px,var(--plip-top-inset,env(safe-area-inset-top,0px)),var(--plip-win-titlebar-h,0px))] pb-[max(16px,var(--plip-safe-bottom))]'
            : 'py-2'
        }
      >
        {!hasAnyCues && (
          <p className="select-none px-3 py-10 text-center text-[12px] leading-[1.7] text-[var(--plip-ink-muted)]">
            {translate('该媒体暂无字幕文本，可直接播放。')}
          </p>
        )}
        {groupedChapters.map((chapter) => (
          <section key={chapter.index} data-chapter-idx={chapter.index}>
            {chapter.groups.map(({ group, firstCue, blockIndices, blockIndexSet }, groupIdx) => {
              const active =
                chapter.index === chapterIndex && activeCue != null && blockIndexSet.has(activeCue.blockIndex);
              const deferCue = groupIdx >= 16 && !active;
              const cueBlocksAttr = `,${blockIndices.join(',')},`;
              const isPlaceholder = group.cues.every(
                (cue) =>
                  cue.isPlaceholder ||
                  (cue.cueStart === 0 && cue.cueEnd >= 0 && cue.text.trim() === placeholderText),
              );
              if (isPlaceholder) {
                return (
                  <div
                    key={`${chapter.index}:${firstCue.blockIndex}`}
                    className="select-none flex flex-col gap-2.5 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2.5"
                  >
                    <div className="flex items-baseline gap-2.5">
                      <span className="shrink-0 select-none text-[11px] font-medium tabular-nums leading-5 text-[var(--plip-ink-muted)]">
                        {formatDuration(firstCue.cueStart)}
                      </span>
                      <p className="min-w-0 flex-1 text-[12px] leading-[1.6] text-[var(--plip-ink-soft)]">
                        {group.text}
                      </p>
                    </div>
                    {desktopJobSlot}
                  </div>
                );
              }
              const rendered = renderCue?.(chapter.index, firstCue.blockIndex, group.text, false, blockIndices);
              if (rendered) {
                return (
                  <div
                    key={`${chapter.index}:${firstCue.blockIndex}`}
                    ref={active ? (activeRef as React.RefObject<HTMLDivElement | null>) : undefined}
                    data-media-cue=""
                    data-cue-chapter={chapter.index}
                    data-cue-blocks={cueBlocksAttr}
                    onClick={(event) => {
                      const selection = window.getSelection();
                      if (selection && !selection.isCollapsed) return;
                      const target = event.target as HTMLElement;
                      if (target.closest('button, a, .plip-mark, .plip-annotation')) return;
                      followActiveRef.current = true;
                      seekToCue(chapter.index, firstCue.blockIndex);
                    }}
                    onDoubleClick={(event) => {
                      const target = event.target as HTMLElement;
                      if (target.closest('button, a, .plip-mark, .plip-annotation')) return;
                      followActiveRef.current = true;
                      seekToCue(chapter.index, firstCue.blockIndex);
                    }}
                    className={`group flex w-full cursor-pointer items-baseline gap-3 rounded-xl px-3 py-0.5 transition ${
                      deferCue ? 'plip-deferred-cue ' : ''
                    }${
                      active && !(ttsActiveCue?.chapterIndex === chapter.index && blockIndexSet.has(ttsActiveCue.blockIndex))
                        ? 'plip-tts-active'
                        : 'hover:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <span
                      className={`shrink-0 select-none text-[0.62em] font-medium tabular-nums leading-[1.7] ${
                        active ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                      }`}
                    >
                      {formatDuration(firstCue.cueStart)}
                    </span>
                    <div className="min-w-0 flex-1 [&>p]:!mb-0 [&>*:last-child]:mb-0">{rendered}</div>
                  </div>
                );
              }
              return (
                <button
                  key={`${chapter.index}:${firstCue.blockIndex}`}
                  ref={active ? (activeRef as React.RefObject<HTMLButtonElement | null>) : undefined}
                  type="button"
                  data-media-cue=""
                  data-cue-chapter={chapter.index}
                  data-cue-blocks={cueBlocksAttr}
                  onClick={() => {
                    followActiveRef.current = true;
                    seekToCue(chapter.index, firstCue.blockIndex);
                  }}
                  className={`flex w-full items-baseline gap-2.5 rounded-lg px-2 py-1.5 text-left transition ${
                    deferCue ? 'plip-deferred-cue ' : ''
                  }${
                    active ? 'plip-tts-active' : 'hover:bg-[var(--plip-surface-hover)]'
                  }`}
                >
                  <span
                    className={`shrink-0 select-none text-[11px] tabular-nums leading-5 ${
                      active ? 'font-semibold text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                    }`}
                  >
                    {formatDuration(firstCue.cueStart)}
                  </span>
                  <span
                    className={`min-w-0 flex-1 whitespace-pre-wrap text-[12.5px] leading-[1.65] ${
                      active ? 'font-medium text-[var(--plip-accent)]' : 'text-[var(--plip-ink)]'
                    }`}
                  >
                    {group.text}
                  </span>
                </button>
              );
            })}
          </section>
        ))}
      </div>
      {highlightOverlayRef && (
        <div ref={highlightOverlayRef} aria-hidden="true" className="plip-highlight-overlay" />
      )}
    </div>
  );
};

/**
 * The transcript list is memoized: it only re-renders when cue positions or
 * memoized cue content (highlights/translations/formatting) change, keeping it
 * out of the 4 Hz playback clock ticks.
 */
export const VideoTranscriptList = memo(VideoTranscriptListInner);
