import { cloneElement, createContext, useContext, useLayoutEffect, useState, type ReactElement } from 'react';

const ClosingContext = createContext(false);
const EXIT_TIMEOUT_MS = 180;

export function useMotionClosing() {
  return useContext(ClosingContext);
}

export function MotionPresence({ children }: { children: ReactElement | false | null | undefined }) {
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
    const timeout = window.setTimeout(remove, EXIT_TIMEOUT_MS);
    preference.addEventListener('change', onPreferenceChange);
    return () => {
      window.clearTimeout(timeout);
      preference.removeEventListener('change', onPreferenceChange);
    };
  }, [closing]);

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

export function ScreenPresence({ children }: { children: MotionElement | false | null | undefined }) {
  return <MotionPresence>{children && <MotionLayer element={children} className="plip-motion-screen" />}</MotionPresence>;
}
