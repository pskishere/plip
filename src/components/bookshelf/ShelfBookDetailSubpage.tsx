import type { RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { formatCharCount, formatFileSize } from '../../lib/utils';
import type { BookMeta, ReaderDestination } from '../../types/book';
import { BookCover } from '../common/BookCover';
import { NavBackButton } from '../common/NavBackButton';
import { BookOpen, Headphones, Pencil } from '../icons/IconfontIcons';
import { syncScrolledPair } from './bookshelfHelpers';

export function ShelfBookDetailSubpage({
  book,
  locale,
  detailHeaderRef,
  detailViewportRef,
  onClose,
  onEdit,
  onPrefetchBook,
  onOpenBook,
  onListenBook,
}: {
  book: BookMeta;
  locale: string;
  detailHeaderRef: RefObject<HTMLElement | null>;
  detailViewportRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onEdit: (book: BookMeta) => void;
  onPrefetchBook?: (book: BookMeta, destination?: ReaderDestination) => void;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onListenBook: (book: BookMeta) => void;
}) {
  return (
    <>
      <header
        ref={detailHeaderRef}
        data-tauri-drag-region="deep"
        className="plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
          <div className="flex shrink-0 items-center gap-2">
            <NavBackButton
              onClick={onClose}
              label={translate('返回书架')}
              desktopLabel={translate('书架')}
            />
            <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
          </div>
          <h1 className="min-w-0 flex-1 truncate text-[15px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
            {translate('书籍详情')}
          </h1>
          <button
            type="button"
            onClick={() => onEdit(book)}
            data-variant="secondary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            <span>{translate('编辑书籍信息')}</span>
          </button>
        </div>
      </header>

      <div ref={detailViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
        <div
          onScroll={(event) => {
            syncScrolledPair(detailHeaderRef.current, detailViewportRef.current, event.currentTarget.scrollTop > 4);
          }}
          className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 pb-10"
        >
          <div className="w-full space-y-5 text-xs">
            <div className="flex items-start gap-4 rounded-2xl bg-[var(--plip-surface-muted)] p-4 sm:p-5">
              <BookCover book={book} size="md" eager className="!w-22 sm:!w-28 shrink-0" />
              <div className="min-w-0 flex-1">
                <h2 title={book.title} className="line-clamp-2 text-base sm:text-lg font-semibold leading-snug text-[var(--plip-ink)]">
                  {book.title}
                </h2>
                <p className="mt-1 truncate text-xs text-[var(--plip-ink-soft)]">
                  {formatBookAuthor(book.author)}
                </p>
                <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px] text-[var(--plip-ink-muted)]">
                  <span className="rounded-md bg-[var(--plip-surface)] px-2 py-0.5 uppercase">
                    {book.format}
                  </span>
                  <span className="rounded-md bg-[var(--plip-surface)] px-2 py-0.5">
                    {formatCharCount(book.totalChars)}
                  </span>
                  {book.fileSize > 0 && (
                    <span className="rounded-md bg-[var(--plip-surface)] px-2 py-0.5">
                      {formatFileSize(book.fileSize)}
                    </span>
                  )}
                  <span className="rounded-md bg-[var(--plip-surface)] px-2 py-0.5">
                    {translate('约 {minutes} 分钟', { minutes: Math.max(1, Math.round(book.totalChars / 320)) })}
                  </span>
                  <span className="rounded-md bg-[var(--plip-surface)] px-2 py-0.5 tabular-nums">
                    {Math.round(book.progress.percent)}%
                  </span>
                </div>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onPointerDown={() => onPrefetchBook?.(book)}
                    onClick={() => {
                      onClose();
                      onOpenBook(book);
                    }}
                    data-variant="primary"
                    data-size="md"
                    className="plip-btn plip-press-control plip-nav-hit relative px-4"
                  >
                    <BookOpen className="size-3.5" />
                    <span>{book.progress.percent > 0 ? translate('继续阅读') : translate('开始阅读')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onListenBook(book);
                    }}
                    data-variant="secondary"
                    data-size="md"
                    className="plip-btn plip-press-control plip-nav-hit relative px-3.5"
                  >
                    <Headphones className="size-3.5 text-[var(--plip-accent)]" />
                    <span>{translate('AI 听书')}</span>
                  </button>
                </div>
              </div>
            </div>

            {book.description && (
              <section className="rounded-2xl bg-[var(--plip-surface-muted)] p-4">
                <h3 className="mb-1.5 text-xs font-semibold text-[var(--plip-ink-muted)]">{translate('简介')}</h3>
                <p className="leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap">
                  {book.description}
                </p>
              </section>
            )}

            <section className="space-y-2">
              <h3 className="font-semibold text-[var(--plip-ink-muted)]">
                {translate('目录（共 {count} 章）', { count: book.totalChapters })}
              </h3>
              <div className="space-y-0.5 rounded-2xl bg-[var(--plip-card-bg)] p-1.5 shadow-[var(--plip-settings-card-shadow)]">
                {book.toc.slice(0, 80).map((item) => (
                  <button
                    key={item.index}
                    type="button"
                    onPointerDown={() => onPrefetchBook?.(book, { chapterIndex: item.index })}
                    onClick={() => {
                      onClose();
                      onOpenBook(book, { chapterIndex: item.index });
                    }}
                    className="flex min-h-9 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <span title={item.title} className="min-w-0 truncate leading-snug">{item.title}</span>
                    <span className="shrink-0 text-[11px] text-[var(--plip-ink-muted)] tabular-nums">
                      {formatCharCount(item.charCount)}
                    </span>
                  </button>
                ))}
                {book.toc.length > 80 && (
                  <p className="px-4 py-2.5 text-center text-[11px] text-[var(--plip-ink-muted)] tabular-nums">
                    {locale === 'zh-CN'
                      ? `还有 ${book.toc.length - 80} 章…`
                      : `+${translate('{count} 章', { count: book.toc.length - 80 })}…`}
                  </p>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>
    </>
  );
}
