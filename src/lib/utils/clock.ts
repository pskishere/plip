/**
 * Shared time formatting helpers.
 *
 * These used to be copy-pasted in half a dozen modules (each with its own
 * `padStart` incantation). Keeping one implementation means a fix to, say,
 * the negative-number or the hour handling applies everywhere at once.
 */

/** Clamp to a non-negative whole number of seconds. */
function wholeSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0;
  return Math.max(0, Math.floor(seconds));
}

/**
 * Format seconds as `m:ss`, or `h:mm:ss` when there is at least one hour.
 *
 * No locale round-trip, so it behaves identically in Node tests and in the
 * WebView.
 */
export function formatClock(seconds: number): string {
  const total = wholeSeconds(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/**
 * Format seconds as `m:ss`, even past an hour.
 *
 * Used for short media durations where the hour part is noise. Pass
 * `padMinutes` to keep the legacy `mm:ss` shape.
 */
export function formatClockShort(seconds: number, padMinutes = false): string {
  const total = wholeSeconds(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  const mm = padMinutes ? String(m).padStart(2, '0') : String(m);
  return `${mm}:${String(s).padStart(2, '0')}`;
}
