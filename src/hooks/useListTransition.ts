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

    // Fade the updated collection in place so scroll and selection stay intact (no jumping).
    const animation = list.animate(
      [{ opacity: 0.76 }, { opacity: 1 }],
      { duration: 150, easing: 'ease-out' },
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
