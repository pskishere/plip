import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { isIosDevice } from '../../../lib/iosKeyboard';
import { isAndroidRuntime } from '../../../lib/native/tauriBridge';
import type { ReaderHighlightChangeTarget, ReaderHighlightStore } from '../../../lib/reader/readerHighlightStore';
import {
  collectTightRectsForRangeGroups,
  collectTightSelectionRects,
  subtractCoveredRects,
  toHostLocalRects,
  type SelectionRect,
} from '../../../lib/reader/selectionRects';

export interface UseTightSelectionHighlightOptions {
  enabled: boolean;
  /** Identifies the active stage (`scroll` | `paged` | `video`) so switching stages re-binds cleanly. */
  surfaceKey: string;
  store?: ReaderHighlightStore;
  hostRef: RefObject<HTMLDivElement | null>;
  overlayRef: RefObject<HTMLDivElement | null>;
  roots: readonly RefObject<HTMLElement | null>[];
  isPaginatedMode: boolean;
  /** Changes whenever typography, pagination, HUD padding, study layout, or adjacent chapters shift geometry. */
  layoutKey: string;
  /** Reference-changing token for rendered chapter blocks or streaming translations. */
  contentToken?: unknown;
}

type PaintLayerName = 'search' | 'search-active' | 'tts' | 'selection';

const LAYER_ORDER: readonly PaintLayerName[] = ['search', 'search-active', 'tts', 'selection'];

const LAYER_CLASS_MAP: Record<PaintLayerName, string> = {
  search: 'plip-highlight-rect plip-highlight-rect-search',
  'search-active': 'plip-highlight-rect plip-highlight-rect-search-active',
  tts: 'plip-highlight-rect plip-highlight-rect-tts',
  selection: 'plip-highlight-rect plip-selection-rect',
};

interface LayerPool {
  container: HTMLDivElement;
  spans: HTMLSpanElement[];
  className: string;
  visibleCount: number;
}

function paintPool(pool: LayerPool, rects: readonly SelectionRect[]): void {
  const { container, spans, className } = pool;
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    let span = spans[i];
    if (!span) {
      span = document.createElement('span');
      span.className = className;
      container.appendChild(span);
      spans.push(span);
    }
    span.style.display = 'block';
    span.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    span.style.width = `${rect.width}px`;
    span.style.height = `${rect.height}px`;
  }
  for (let i = rects.length; i < pool.visibleCount; i += 1) {
    spans[i].style.display = 'none';
  }
  pool.visibleCount = rects.length;
}

function clearPool(pool: LayerPool): void {
  if (pool.visibleCount === 0) return;
  for (let i = 0; i < pool.visibleCount; i += 1) {
    pool.spans[i].style.display = 'none';
  }
  pool.visibleCount = 0;
}

/**
 * Renders tight glyph-height highlight rectangles inside the reader stage overlay:
 * - Search hits (`search`), active jumped search hit (`search-active`), and TTS follow (`tts`)
 *   run on ALL platforms, replacing WebKit's CSS Custom Highlight API (`::highlight(...)`)
 *   which bleeds upward across empty inter-line leading gaps and breaks on `<ruby>`.
 * - Active text selection (`selection`) runs on desktop runtimes, replacing WebKit's bloated
 *   `::selection` box while leaving native touch selection UI and handles untouched on iOS/Android.
 */
