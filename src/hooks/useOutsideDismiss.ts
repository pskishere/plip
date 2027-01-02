import { useEffect, useRef } from 'react';

export interface UseOutsideDismissOptions {
  /** Whether the floating menu, popover, or inline picker is currently open. */
  open: boolean;
  /** Called when the user interacts outside the popup or presses Escape. */
  onDismiss: () => void;
  /** Returns true when the pointer target belongs to the popup or its toggle trigger. */
  isInside: (target: Node) => boolean;
  /** Dismiss on Escape key as well (defaults to true). */
  escape?: boolean;
  /** Optional guard returning true to ignore Escape (e.g. when inside an inert container). */
  ignoreEscape?: () => boolean;
}

/**
 * Dismisses a floating menu, popover, or dropdown immediately whenever the user
 * clicks blank space or any other control anywhere in the app (capture phase so
 * controls that stop propagation still close the open popover and run in one click).
 */
export function useOutsideDismiss({
  open,
  onDismiss,
  isInside,
  escape = true,
  ignoreEscape,
}: UseOutsideDismissOptions): void {
  const onDismissRef = useRef(onDismiss);
  const isInsideRef = useRef(isInside);
  const ignoreEscapeRef = useRef(ignoreEscape);
  onDismissRef.current = onDismiss;
  isInsideRef.current = isInside;
  ignoreEscapeRef.current = ignoreEscape;

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (isInsideRef.current(target)) return;
      onDismissRef.current();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!escape || event.isComposing || event.key !== 'Escape') return;
      if (ignoreEscapeRef.current?.()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onDismissRef.current();
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    if (escape) {
      window.addEventListener('keydown', handleKeyDown, true);
    }
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      if (escape) {
        window.removeEventListener('keydown', handleKeyDown, true);
      }
    };
  }, [open, escape]);
}
