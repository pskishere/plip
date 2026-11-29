import { useLayoutEffect, useRef } from 'react';

export function useListTransition<Element extends HTMLElement>(changeKey: string) {
  const ref = useRef<Element>(null);
  const previousKey = useRef(changeKey);

  useLayoutEffect(() => {
    if (previousKey.current === changeKey) return;
    previousKey.current = changeKey;
    const list = ref.current;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!list || !list.animate || preference.matches) return;

    // Animate the updated collection in place so scroll and selection stay intact.
    const animation = list.animate(
      [{ opacity: 0.72, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 180, easing: 'cubic-bezier(0.22, 0.72, 0.28, 1)' },
    );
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
