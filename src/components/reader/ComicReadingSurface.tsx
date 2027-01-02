import { memo, useCallback, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import type { BookBlock } from '../../types/book';
import './ComicReadingSurface.css';

export type ComicReadingMode = 'strip' | 'page' | 'spread';
export type ComicReadingDirection = 'ltr' | 'rtl';
export type ComicSurfacePage = Extract<BookBlock, { type: 'image' }> & { originalSrc?: string };

export interface ComicReadingSurfaceProps {
  pages: readonly (ComicSurfacePage | undefined)[];
  knownDimensions?: ReadonlyMap<number, { width: number; height: number }>;
  pageIndex: number;
  ratio: number;
  jumpNonce: number;
  mode: ComicReadingMode;
  direction: ComicReadingDirection;
  onPageChange: (pageIndex: number, ratio: number) => void;
  onToggleControls: () => void;
  onPreview?: (image: ComicSurfacePage) => void;
  controlsBlocked?: boolean;
  pageGap?: number;
}

const STRIP_MAX_WIDTH = 920;
const DEFAULT_ASPECT = 1.5;
const MIN_STRIP_PAGE_HEIGHT = 48;
const SCROLL_IDLE_MS = 150;

type Position = { index: number; ratio: number };
type WindowRange = { start: number; end: number };
type ScrollAnchor = { top: number; position: Position };
type StripLayout = { offsets: Float64Array; width: number; reflowAnchor?: ScrollAnchor };

function pageAt(offsets: Float64Array, offset: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high - 1) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] <= offset) low = middle;
    else high = middle;
  }
  return low;
}

function positionAt(offsets: Float64Array, offset: number): Position {
  const index = pageAt(offsets, offset);
  const ratio = (offset - offsets[index]) / (offsets[index + 1] - offsets[index]);
  return { index, ratio: Math.min(1, Math.max(0, ratio)) };
}

function scrollTopAt(offsets: Float64Array, position: Position, viewportHeight: number) {
  const index = Math.min(position.index, offsets.length - 2);
  const offset = offsets[index] + (offsets[index + 1] - offsets[index]) * position.ratio;
  return Math.min(Math.max(0, offsets[offsets.length - 1] - viewportHeight), offset);
}

function scrollAnchorAt(offsets: Float64Array, top: number, previous: ScrollAnchor | undefined) {
  if (previous && Math.abs(previous.top - top) < 0.5) return previous.position;
  return positionAt(offsets, top);
}

function windowAt(offsets: Float64Array, top: number, height: number): WindowRange {
  const overscan = Math.min(360, height * 0.4);
  return {
    start: pageAt(offsets, Math.max(0, top - overscan)),
    end: pageAt(offsets, top + height + overscan) + 1,
  };
}

function samePosition(a: Position | undefined, b: Position) {
  return a?.index === b.index && Math.abs(a.ratio - b.ratio) < 0.0005;
}

const ComicPage = memo(function ComicPage({ page, index, onMeasure, onPreview }: {
  page?: ComicSurfacePage;
  index: number;
  onMeasure?: (index: number, ratio: number) => void;
  onPreview?: ComicReadingSurfaceProps['onPreview'];
}) {
  const assetRevision = useContext(BookAssetRevisionContext);
  const [failedSource, setFailedSource] = useState('');
  const [revision, setRevision] = useState(0);
  if (!page) return <div className="plip-comic-placeholder" aria-busy="true" />;
  const resolvedSrc = resolveBookAssetUrl(page.src, assetRevision);
  const caption = page.alt ?? page.caption ?? translate('第 {value1} 页', { value1: index + 1 });
  if (failedSource === resolvedSrc) {
    return (
      <div className="plip-comic-placeholder">
        <button
          type="button"
          className="plip-comic-retry"
          onClick={() => {
            setFailedSource('');
            setRevision((value) => value + 1);
          }}
        >
          {translate('重试')}
        </button>
      </div>
    );
  }
  return (
    <img
      key={revision}
      src={resolvedSrc}
      alt={caption}
      decoding="async"
      draggable={false}
      onLoad={onMeasure && ((event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalWidth > 0 && naturalHeight > 0) onMeasure(index, naturalHeight / naturalWidth);
      })}
      onError={() => setFailedSource(resolvedSrc)}
      onDoubleClick={onPreview && (() => onPreview(page))}
    />
  );
});

