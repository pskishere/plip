/**
 * The YouTube play-button mark: a rounded red badge with a white triangle.
 *
 * It is a brand mark rather than a UI glyph, so it lives outside the
 * Heroicons UI set (src/components/icons/IconfontIcons.tsx) which only holds
 * generic interface icons.
 *
 * The badge is 28×20, so the drawing sits in a square 28×28 canvas: a
 * caller can then use any square size class without the mark being
 * squashed into a sliver.
 */
export function YoutubeIcon({ className, size }: { className?: string; size?: number | string }) {
  return (
    <svg
      viewBox="0 0 28 28"
      width={size ?? '1em'}
      height={size ?? '1em'}
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={`block shrink-0 ${className ?? ''}`.trim()}
    >
      <g transform="translate(0 4)">
        <path
          d="M27.4 3.13a3.52 3.52 0 0 0-2.48-2.49C22.79 0 14 0 14 0S5.21 0 3.08.64A3.52 3.52 0 0 0 .6 3.13C0 5.26 0 10 0 10s0 4.74.6 6.87a3.52 3.52 0 0 0 2.48 2.49C5.21 20 14 20 14 20s8.79 0 10.92-.64a3.52 3.52 0 0 0 2.48-2.49C28 14.74 28 10 28 10s0-4.74-.6-6.87Z"
          fill="#FF0000"
        />
        {/* A play triangle with softened corners: the sharp corner reads as
            a sliver once the mark is scaled down. */}
        <path
          d="M10.9 14.85a.55.55 0 0 1-.83-.47V5.62a.55.55 0 0 1 .83-.47l7.9 4.38a.55.55 0 0 1 0 .94l-7.9 4.38Z"
          fill="#fff"
        />
      </g>
    </svg>
  );
}
