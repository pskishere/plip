import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react';

export type PageMotionDirection = 'forward' | 'back';

const PageMotionContext = createContext<{
  direction: PageMotionDirection;
  leaving: string | null;
  /** False until the first switch, so the opening page does not slide in. */
  armed: boolean;
}>({ direction: 'forward', leaving: null, armed: false });

/** Tells the mounted pages which way the latest switch moved. */
export function PageMotionProvider({
  direction,
  leaving,
  armed,
  children,
}: {
  direction: PageMotionDirection;
  leaving: string | null;
  armed: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ direction, leaving, armed }), [direction, leaving, armed]);
  return <PageMotionContext.Provider value={value}>{children}</PageMotionContext.Provider>;
}

const FrozenPage = memo(
  function FrozenPage({ children }: { frozen: boolean; children: ReactNode }) {
    return <>{children}</>;
  },
  (prev, next) => prev.frozen && next.frozen,
);

/**
 * Keeps a page mounted after the first visit.
 *
 * Switching sections used to unmount the page, so search results, scroll
 * position, and drafts disappeared. A hidden page stays in the tree: it is
 * inert and invisible, and it does not use display:none, so coming back does
 * not restart its entrance animation or reset its scroll position.
 *
 * When `frozen` is true (inactive tab or occluded behind the reader), React
 * reconciliation for the subtree is paused until the page becomes interactive
 * again.
 */
export function KeptPage({
  page,
  active,
  peeking = false,
  premount = false,
  frozen = !active,
  children,
}: {
  /** Stable id used to tell which page is sliding out. */
  page: string;
  active: boolean;
  /** Direction side ('next' | 'prev') while a live horizontal tab-swipe is peeking this neighbor tab. */
  peeking?: false | 'next' | 'prev';
  /** Mounts the shell proactively on idle so first swipe/tap has zero cold-mount hitch. */
  premount?: boolean;
  frozen?: boolean;
  children: ReactNode;
}) {
  const motion = useContext(PageMotionContext);
  const isPeeking = Boolean(peeking);
  const [seen, setSeen] = useState(active || isPeeking || premount);
  if ((active || isPeeking || premount) && !seen) setSeen(true);
  if (!seen) return null;
  return (
    <div
      className="plip-kept-page"
      data-kept-page={page}
      data-active={active ? '' : undefined}
      data-swipe-incoming={!active && peeking ? peeking : undefined}
      data-page-enter={active && motion.armed && motion.leaving !== null ? motion.direction : undefined}
      data-leaving={!active && motion.leaving === page ? motion.direction : undefined}
      inert={!active}
      aria-hidden={active ? undefined : true}
    >
      <FrozenPage frozen={frozen && !isPeeking}>{children}</FrozenPage>
    </div>
  );
}
