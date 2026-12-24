import { createContext, memo, useContext, useState, type ReactNode } from 'react';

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
  return <PageMotionContext.Provider value={{ direction, leaving, armed }}>{children}</PageMotionContext.Provider>;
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
  frozen = !active,
  children,
}: {
  /** Stable id used to tell which page is sliding out. */
  page: string;
  active: boolean;
  frozen?: boolean;
  children: ReactNode;
}) {
  const motion = useContext(PageMotionContext);
  const [seen, setSeen] = useState(active);
  if (active && !seen) setSeen(true);
  if (!seen) return null;
  return (
    <div
      className="plip-kept-page"
      data-active={active ? '' : undefined}
      data-page-enter={active && motion.armed ? motion.direction : undefined}
      data-leaving={!active && motion.leaving === page ? motion.direction : undefined}
      inert={!active}
      aria-hidden={active ? undefined : true}
    >
      <FrozenPage frozen={frozen}>{children}</FrozenPage>
    </div>
  );
}
