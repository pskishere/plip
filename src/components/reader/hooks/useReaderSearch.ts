import { useCallback, useEffect, useEffectEvent, useMemo, useState, type RefObject } from 'react';
import type { ChapterData, ZhConvertMode } from '../../../types/book';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import { getReaderTextBlock } from '../../../lib/text/annotatedText';
import { convertZhText } from '../../../lib/text/zhConvert';
import { buildRangeGroupsInBlock, buildRangesInBlock } from '../../../lib/text/customHighlight';
import type { ReaderHighlightStore } from '../../../lib/reader/readerHighlightStore';
import { findSearchRanges, foldSearchText, searchBookText, type BookSearchHit } from '../../../lib/text/librarySearch';

export const SEARCH_RESULTS_LIMIT = 120;

export function findMediaCueRow(root: HTMLElement | null, chapterIndex: number, blockIndex: number): HTMLElement | null {
  if (!root) return null;
  const byGroup = root.querySelector<HTMLElement>(
    `[data-cue-chapter="${chapterIndex}"][data-cue-blocks*=",${blockIndex},"]`,
  );
  if (byGroup) return byGroup;
  const section = root.querySelector<HTMLElement>(`section[data-chapter-idx="${chapterIndex}"]`);
  return section?.querySelector<HTMLElement>(`[data-block-idx="${blockIndex}"]`)?.closest<HTMLElement>('[data-media-cue]')
    ?? section?.querySelector<HTMLElement>(`[data-block-idx="${blockIndex}"]`)
    ?? null;
}

export function findMediaCueTextBlock(row: HTMLElement | null): HTMLElement | null {
  if (!row) return null;
  return row.querySelector<HTMLElement>('[data-block-idx][data-plain-text]') ?? row;
}

export function computeMatchOrdinalInMediaGroup(
  row: HTMLElement,
  hit: BookSearchHit,
  foldedQuery: string,
  chapters: readonly ChapterData[],
): number | undefined {
  const rawBlocks = row.dataset.cueBlocks;
  if (!rawBlocks) return undefined;
  const chapter = chapters[hit.chapterIndex];
  if (!chapter) return undefined;
  const groupBlocks = rawBlocks
    .split(',')
    .map((part) => Number(part))
    .filter((n) => Number.isInteger(n) && n >= 0);
  if (!groupBlocks.length) return undefined;
  let ordinal = 0;
  for (const bIdx of groupBlocks) {
    const block = chapter.blocks[bIdx];
    if (!block || !('text' in block)) continue;
    if (bIdx < hit.blockIndex) {
      for (const _ of findSearchRanges(block.text, foldedQuery)) ordinal += 1;
    } else if (bIdx === hit.blockIndex) {
      for (const range of findSearchRanges(block.text, foldedQuery)) {
        if (range.start < hit.textOffset) ordinal += 1;
        else break;
      }
      break;
    }
  }
  return ordinal;
}

export function findActiveMatchRangesInElement(
  el: HTMLElement,
  foldedQueries: readonly string[],
  preferredOffset?: number,
  matchOrdinal?: number,
): Range[] {
  const plain = el.dataset.plainText ?? el.textContent ?? '';
  if (!plain) return [];
  for (const folded of foldedQueries) {
    if (!folded) continue;
    const matches = Array.from(findSearchRanges(plain, folded));
    if (!matches.length) continue;
    let chosen = matches[0]!;
    if (matchOrdinal !== undefined && matchOrdinal >= 0 && matchOrdinal < matches.length) {
      chosen = matches[matchOrdinal]!;
    } else if (preferredOffset !== undefined) {
      let bestDist = Math.abs(chosen.start - preferredOffset);
      for (const candidate of matches) {
        const dist = Math.abs(candidate.start - preferredOffset);
        if (dist < bestDist) {
          bestDist = dist;
          chosen = candidate;
        }
      }
    }
    const ranges = buildRangesInBlock(el, [chosen]);
    if (ranges.length > 0) return ranges;
  }
  return [];
}

export function findActiveMatchRangeInElement(
  el: HTMLElement,
  foldedQueries: readonly string[],
  preferredOffset?: number,
  matchOrdinal?: number,
): Range | null {
  return findActiveMatchRangesInElement(el, foldedQueries, preferredOffset, matchOrdinal)[0] ?? null;
}

