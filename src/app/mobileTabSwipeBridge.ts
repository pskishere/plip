/**
 * Imperative zero-re-render bridge connecting horizontal tab-swipe physics
 * (`useWorkspaceTabSwipe`) to the floating mobile bottom tab bar's highlight
 * pill (`AppMobileNav`) so the pill glides 1:1 with the user's finger at 120Hz.
 */
type TabPillListener = (fractionalIndex: number | null, swiping: boolean) => void;

let listener: TabPillListener | null = null;

export function registerMobileTabPillDriver(fn: TabPillListener | null): () => void {
  listener = fn;
  return () => {
    if (listener === fn) listener = null;
  };
}

export function driveMobileTabPill(fractionalIndex: number | null, swiping: boolean): void {
  listener?.(fractionalIndex, swiping);
}
