import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Keeps a view mounted for `durationMs` after `begin()` so it can animate out
 * before `onFinish` swaps it away. Calling `begin()` again restarts the timer.
 */
export function useExitTransition(durationMs: number | (() => number), onFinish: () => void) {
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<number | null>(null);
  const finishRef = useRef(onFinish);
  finishRef.current = onFinish;
  const durationRef = useRef(durationMs);
  durationRef.current = durationMs;

  const clearTimer = useCallback(() => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const cancel = useCallback(() => {
    clearTimer();
    setClosing(false);
  }, [clearTimer]);

  const begin = useCallback(() => {
    clearTimer();
    setClosing(true);
    const delay = typeof durationRef.current === 'function' ? durationRef.current() : durationRef.current;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setClosing(false);
      finishRef.current();
    }, delay);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  return { closing, begin, cancel };
}
