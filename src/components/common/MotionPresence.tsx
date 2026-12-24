import { cloneElement, createContext, useContext, useLayoutEffect, useState, type ReactElement } from 'react';

const ClosingContext = createContext(false);
// A closing drawer slides its own full width or height, which takes 220ms.
// Unmounting sooner cuts that slide off.
const EXIT_TIMEOUT_MS = 240;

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
  const [previous, setPrevious] = useState(children || null);
  const closing = !open && previous !== null;
  if (children && children !== previous) setPrevious(children);

  useLayoutEffect(() => {
    if (!closing) return;
    const remove = () => setPrevious(null);
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (preference.matches) {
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
      {children || previous}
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
  return <MotionPresence>{children && <MotionLayer element={children} className="plip-motion-popover" />}</MotionPresence>;
}

export function ScreenPresence({
  children,
  exitMs,
}: {
  children: MotionElement | false | null | undefined;
  exitMs?: number;
}) {
  return <MotionPresence exitMs={exitMs}>{children && <MotionLayer element={children} className="plip-motion-screen" />}</MotionPresence>;
}
