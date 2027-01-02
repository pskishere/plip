import { memo, type ReactNode } from 'react';
import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { comicArchiveCoverSrc } from '../../lib/native/comicArchive';
import type { BookMeta } from '../../types/book';
import { getCoverPalette } from '../../lib/parsers/coverGenerator';

interface BookCoverProps {
  book: Pick<BookMeta, 'title' | 'author' | 'format' | 'coverDataUrl' | 'coverTheme'> & { id?: string };
  size?: 'xs' | 'thumb' | 'sm' | 'md' | 'lg';
  eager?: boolean;
  /** Mark only top LCP candidate covers (1–2 per viewport) so they don't compete for fetch bandwidth. */
  priority?: boolean;
  className?: string;
  children?: ReactNode;
}

function areBookCoverPropsEqual(prev: BookCoverProps, next: BookCoverProps): boolean {
  return (
    prev.size === next.size
    && Boolean(prev.eager) === Boolean(next.eager)
    && Boolean(prev.priority) === Boolean(next.priority)
    && prev.className === next.className
    && prev.children === next.children
    && prev.book.id === next.book.id
    && prev.book.title === next.book.title
    && prev.book.author === next.book.author
    && prev.book.format === next.book.format
    && prev.book.coverDataUrl === next.book.coverDataUrl
    && prev.book.coverTheme === next.book.coverTheme
  );
}

export const BookCover = memo(function BookCover({
  book,
  size = 'md',
  eager = false,
  priority = false,
  className = '',
  children,
}: BookCoverProps) {
  const isCompactCover = size === 'xs' || size === 'thumb' || size === 'sm';
  const sizeClasses =
    size === 'xs'
      ? 'w-3.5 h-5 text-[8px]'
      : size === 'thumb'
      ? 'w-[1.875rem] h-10 text-[8.5px]'
      : size === 'sm'
      ? 'w-11 h-[60px] text-[9.5px]'
      : size === 'lg'
      ? 'w-32 h-[176px] text-sm'
      : 'w-full aspect-[3/4.15]';

  if (book.coverDataUrl) {
    return (
      <div
        data-book-cover-id={book.id}
        data-cover-kind="image"
        className={`plip-book-cover bg-[var(--plip-surface-muted)] ${sizeClasses} ${className}`}
      >
        <img
          src={resolveBookAssetUrl(comicArchiveCoverSrc(book.coverDataUrl))}
          alt={book.title}
          width={240}
          height={332}
          className="h-full w-full object-cover select-none"
          loading={eager || priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : undefined}
          decoding="async"
        />
        {children}
      </div>
    );
  }

  const palette = getCoverPalette(book.coverTheme);

  return (
    <div
      data-book-cover-id={book.id}
      data-cover-kind="typo"
      className={`plip-book-cover select-none flex flex-col justify-between ${sizeClasses} ${className}`}
      style={{ background: palette.bg, color: palette.text }}
    >
      {/* Subtle geometric editorial accent (radial gradient avoids GPU blur layer per card) */}
      <div
        className="pointer-events-none absolute -top-6 -right-6 h-32 w-32 rounded-full opacity-25"
        style={{ background: `radial-gradient(circle, ${palette.accent} 0%, transparent 70%)` }}
      />
      <div
        className="pointer-events-none absolute left-2 @[96px]/cover:left-3 top-0 bottom-0 w-px"
        style={{ background: palette.stripe }}
      />

      {isCompactCover ? (
        <div className={`relative z-[1] flex h-full flex-col justify-between ${size === 'xs' ? 'p-0.5' : 'p-1.5 pl-2'}`}>
          {size !== 'xs' && (
            <div className="line-clamp-3 font-serif font-semibold leading-tight tracking-tight text-[9.5px]">
              {book.title}
            </div>
          )}
          {size === 'sm' && <div className="text-[8px] uppercase opacity-70">{book.format}</div>}
        </div>
      ) : (
        <div className="relative z-[1] flex h-full flex-col justify-between p-2.5 pl-3.5 @[96px]/cover:p-3.5 @[96px]/cover:pl-4.5">
          <div className="flex items-center justify-between">
            <span
              className="rounded px-1 py-0.5 text-[9px] @[96px]/cover:px-1.5 @[96px]/cover:text-[10px] font-medium uppercase tracking-wider"
              style={{
                background: palette.stripe,
                color: palette.text,
              }}
            >
              {book.format}
            </span>
            <span className="h-1 w-1 @[96px]/cover:h-1.5 @[96px]/cover:w-1.5 rounded-full opacity-60" style={{ background: palette.accent }} />
          </div>

          <div className="my-auto py-1 @[96px]/cover:py-2">
            <div
              className="mb-1.5 @[96px]/cover:mb-2.5 h-[1.5px] @[96px]/cover:h-[2px] w-4 @[96px]/cover:w-6 rounded-full opacity-70"
              style={{ background: palette.accent }}
            />
            <h3 className="plip-font-serif line-clamp-3 text-[11px] @[96px]/cover:text-[14px] @[120px]/cover:text-[15.5px] font-bold leading-snug tracking-wide">
              {book.title}
            </h3>
          </div>

          <div className="pt-1.5 @[96px]/cover:pt-2 border-t" style={{ borderColor: palette.stripe }}>
            <p
              className="truncate text-[10px] @[96px]/cover:text-[11px] font-medium"
              style={{ color: palette.subtext }}
            >
              {formatBookAuthor(book.author)}
            </p>
          </div>
        </div>
      )}
      {children}
    </div>
  );
}, areBookCoverPropsEqual);
