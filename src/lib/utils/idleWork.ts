/**
 * Run work when the browser is idle.
 *
 * `requestIdleCallback` is missing on older WebKit builds, so the work falls
 * back to a timeout. The callback is dropped when the page is torn down
 * before the browser gets to it.
 */
export function scheduleIdleWork(work: () => void, timeoutMs = 600): void {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => work(), { timeout: timeoutMs });
    return;
  }
  window.setTimeout(work, 32);
}
