import { isMotionReduced } from '../../lib/eink';
import { useLocale, translate } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import type { BookBlock, PageFlipStyle } from '../../types/book';

export interface ImagePage {
  blockIndex: number;
  image: Extract<BookBlock, { type: 'image' }>;
}

interface Spread {
  id: string;
  pages: Array<ImagePage | null>;
  columns: number;
}

interface PageTurn {
  seq: number;
  dir: 'next' | 'prev';
}

interface SpreadPresentation {
  spread: Spread;
  transition?: { from: Spread; turn: PageTurn; style: PageFlipStyle };
}

interface ImagePageSpreadProps {
  chapterId: string;
  pages: Array<ImagePage | null>;
  pageIndex: number;
  pagesPerSpread: number;
  gap: number;
  turn: PageTurn | null;
  flipStyle: PageFlipStyle;
  flashingBlock: number | null;
  onPreview: (src: string, caption?: string) => void;
}

export const ImagePageSpread = memo(function ImagePageSpread({
  chapterId, pages, pageIndex, pagesPerSpread, gap, turn, flipStyle, flashingBlock, onPreview,
}: ImagePageSpreadProps) {
  const assetRevision = useContext(BookAssetRevisionContext);
  const requestedIndex = Math.min(pageIndex, Math.ceil(pages.length / pagesPerSpread) - 1);
  useLocale();
  const neighboringSpreads = useMemo(() => {
    const result: Spread[] = [];
    for (const index of [requestedIndex, requestedIndex + 1, requestedIndex - 1]) {
      const start = index * pagesPerSpread;
      if (start < 0 || start >= pages.length) continue;
      result.push({
        id: `${chapterId}:${pagesPerSpread}:${index}`,
        pages: pages.slice(start, start + pagesPerSpread),
        columns: pagesPerSpread,
      });
    }
    return result;
  }, [chapterId, pages, requestedIndex, pagesPerSpread]);
  const requested = neighboringSpreads[0];
  const [presentation, setPresentation] = useState<SpreadPresentation>(() => ({ spread: requested }));
  const { spread: displayed, transition } = presentation;
  const rootRef = useRef<HTMLDivElement>(null);
  const decodes = useRef(new WeakMap<HTMLImageElement, Promise<void>>());
  const lastTurn = useRef<number | null>(null);
  const mounted = new Map(neighboringSpreads.map((spread) => [spread.id, spread]));
  mounted.set(displayed.id, displayed);
  if (transition) mounted.set(transition.from.id, transition.from);

  // Keep decoded neighbors in the same DOM order when the active spread changes.
  const layers = Array.from(mounted.values()).sort((a, b) => a.id.localeCompare(b.id));

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const prepare = (spread: Spread) => {
      const layer = Array.from(root.children).find((child) => child.getAttribute('data-image-spread') === spread.id);
      return Promise.all(Array.from(layer?.querySelectorAll('img') ?? [], (image) => {
        const pending = decodes.current.get(image);
        if (pending) return pending;
        const decoded = image.decode().catch(() => {});
        decodes.current.set(image, decoded);
        return decoded;
      }));
    };

    let cancelled = false;
    // Keep the last painted spread until both incoming pages are decoded.
    void prepare(requested).then(() => {
      if (cancelled) return;
      const motion = flipStyle === 'slide' && turn && lastTurn.current !== turn.seq &&
        !isMotionReduced() ? turn : null;
      if (turn) lastTurn.current = turn.seq;
      setPresentation((previous) => {
        if (previous.spread.id === requested.id) return previous;
        return {
          spread: requested,
          transition: motion && !previous.transition && previous.spread.columns === requested.columns
            ? { from: previous.spread, turn: motion, style: flipStyle }
            : undefined,
        };
      });
      for (const spread of neighboringSpreads.slice(1)) void prepare(spread);
    });
    return () => { cancelled = true; };
  }, [requested, neighboringSpreads, turn, flipStyle, assetRevision]);

  useLayoutEffect(() => {
    if (!transition) return;
    const animations = rootRef.current?.querySelector('[data-image-active-spread]')?.getAnimations?.() ?? [];
    let cancelled = false;
    const finish = () => {
      if (!cancelled) {
        setPresentation((current) => current.transition === transition
          ? { spread: current.spread }
          : current);
      }
    };
    if (animations.length === 0) finish();
    else void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
    return () => { cancelled = true; };
  }, [transition]);

  return (
    <div ref={rootRef} className="plip-image-pages">
      {layers.map((spread) => {
        const visible = spread.id === displayed.id;
        return (
          <div
            key={spread.id}
            data-image-spread={spread.id}
            data-image-active-spread={visible ? '' : undefined}
            data-image-previous-spread={transition?.from.id === spread.id ? '' : undefined}
            data-image-turn={visible ? transition?.style : undefined}
            data-image-turn-direction={visible ? transition?.turn.dir : undefined}
            aria-hidden={!visible}
            className="plip-image-spread"
            style={{ gridTemplateColumns: `repeat(${spread.columns}, minmax(0, 1fr))`, columnGap: gap }}
          >
            {spread.pages.map((page, index) => page ? (
              <figure
                key={`${page.blockIndex}:${index}`}
                data-block-idx={page.blockIndex}
                className={visible && flashingBlock === page.blockIndex ? 'plip-flash-block' : undefined}
              >
                <img
                  key={assetRevision}
                  src={resolveBookAssetUrl(page.image.src, assetRevision)}
                  alt={page.image.alt ?? page.image.caption ?? ''}
                  decoding="async"
                  title={translate("双击查看或保存图片")}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    onPreview(page.image.src, page.image.caption || page.image.alt);
                  }}
                />
              </figure>
            ) : (
              <div key={`empty:${index}`} />
            ))}
          </div>
        );
      })}
    </div>
  );
});