export function scrollViewportToRect(
  viewport: HTMLElement,
  targetRect: DOMRect,
  headerEl: HTMLElement | null,
): void {
  const vpRect = viewport.getBoundingClientRect();
  if (!vpRect.height) return;
  const rawScaleY = viewport.clientHeight > 0 ? vpRect.height / viewport.clientHeight : 1;
  const scaleY = rawScaleY > 0.01 ? rawScaleY : 1;
  const headerBottom = headerEl ? Math.max(vpRect.top, headerEl.getBoundingClientRect().bottom) : vpRect.top;
  const safeTop = headerBottom + 12 * scaleY;
  const safeHeight = Math.max(120 * scaleY, vpRect.bottom - safeTop);
  const desiredTop = safeTop + Math.min(safeHeight * 0.36, Math.max(0, (safeHeight - targetRect.height) / 2));
  const delta = (targetRect.top - desiredTop) / scaleY;
  if (Math.abs(delta) <= 2) return;
  viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
}

export interface UseReaderSearchOptions {
  initialQuery?: string;
  allChapters: ChapterData[];
  chapterIndex: number;
  zhConvert: ZhConvertMode;
  useNativeHighlights: boolean;
  highlightStore?: ReaderHighlightStore;
  mediaEnabled: boolean;
  hasMediaController: boolean;
  showHud: boolean;
  readerContentRef: RefObject<HTMLDivElement | null>;
  readerHeaderRef: RefObject<HTMLElement | null>;
  flashBlock: (blockIndex: number) => void;
  jumpToReaderPosition: (
    nextIndex: number,
    options?: {
      openLastPage?: boolean;
      jumpBlock?: number;
      jumpTextOffset?: number;
      jumpTranslationLanguage?: TranslationLanguage;
      recordUndo?: boolean;
      keepPageDrag?: boolean;
    },
  ) => void;
}

