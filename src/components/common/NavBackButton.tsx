import { triggerHaptic } from '../../lib/native/haptics';
import { ChevronLeft } from '../icons/IconfontIcons';

function BackChevronIcon({
  className = 'size-[19px]',
}: {
  className?: string;
}) {
  return <ChevronLeft className={className} aria-hidden="true" />;
}

interface NavBackButtonProps {
  onClick: () => void;
  /** Accessible label & tooltip (e.g. "返回书架") */
  label: string;
  /** Optional short label shown alongside the chevron on desktop toolbars (e.g. "书架") */
  desktopLabel?: string;
  /** `default` matches 15px page breadcrumb headers; `compact` fits dense reader/drawer toolbars. */
  size?: 'default' | 'compact';
  className?: string;
}

/**
 * Minimalist native-app back button (Apple Books / Linear breadcrumb style):
 * - Touch / mobile: clean borderless SF-proportioned chevron with flush optical margin
 *   and expanded 44pt+ hit area; tactile opacity + scale fade on press.
 * - Desktop (`page-desktop`): pure typographic breadcrumb link with subtle color &
 *   chevron nudge on hover (zero boxy hover fill) so it harmonizes with sibling titles.
 */
export function NavBackButton({
  onClick,
  label,
  desktopLabel,
  size = 'default',
  className = '',
}: NavBackButtonProps) {
  const isCompact = size === 'compact';
  return (
    <button
      type="button"
      onClick={() => {
        triggerHaptic('light');
        onClick();
      }}
      title={label}
      aria-label={label}
      className={`plip-nav-back plip-nav-hit group/back relative -ml-1.5 inline-flex shrink-0 cursor-pointer items-center justify-start rounded-full text-[var(--plip-ink)] transition-colors page-desktop:-ml-0.5 page-desktop:h-7 page-desktop:w-auto page-desktop:justify-center page-desktop:gap-1 page-desktop:rounded-md page-desktop:px-0 page-desktop:text-[var(--plip-ink-muted)] page-desktop:hover:text-[var(--plip-ink)] ${
        isCompact ? 'h-9 w-7.5' : 'h-10 w-8'
      } ${className}`}
    >
      <BackChevronIcon
        className={`transition-transform duration-150 page-desktop:group-hover/back:-translate-x-0.5 ${
          isCompact ? 'size-[18px] page-desktop:size-[14px]' : 'size-[19px] page-desktop:size-[15px]'
        }`}
      />
      {desktopLabel && (
        <span
          className={`hidden font-medium tracking-[-0.01em] page-desktop:inline ${
            isCompact ? 'text-[13px] leading-5' : 'text-[15px] leading-6'
          }`}
        >
          {desktopLabel}
        </span>
      )}
    </button>
  );
}