export function useTightSelectionHighlight({
  enabled,
  surfaceKey,
  store,
  hostRef,
  overlayRef,
  roots,
  isPaginatedMode,
  layoutKey,
  contentToken,
}: UseTightSelectionHighlightOptions) {
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const isPaginatedRef = useRef(isPaginatedMode);
  isPaginatedRef.current = isPaginatedMode;

  const selectionActive = enabled && !isIosDevice() && !isAndroidRuntime();

  const runtimeRef = useRef<{
    paintNow: () => void;
    syncObservedRoots: () => void;
  } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    const overlay = overlayRef.current;
    if (!enabled || !host || !overlay) {
      runtimeRef.current = null;
      if (host) delete host.dataset.tightSelection;
      if (overlay) overlay.replaceChildren();
      return;
    }

    if (selectionActive) {
      host.dataset.tightSelection = 'true';
    } else {
      delete host.dataset.tightSelection;
    }

    overlay.replaceChildren();
    const pools = {} as Record<PaintLayerName, LayerPool>;
    for (const name of LAYER_ORDER) {
      const container = document.createElement('div');
      container.className = 'plip-highlight-layer';
      container.dataset.highlightLayer = name;
      overlay.appendChild(container);
      pools[name] = { container, spans: [], className: LAYER_CLASS_MAP[name], visibleCount: 0 };
    }

    const dirty = new Set<PaintLayerName>();
    let rafId: number | null = null;
    let cachedActiveSearchRects: SelectionRect[] = [];

    const getActiveSelectionRange = (): Range | null => {
      if (!selectionActive) return null;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
      return selection.getRangeAt(0);
    };

    const hasLayerWork = (name: PaintLayerName): boolean => {
      if (pools[name].visibleCount > 0) return true;
      if (name === 'selection') return getActiveSelectionRange() !== null;
      return (store?.getGroups(name).length ?? 0) > 0;
    };

    const readHostMetrics = (currentHost: HTMLDivElement) => {
      const hostRect = currentHost.getBoundingClientRect();
      const offsetW = currentHost.offsetWidth;
      const offsetH = currentHost.offsetHeight;
      const scaleX =
        offsetW > 0 && Math.abs(hostRect.width - offsetW) > 1
          ? hostRect.width / offsetW
          : 1;
      const scaleY =
        offsetH > 0 && Math.abs(hostRect.height - offsetH) > 1
          ? hostRect.height / offsetH
          : 1;
      return {
        hostRect,
        metrics: {
          clientLeft: currentHost.clientLeft,
          clientTop: currentHost.clientTop,
          scrollLeft: currentHost.scrollLeft,
          scrollTop: currentHost.scrollTop,
          clientWidth: currentHost.clientWidth,
          scaleX: scaleX > 0.01 ? scaleX : 1,
          scaleY: scaleY > 0.01 ? scaleY : 1,
        },
      };
    };

    const paintLayers = (targets: Iterable<PaintLayerName>) => {
      const currentHost = hostRef.current;
      if (!currentHost || !currentHost.isConnected) return;

      const targetSet = new Set(targets);
      if (targetSet.size === 0) return;

      const searchActiveGroups = targetSet.has('search-active')
        ? (store?.getGroups('search-active') ?? [])
        : null;
      const searchGroups = targetSet.has('search')
        ? (store?.getGroups('search') ?? [])
        : null;
      const ttsGroups = targetSet.has('tts')
        ? (store?.getGroups('tts') ?? [])
        : null;
      const selectionRange = targetSet.has('selection')
        ? getActiveSelectionRange()
        : null;

      // Clear inactive layers without forcing a layout read (`getBoundingClientRect`).
      const paintSearchActive = Boolean(searchActiveGroups && searchActiveGroups.length > 0);
      if (targetSet.has('search-active') && !paintSearchActive) {
        cachedActiveSearchRects = [];
        clearPool(pools['search-active']);
      }
      const paintSearch = Boolean(searchGroups && searchGroups.length > 0);
      if (targetSet.has('search') && !paintSearch) {
        clearPool(pools.search);
      }
      const paintTts = Boolean(ttsGroups && ttsGroups.length > 0);
      if (targetSet.has('tts') && !paintTts) {
        clearPool(pools.tts);
      }
      const paintSelection = selectionRange !== null;
      if (targetSet.has('selection') && !paintSelection) {
        clearPool(pools.selection);
      }

      // Fast-path: normal reading has no search hits, TTS ranges, or active selection,
      // so skip `getBoundingClientRect()` completely on page turns, HUD toggles, and resizes.
      if (!paintSearchActive && !paintSearch && !paintTts && !paintSelection) return;

      const rootEls = rootsRef.current.map((ref) => ref.current);
      const paginated = isPaginatedRef.current;
      const { hostRect, metrics } = readHostMetrics(currentHost);

      if (paintSearchActive && searchActiveGroups) {
        const raw = collectTightRectsForRangeGroups(searchActiveGroups, rootEls);
        cachedActiveSearchRects = toHostLocalRects(raw, hostRect, metrics, {
          isPaginatedMode: paginated,
        });
        paintPool(pools['search-active'], cachedActiveSearchRects);
      }

      if (paintSearch && searchGroups) {
        const raw = collectTightRectsForRangeGroups(searchGroups, rootEls);
        const local = toHostLocalRects(raw, hostRect, metrics, {
          isPaginatedMode: paginated,
        });
        const visible = subtractCoveredRects(local, cachedActiveSearchRects);
        paintPool(pools.search, visible);
      }

      if (paintTts && ttsGroups) {
        const raw = collectTightRectsForRangeGroups(ttsGroups, rootEls);
        const local = toHostLocalRects(raw, hostRect, metrics, {
          isPaginatedMode: paginated,
        });
        paintPool(pools.tts, local);
      }

      if (paintSelection && selectionRange) {
        const raw = collectTightSelectionRects(selectionRange, rootEls);
        const local = toHostLocalRects(raw, hostRect, metrics, {
          isPaginatedMode: paginated,
        });
        paintPool(pools.selection, local);
      }
    };

    const flush = () => {
      rafId = null;
      if (dirty.size === 0) return;
      const batch = Array.from(dirty);
      dirty.clear();
      paintLayers(batch);
    };

    const schedule = (target: ReaderHighlightChangeTarget | 'selection') => {
      if (target === 'all') {
        for (const name of LAYER_ORDER) {
          if (hasLayerWork(name)) dirty.add(name);
        }
      } else if (target === 'search' || target === 'search-active') {
        if (hasLayerWork('search-active')) dirty.add('search-active');
        if (hasLayerWork('search')) dirty.add('search');
      } else if (hasLayerWork(target)) {
        dirty.add(target);
      }
      if (dirty.size === 0 || rafId !== null) return;
      rafId = window.requestAnimationFrame(flush);
    };

    const paintNow = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      dirty.clear();
      paintLayers(LAYER_ORDER);
    };

    const observedRoots = new Set<Element>();
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => schedule('all')) : null;
    if (resizeObserver) {
      resizeObserver.observe(host);
    }

    const syncObservedRoots = () => {
      if (!resizeObserver) return;
      const currentRoots = new Set<Element>();
      for (const ref of rootsRef.current) {
        const el = ref.current;
        if (el && el !== host) currentRoots.add(el);
      }
      for (const prev of observedRoots) {
        if (!currentRoots.has(prev)) {
          resizeObserver.unobserve(prev);
          observedRoots.delete(prev);
        }
      }
      for (const next of currentRoots) {
        if (!observedRoots.has(next)) {
          resizeObserver.observe(next);
          observedRoots.add(next);
        }
      }
    };

    syncObservedRoots();
    runtimeRef.current = { paintNow, syncObservedRoots };
    paintNow();

    const unsubscribeStore = store?.subscribe((target) => schedule(target));
    const onSelectionChange = () => schedule('selection');
    const onResize = () => schedule('all');
    const onDescendantLoad = () => schedule('all');
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
    const onFontsDone = () => schedule('all');
    const readerScreen = host.closest<HTMLElement>('.plip-reader-screen');
    const flightObserver =
      readerScreen && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (!readerScreen.hasAttribute('data-reader-flight')) {
              schedule('all');
            }
          })
        : null;
    if (flightObserver && readerScreen) {
      flightObserver.observe(readerScreen, {
        attributes: true,
        attributeFilter: ['data-reader-flight', 'data-motion-state'],
      });
    }

    if (selectionActive) {
      document.addEventListener('selectionchange', onSelectionChange);
    }
    window.addEventListener('resize', onResize, { passive: true });
    host.addEventListener('load', onDescendantLoad, true);
    fontSet?.addEventListener?.('loadingdone', onFontsDone);

    return () => {
      runtimeRef.current = null;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      unsubscribeStore?.();
      if (selectionActive) {
        document.removeEventListener('selectionchange', onSelectionChange);
      }
      window.removeEventListener('resize', onResize);
      host.removeEventListener('load', onDescendantLoad, true);
      fontSet?.removeEventListener?.('loadingdone', onFontsDone);
      flightObserver?.disconnect();
      resizeObserver?.disconnect();
      observedRoots.clear();
      delete host.dataset.tightSelection;
      overlay.replaceChildren();
    };
  }, [enabled, hostRef, isPaginatedMode, overlayRef, selectionActive, store, surfaceKey]);

  // Synchronously realign all overlay layers before paint whenever layout geometry shifts
  // (page turns, font/spacing changes, streaming translations, HUD padding, adjacent chapters).
  useLayoutEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.syncObservedRoots();
    runtime.paintNow();
  }, [contentToken, layoutKey]);
}
