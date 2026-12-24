/** Promote once the next chapter has climbed into the top of the viewport. */
export const SCROLL_PROMOTE_RATIO = 0.35;
/** Hand the chapter back only after it has been scrolled back down past this line. */
export const SCROLL_DEMOTE_RATIO = 0.65;
/**
 * A short chapter can be promoted at the scroll end before it reaches the
 * forward line, but never while its top is still inside the demote band.
 * Promoting there hands the chapter straight back on the next frame, and the
 * min-height swap yanks the page both ways.
 */
export const SCROLL_END_PROMOTE_RATIO = 0.5;

export function shouldPromoteToNextChapter(
  seamFromTop: number,
  viewportHeight: number,
  atScrollEnd: boolean,
  previousStillVisible = false,
) {
  // Never unmount the previous chapter while it is still visible in the viewport;
  // doing so above a short active chapter clamps scrollTop to 0 and immediately
  // bounces back to the previous chapter.
  if (!(viewportHeight > 0) || previousStillVisible) return false;
  const ratio = seamFromTop / viewportHeight;
  return ratio <= SCROLL_PROMOTE_RATIO || (atScrollEnd && ratio <= SCROLL_END_PROMOTE_RATIO);
}

export function shouldDemoteToPreviousChapter(
  articleTopFromViewportTop: number,
  viewportHeight: number,
  previousStillVisible: boolean,
  atScrollStart: boolean,
  previousHeight = Number.POSITIVE_INFINITY,
) {
  // A collapsed picture reports scroll-start for one frame. Handing the
  // chapter back then yanks it forward again when the picture returns.
  if (atScrollStart) return previousStillVisible && previousHeight >= 48;
  if (!(viewportHeight > 0) || !previousStillVisible) return false;
  return articleTopFromViewportTop / viewportHeight >= SCROLL_DEMOTE_RATIO;
}