export function useReaderSearch({
  initialQuery,
  allChapters,
  chapterIndex,
  zhConvert,
  useNativeHighlights,
  highlightStore,
  mediaEnabled,
  hasMediaController,
  showHud,
  readerContentRef,
  readerHeaderRef,
  flashBlock,
  jumpToReaderPosition,
}: UseReaderSearchOptions) {
  const [searchQuery, setSearchQuery] = useState(() => initialQuery ?? '');
  const [activeSearchHitIndex, setActiveSearchHitIndex] = useState<number | null>(null);
  const [searchBarOpen, setSearchBarOpen] = useState(() => Boolean(initialQuery?.trim()));
  const [searchJumpTick, setSearchJumpTick] = useState(0);

  const searchHits = useMemo(
    () => searchBookText(allChapters, searchQuery, SEARCH_RESULTS_LIMIT),
    [allChapters, searchQuery],
  );

  const activeSearchHit = useMemo(
    () => (
      searchBarOpen && activeSearchHitIndex !== null && activeSearchHitIndex >= 0 && activeSearchHitIndex < searchHits.length
        ? searchHits[activeSearchHitIndex]!
        : null
    ),
    [activeSearchHitIndex, searchBarOpen, searchHits],
  );

  const foldedSearchQueries = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return [] as string[];
    const converted = convertZhText(trimmed, zhConvert);
    const primary = foldSearchText(converted);
    const raw = foldSearchText(trimmed);
    return primary === raw ? [primary] : [primary, raw];
  }, [searchQuery, zhConvert]);

  const scrollVideoToSearchHit = useCallback((hit: BookSearchHit) => {
    const viewport = readerContentRef.current;
    if (!viewport) return;
    setSearchJumpTick((n) => n + 1);
    const align = () => {
      const container = readerContentRef.current;
      if (!container) return;
      const row = findMediaCueRow(container, hit.chapterIndex, hit.blockIndex);
      if (!row) return;
      const textEl = findMediaCueTextBlock(row);
      const rawFolded = foldSearchText(searchQuery.trim());
      const ordinal = rawFolded ? computeMatchOrdinalInMediaGroup(row, hit, rawFolded, allChapters) : undefined;
      const range = textEl && foldedSearchQueries.length
        ? findActiveMatchRangeInElement(textEl, foldedSearchQueries, hit.textOffset, ordinal)
        : null;
      const rect = range?.getClientRects()[0] ?? row.getBoundingClientRect();
      scrollViewportToRect(container, rect, showHud ? readerHeaderRef.current : null);
    };
    align();
    window.requestAnimationFrame(align);
  }, [allChapters, foldedSearchQueries, readerContentRef, readerHeaderRef, searchQuery, showHud]);

  const jumpToSearchHit = useCallback((index: number, explicitHits?: BookSearchHit[]) => {
    const list = explicitHits ?? searchHits;
    if (!list.length) return;
    const clamped = ((index % list.length) + list.length) % list.length;
    const hit = list[clamped]!;
    setActiveSearchHitIndex(clamped);
    setSearchBarOpen(true);
    if (hasMediaController && mediaEnabled) {
      scrollVideoToSearchHit(hit);
      return;
    }
    flashBlock(hit.blockIndex);
    jumpToReaderPosition(hit.chapterIndex, {
      jumpBlock: hit.blockIndex,
      jumpTextOffset: hit.textOffset,
      recordUndo: true,
    });
  }, [flashBlock, hasMediaController, jumpToReaderPosition, mediaEnabled, scrollVideoToSearchHit, searchHits]);

  const stepSearchHit = useCallback((delta: 1 | -1) => {
    if (!searchHits.length) return;
    const next = activeSearchHitIndex === null
      ? (delta > 0 ? 0 : searchHits.length - 1)
      : (activeSearchHitIndex + delta + searchHits.length) % searchHits.length;
    jumpToSearchHit(next);
  }, [activeSearchHitIndex, jumpToSearchHit, searchHits.length]);

  const dismissSearch = useCallback(() => {
    setSearchBarOpen(false);
    setActiveSearchHitIndex(null);
    setSearchQuery('');
    highlightStore?.clear('search');
    highlightStore?.clear('search-active');
  }, [highlightStore]);

  const handleSearchQueryChange = useCallback((next: string) => {
    setSearchQuery((prev) => {
      if (prev.trim() !== next.trim()) {
        setActiveSearchHitIndex(null);
      }
      return next;
    });
    if (!next.trim()) {
      setActiveSearchHitIndex(null);
      setSearchBarOpen(false);
    }
  }, []);

  // Tight highlight overlay: zero-DOM-mutation search highlights split into
  // (1) all chapter matches ('search') and (2) active jumped match ('search-active')
  // so stepping Next/Prev never re-scans all chapter DOM blocks.
  const syncAllSearchHighlights = useEffectEvent(() => {
    if (!useNativeHighlights) return;
    const root = readerContentRef.current;
    if (!foldedSearchQueries.length || !root) {
      highlightStore?.clear('search');
      return;
    }
    const groups: Range[][] = [];
    const blockEls = root.querySelectorAll<HTMLElement>('[data-block-idx][data-plain-text]');
    for (const el of blockEls) {
      const plain = el.dataset.plainText;
      if (!plain) continue;
      for (const folded of foldedSearchQueries) {
        const matches = Array.from(findSearchRanges(plain, folded));
        if (matches.length > 0) {
          groups.push(...buildRangeGroupsInBlock(el, matches));
          break;
        }
      }
    }
    highlightStore?.setGroups('search', groups);
  });

  const syncActiveSearchHighlight = useEffectEvent(() => {
    if (!useNativeHighlights) return;
    const root = readerContentRef.current;
    if (!foldedSearchQueries.length || !root || !activeSearchHit) {
      highlightStore?.clear('search-active');
      return;
    }
    let activeRanges: Range[] = [];
    if (mediaEnabled) {
      const row = findMediaCueRow(root, activeSearchHit.chapterIndex, activeSearchHit.blockIndex);
      const textEl = findMediaCueTextBlock(row);
      if (row && textEl) {
        const rawFolded = foldSearchText(searchQuery.trim());
        const ordinal = rawFolded ? computeMatchOrdinalInMediaGroup(row, activeSearchHit, rawFolded, allChapters) : undefined;
        activeRanges = findActiveMatchRangesInElement(textEl, foldedSearchQueries, activeSearchHit.textOffset, ordinal);
      }
    } else if (activeSearchHit.chapterIndex === chapterIndex) {
      const blockEl = getReaderTextBlock(root, activeSearchHit.blockIndex);
      if (blockEl) {
        activeRanges = findActiveMatchRangesInElement(blockEl, foldedSearchQueries, activeSearchHit.textOffset);
      }
    }
    highlightStore?.setGroups('search-active', activeRanges.length > 0 ? [activeRanges] : []);
  });

  // Combined callback used when virtualized chapter segments or rendered blocks remount.
  const syncSearchHighlights = useEffectEvent(() => {
    syncAllSearchHighlights();
    syncActiveSearchHighlight();
  });

  useEffect(() => {
    if (!useNativeHighlights) {
      highlightStore?.clear('search');
      return;
    }
    syncAllSearchHighlights();
    return () => {
      highlightStore?.clear('search');
    };
  }, [useNativeHighlights, highlightStore, foldedSearchQueries, chapterIndex, allChapters, mediaEnabled]);

  useEffect(() => {
    if (!useNativeHighlights) {
      highlightStore?.clear('search-active');
      return;
    }
    syncActiveSearchHighlight();
    return () => {
      highlightStore?.clear('search-active');
    };
  }, [useNativeHighlights, highlightStore, searchQuery, foldedSearchQueries, activeSearchHit, chapterIndex, allChapters, mediaEnabled]);

  return {
    searchQuery,
    setSearchQuery,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
    searchBarOpen,
    setSearchBarOpen,
    searchJumpTick,
    searchHits,
    activeSearchHit,
    scrollVideoToSearchHit,
    jumpToSearchHit,
    stepSearchHit,
    dismissSearch,
    handleSearchQueryChange,
    syncSearchHighlights,
  };
}
