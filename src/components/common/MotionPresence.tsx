import { cloneElement, createContext, useContext, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { isMotionReduced } from '../../lib/eink';

const ClosingContext = createContext(false);
// A closing drawer slides its full width/height (385ms). Keep it mounted
// slightly past that so the exit glide is never cut off early.
const EXIT_TIMEOUT_MS = 420;
// Popovers and SelectMenus exit in 125ms. Keep a small buffer so CSS fade/scale
// never clips early without holding closed popovers in the DOM for 420ms.
const POPOVER_EXIT_MS = 160;
// Secondary subpages fade out in 130ms on desktop and pop out in 300ms on
// mobile/touch. Keep a small buffer so CSS transitions never clip early.
const SUBPAGE_DESKTOP_EXIT_MS = 150;
const SUBPAGE_MOBILE_EXIT_MS = 320;

export function getSubpageExitMs() {
  if (isMotionReduced()) return 0;
  if (typeof window === 'undefined' || !window.matchMedia) return SUBPAGE_MOBILE_EXIT_MS;
  return window.matchMedia('(max-width: 639px), (pointer: coarse)').matches
    ? SUBPAGE_MOBILE_EXIT_MS
    : SUBPAGE_DESKTOP_EXIT_MS;
}

export function useMotionClosing() {
  return useContext(ClosingContext);
}

export function MotionPresence({
  children,
  exitMs = EXIT_TIMEOUT_MS,
}: {
  children: ReactElement | false | null | undefined;
  /** How long a closing view stays mounted. Match the CSS exit so it is not cut off. */
  exitMs?: number;
}) {
  const open = Boolean(children);
  const lastChildRef = useRef<ReactElement | null>(null);
  const [exiting, setExiting] = useState<ReactElement | null>(null);

  if (open && exiting !== null) {
    setExiting(null);
  } else if (!open && exiting === null && lastChildRef.current !== null) {
    setExiting(lastChildRef.current);
  }

  const closing = !open && exiting !== null;

  useLayoutEffect(() => {
    if (children) {
      lastChildRef.current = children;
    }
  }, [children]);

  useLayoutEffect(() => {
    if (!closing) return;
    lastChildRef.current = null;
    const remove = () => setExiting(null);
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (isMotionReduced()) {
      remove();
      return;
    }
    const onPreferenceChange = (event: MediaQueryListEvent) => {
      if (event.matches) remove();
    };
    const timeout = window.setTimeout(remove, exitMs);
    preference.addEventListener('change', onPreferenceChange);
    return () => {
      window.clearTimeout(timeout);
      preference.removeEventListener('change', onPreferenceChange);
    };
  }, [closing, exitMs]);

  return (
    <ClosingContext.Provider value={closing}>
      {children || exiting}
    </ClosingContext.Provider>
  );
}

type MotionElement = ReactElement<{
  className?: string;
  inert?: boolean;
  'aria-hidden'?: boolean;
  'data-motion-state'?: string;
}>;

function MotionLayer({ element, className }: { element: MotionElement; className: string }) {
  const closing = useMotionClosing();
  return cloneElement(element, {
    className: `${className} ${element.props.className ?? ''}`,
    inert: closing || element.props.inert,
    'aria-hidden': closing || element.props['aria-hidden'],
    'data-motion-state': closing ? 'closing' : 'open',
  });
}

export function PopoverPresence({ children }: { children: MotionElement | false | null | undefined }) {
  return <MotionPresence exitMs={POPOVER_EXIT_MS}>{children && <MotionLayer element={children} className="plip-motion-popover" />}</MotionPresence>;
}

export function ScreenPresence({
  children,
  exitMs,
}: {
  children: MotionElement | false | null | undefined;
  exitMs?: number;
}) {
  return (
    <MotionPresence exitMs={exitMs ?? getSubpageExitMs()}>
      {children && <MotionLayer element={children} className="plip-motion-screen" />}
    </MotionPresence>
  );
}
