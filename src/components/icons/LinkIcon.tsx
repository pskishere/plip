/**
 * A chain link glyph.
 *
 * It is a stroke icon rather than a filled one, so it lives next to the
 * brand marks (src/components/icons/YoutubeIcon.tsx) instead of in the
 * iconfont table, which only holds filled shapes.
 */
export function LinkIcon({ className, size }: { className?: string; size?: number | string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size ?? '1em'}
      height={size ?? '1em'}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`block shrink-0 ${className ?? ''}`.trim()}
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}