function ComicStrip({
  pages, knownDimensions, pageIndex, ratio, jumpNonce, onPageChange,
  onToggleControls, onPreview, controlsBlocked,
}: ComicReadingSurfaceProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const lastReported = useRef<Position | undefined>(undefined);
  const appliedLayout = useRef<{ offsets: Float64Array; jumpNonce: number } | undefined>(undefined);
  const anchor = useRef<ScrollAnchor | undefined>(undefined);
  const programmedScroll = useRef<number | undefined>(undefined);
  const lastUserScroll = useRef(-Infinity);
  const [measured, setMeasured] = useState<Record<number, number>>({});
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState<WindowRange>({ start: pageIndex, end: pageIndex + 1 });
  const readTarget = useEffectEvent(() => ({ index: pageIndex, ratio }));

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      const width = Math.min(element.clientWidth, STRIP_MAX_WIDTH);
      const height = element.clientHeight;
      setSize((previous) => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const proposedLayout = useMemo(() => {
    const offsets = new Float64Array(pages.length + 1);
    for (let index = 0; index < pages.length; index++) {
      const page = pages[index];
      const dimensions = page?.width && page.height ? page : knownDimensions?.get(index);
      const aspect = dimensions?.width && dimensions.height ? dimensions.height / dimensions.width : measured[index] ?? DEFAULT_ASPECT;
      offsets[index + 1] = offsets[index] + Math.max(MIN_STRIP_PAGE_HEIGHT, Math.round(size.width * aspect));
    }
    return { offsets, width: size.width };
  }, [pages, knownDimensions, measured, size.width]);

  const [layout, setLayout] = useState<StripLayout>(proposedLayout);
  const { offsets } = layout;

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || offsets === proposedLayout.offsets) return;
    const nextOffsets = proposedLayout.offsets;
    if (layout.width === proposedLayout.width && offsets.length === nextOffsets.length &&
      offsets.every((offset, index) => offset === nextOffsets[index])) return;

    let timer: number | undefined;
    const apply = () => {
      const top = Math.max(0, element.scrollTop);
      const elapsed = performance.now() - lastUserScroll.current;
      const canReanchor = elapsed >= SCROLL_IDLE_MS || layout.width !== proposedLayout.width ||
        offsets.length !== nextOffsets.length || appliedLayout.current?.jumpNonce !== jumpNonce;
      const position = scrollAnchorAt(offsets, top, anchor.current);
      // A scrollTop correction during momentum can cancel native scrolling. Let
      // dimensions ahead of the viewport load immediately and defer corrections.
      if (!canReanchor && Math.abs(scrollTopAt(nextOffsets, position, element.clientHeight) - top) >= 0.5) {
        timer = window.setTimeout(apply, Math.max(1, SCROLL_IDLE_MS - elapsed));
        return;
      }
      setLayout({ ...proposedLayout, reflowAnchor: { top, position } });
    };
    apply();
    return () => window.clearTimeout(timer);
  }, [jumpNonce, layout, offsets, proposedLayout]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !layout.width) return;
    const previous = appliedLayout.current;
    const explicitJump = previous?.jumpNonce !== jumpNonce;
    const oldTop = Math.max(0, element.scrollTop);

    if (explicitJump || previous.offsets !== offsets) {
      const maxTop = Math.max(0, offsets[offsets.length - 1] - element.clientHeight);
      const snapshot = layout.reflowAnchor;
      // The browser may already have clamped scrollTop after a shorter track was rendered.
      const clamped = snapshot && snapshot.top > maxTop && Math.abs(oldTop - maxTop) < 1;
      const position = explicitJump
        ? readTarget()
        : clamped ? snapshot.position : scrollAnchorAt(previous.offsets, oldTop, anchor.current);
      const targetTop = scrollTopAt(offsets, position, element.clientHeight);
      if (Math.abs(oldTop - targetTop) >= 0.5) {
        element.scrollTop = targetTop;
        if (Math.abs(oldTop - element.scrollTop) >= 0.5) programmedScroll.current = element.scrollTop;
      }
      anchor.current = { top: Math.max(0, element.scrollTop), position };
      if (explicitJump) lastReported.current = position;
    }
    appliedLayout.current = { offsets, jumpNonce };

    const range = windowAt(offsets, element.scrollTop, size.height);
    setVisible((previous) => previous.start === range.start && previous.end === range.end ? previous : range);
  }, [jumpNonce, layout, offsets, size.height]);

  const trackScroll = useEffectEvent((element: HTMLDivElement) => {
    if (!layout.width) return;
    // Safari can report negative offsets during elastic scrolling.
    const top = Math.max(0, element.scrollTop);
    const atEnd = top > 0 && top + size.height >= offsets[offsets.length - 1] - 1;
    const position = atEnd ? { index: offsets.length - 2, ratio: 1 } : positionAt(offsets, top);
    const range = windowAt(offsets, top, size.height);
    anchor.current = { top, position };
    setVisible((previous) => previous.start === range.start && previous.end === range.end ? previous : range);
    if (samePosition(lastReported.current, position)) return;
    lastReported.current = position;
    onPageChange(position.index, position.ratio);
  });

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    let frame = 0;
    const onScroll = () => {
      const programmed = programmedScroll.current;
      programmedScroll.current = undefined;
      if (programmed !== undefined && Math.abs(element.scrollTop - programmed) < 0.5) {
        window.cancelAnimationFrame(frame);
        frame = 0;
        return;
      }
      lastUserScroll.current = performance.now();
      if (!frame) frame = window.requestAnimationFrame(() => {
        frame = 0;
        trackScroll(element);
      });
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      element.removeEventListener('scroll', onScroll);
    };
  }, []);

  const measureImage = useCallback((index: number, aspect: number) => {
    if (pages[index]?.width && pages[index]?.height) return;
    setMeasured((previous) => previous[index] === aspect ? previous : { ...previous, [index]: aspect });
  }, [pages]);

  const initialPress = useRef<{ x: number; y: number; top: number } | null>(null);
  const toggleIfTap = (event: MouseEvent<HTMLDivElement>) => {
    if (controlsBlocked || (event.target as Element).closest('button')) return;
    const press = initialPress.current;
    initialPress.current = null;
    if (press && (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12 ||
      Math.abs(event.currentTarget.scrollTop - press.top) > 12)) return;
    onToggleControls();
  };

  return (
    <div
      ref={viewport}
      className="plip-comic-surface plip-comic-strip"
      aria-label={translate('上下滚动')}
      tabIndex={controlsBlocked ? -1 : 0}
      onPointerDown={({ clientX, clientY, currentTarget }) => {
        initialPress.current = { x: clientX, y: clientY, top: currentTarget.scrollTop };
      }}
      onClick={toggleIfTap}
    >
      <div className="plip-comic-strip-track" style={{ height: offsets[offsets.length - 1] }}>
        {Array.from({ length: Math.min(pages.length, visible.end) - visible.start }, (_, offset) => {
          const index = visible.start + offset;
          return (
            <div
              key={index}
              data-comic-page={index + 1}
              className="plip-comic-strip-page"
              style={{ top: offsets[index], height: offsets[index + 1] - offsets[index] }}
            >
              <ComicPage index={index} page={pages[index]} onMeasure={measureImage} onPreview={onPreview} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ComicPaged({
  pages, pageIndex, mode, direction, onPreview, controlsBlocked, pageGap,
}: ComicReadingSurfaceProps) {
  const spread = mode === 'spread';
  const step = spread ? 2 : 1;
  const start = Math.floor(pageIndex / step) * step;
  const count = Math.min(step, pages.length - start);

  return (
    <div
      className="plip-comic-surface plip-comic-paged"
      data-comic-shared-paper=""
      aria-label={translate(spread ? '桌面双栏' : '单页翻页')}
      tabIndex={controlsBlocked ? -1 : 0}
    >
      <div
        className="plip-comic-spread"
        dir={direction}
        data-paired={count === 2 || undefined}
        data-image-active-spread=""
        data-comic-paper-spread=""
        data-comic-page-start={start}
        style={spread ? { columnGap: pageGap } : undefined}
      >
        {Array.from({ length: count }, (_, offset) => (
          <div key={start + offset} data-comic-page={start + offset + 1} className="plip-comic-paged-page">
            <ComicPage page={pages[start + offset]} index={start + offset} onPreview={onPreview} />
          </div>
        ))}
      </div>
    </div>
  );
}

export const ComicReadingSurface = memo(function ComicReadingSurface(props: ComicReadingSurfaceProps) {
  useLocale();
  const pageIndex = Math.max(0, Math.min(props.pages.length - 1, Math.trunc(props.pageIndex) || 0));
  const ratio = Math.max(0, Math.min(1, props.ratio || 0));
  if (props.pages.length === 0) return null;
  return props.mode === 'strip'
    ? <ComicStrip {...props} pageIndex={pageIndex} ratio={ratio} />
    : <ComicPaged {...props} pageIndex={pageIndex} ratio={ratio} />;
});
