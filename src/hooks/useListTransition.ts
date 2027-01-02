import { useLayoutEffect, useRef } from 'react';
import { isMotionReduced } from '../lib/eink';

export function useListTransition<Element extends HTMLElement>(changeKey: string) {
  const ref = useRef<Element>(null);
  const previousKey = useRef(changeKey);

  useLayoutEffect(() => {
    if (previousKey.current === changeKey) return;
    previousKey.current = changeKey;
    const list = ref.current;
    if (!list || !list.animate || isMotionReduced()) return;

    // Glide the updated collection softly in place so scroll and selection stay intact.
    const animation = list.animate(
      [
        { opacity: 0.72, transform: 'translate3d(0, 6px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 320, easing: 'cubic-bezier(0.22, 0.84, 0.24, 1)' },
    );
    const preference = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    if (!preference) {
      return () => {
        animation.cancel();
      };
    }
    const onPreferenceChange = (event: MediaQueryListEvent) => {
      if (event.matches) animation.cancel();
    };
    preference.addEventListener('change', onPreferenceChange);
    return () => {
      animation.cancel();
      preference.removeEventListener('change', onPreferenceChange);
    };
  }, [changeKey]);

  return ref;
}
