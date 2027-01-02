import { memo, useEffect, useRef } from 'react';
import { translate, type Locale } from '../../lib/i18n';
import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { triggerHaptic } from '../../lib/native/haptics';
import { formatCharCount, formatDuration, formatFileSize, formatRelativeTime } from '../../lib/utils';
import type { BookMeta } from '../../types/book';
import { BookCover } from '../common/BookCover';
import { Check, FileText, Headphones, Lock, MoreHorizontal, Pin } from '../icons/IconfontIcons';

import type { PendingBookImport } from '../../lib/media/shelfMediaSourceHost';

export type { PendingBookImport };

export const PendingShelfBook = memo(function PendingShelfBook({
  item, list, eager = true,
}: {
  item: PendingBookImport;
  list: boolean;
  eager?: boolean;
}) {
  const title = item.cover?.title ?? item.name;
  const progress = item.progress === null ? undefined : Math.min(100, Math.max(0, Math.round(item.progress)));
  const overlay = (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[3] bg-gradient-to-t from-black/75 to-transparent px-1.5 pb-1.5 pt-4">
      <div
        role="progressbar"
        aria-label={item.name}
        aria-valuenow={progress}
        aria-valuetext={progress === undefined ? item.status : undefined}
        className="h-1 overflow-hidden rounded-full bg-white/45"
      >
        <span
          className={progress === undefined
            ? 'block h-full w-1/3 rounded-full bg-white motion-safe:animate-[plip-cover-import-progress_1.2s_ease-in-out_infinite]'
            : 'block h-full rounded-full bg-white motion-safe:transition-[width]'}
          style={progress === undefined ? undefined : { width: `${progress}%` }}
        />
      </div>
    </div>
  );
  return (
    <div data-pending-book-import={item.id} className={list
      ? 'flex min-w-0 items-center gap-2.5 rounded-lg px-1 py-2.5 page-desktop:gap-3.5 page-desktop:px-4 page-desktop:py-3'
      : 'flex h-full min-w-0 flex-col'}
    >
      {item.cover ? (
        <BookCover book={item.cover} size={list ? 'sm' : 'md'} eager={eager} className="shrink-0">{overlay}</BookCover>
      ) : (
        <div className={`plip-book-cover grid shrink-0 place-items-center bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)] ${list ? 'h-[60px] w-11' : 'aspect-[3/4.15] w-full'}`}>
          <FileText aria-hidden="true" className={list ? 'size-4' : 'size-5'} />
          {overlay}
        </div>
      )}
      <div className={list ? 'min-w-0 flex-1' : 'mt-1.5 flex min-w-0 flex-1 flex-col'}>
        <p title={title} dir="auto" className={list
          ? 'truncate text-sm leading-tight font-semibold'
          : 'truncate text-left text-[11px] leading-[1.3] font-semibold @[480px]/shelf:text-[13px] @[480px]/shelf:leading-[1.35]'}
        >
          {title}
        </p>
        <div className={`${list ? 'mt-0.5' : 'mt-auto pt-1'} flex items-baseline gap-1 text-[11px] leading-tight text-[var(--plip-ink-muted)]`}>
          <span className="min-w-0 truncate" title={item.status}>{item.status}</span>
          {progress !== undefined && <span className="shrink-0 tabular-nums">{progress}%</span>}
        </div>
      </div>
    </div>
  );
});

function CoverDownloadBar({ percent }: { percent: number }) {
  const width = Math.min(100, Math.max(0, percent));
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[3] bg-gradient-to-t from-black/75 to-transparent px-1.5 pb-1.5 pt-4">
      <div
        role="progressbar"
        aria-label={translate('下载中…')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={width}
        className="h-1 overflow-hidden rounded-full bg-white/45"
      >
        <span
          className="block h-full rounded-full bg-white motion-safe:transition-[width]"
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}

interface ShelfBookProps {
  book: BookMeta;
  /** This book's file is downloading. The bar stays on the cover, not over the shelf. */
  downloading?: boolean;
  /** How much of the file has arrived, 0–100. Absent until the size is known. */
  downloadPercent?: number;
  // Locale changes invalidate the memoized labels even when the book is unchanged.
  locale: Locale;
  selected: boolean;
  manageMode: boolean;
  deferred: boolean;
  eager?: boolean;
  priority?: boolean;
  expandedMenuId?: string;
  onOpenBook: (book: BookMeta) => void;
  onPrefetchBook?: (book: BookMeta) => void;
  onToggleSelect: (id: string) => void;
  onBookMenu: (bookId: string, anchor: HTMLElement, toggle?: boolean) => void;
}

function useCardLongPress({
  disabled,
  ignoreSelector,
  bookId,
  onTrigger,
}: {
  disabled: boolean;
  ignoreSelector: string;
  bookId: string;
  onTrigger: (bookId: string, anchor: HTMLElement, toggle?: boolean) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const chargeTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const setChargingDom = (active: boolean) => {
    const el = containerRef.current;
    if (!el) return;
    if (active) {
      el.classList.add('plip-card-charging');
      el.dataset.charging = 'true';
    } else {
      el.classList.remove('plip-card-charging');
      delete el.dataset.charging;
    }
  };

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    if (chargeTimerRef.current !== null) {
      window.clearTimeout(chargeTimerRef.current);
      chargeTimerRef.current = null;
    }
    setChargingDom(false);
  };

  useEffect(() => {
    if (disabled) clearLongPress();
    return clearLongPress;
  }, [disabled]);

  const touchHandlers = {
    onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => {
      if (disabled || e.touches.length !== 1) return;
      const target = e.target;
      if (target instanceof Element && target.closest(ignoreSelector)) return;
      const touch = e.touches[0];
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
      longPressTriggeredRef.current = false;
      clearLongPress();
      chargeTimerRef.current = window.setTimeout(() => {
        chargeTimerRef.current = null;
        setChargingDom(true);
      }, 110);
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        setChargingDom(false);
        longPressTriggeredRef.current = true;
        triggerHaptic('medium');
        const el = containerRef.current;
        const anchor = el?.querySelector<HTMLElement>('[data-book-menu-trigger]') ?? el;
        if (anchor) onTrigger(bookId, anchor, false);
      }, 360);
    },
    onTouchMove: (e: React.TouchEvent<HTMLDivElement>) => {
      if (!touchStartRef.current || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (Math.hypot(touch.clientX - touchStartRef.current.x, touch.clientY - touchStartRef.current.y) > 8) {
        touchStartRef.current = null;
        clearLongPress();
      }
    },
    onTouchEnd: () => {
      touchStartRef.current = null;
      clearLongPress();
    },
    onTouchCancel: () => {
      touchStartRef.current = null;
      clearLongPress();
    },
  };

  const consumeLongPress = () => {
    if (!longPressTriggeredRef.current) return false;
    longPressTriggeredRef.current = false;
    return true;
  };

  return { containerRef, touchHandlers, consumeLongPress };
}

export const ShelfBookCard = memo(function ShelfBookCard({
  book, selected, manageMode, deferred, eager, priority, expandedMenuId, downloading, downloadPercent, onOpenBook, onPrefetchBook, onToggleSelect, onBookMenu,
}: ShelfBookProps) {
  const pct = Math.round(book.progress.percent);
  const isFinished = book.finished || pct >= 99;
  const author = formatBookAuthor(book.author);
  const { containerRef: cardRef, touchHandlers, consumeLongPress } = useCardLongPress({
    disabled: manageMode,
    ignoreSelector: '[data-book-menu-trigger]',
    bookId: book.id,
    onTrigger: onBookMenu,
  });

  const activateCard = (e: React.MouseEvent) => {
    if (consumeLongPress()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (manageMode) {
      triggerHaptic('selection');
      onToggleSelect(book.id);
    } else {
      onOpenBook(book);
    }
  };

  const prefetchCard = () => {
    if (manageMode || downloading || !onPrefetchBook) return;
    onPrefetchBook(book);
  };

  return (
    <div
      ref={cardRef}
      {...touchHandlers}
      onContextMenu={(e) => {
        if (manageMode) return;
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget.querySelector<HTMLButtonElement>('[data-book-menu-trigger]');
        if (anchor) onBookMenu(book.id, anchor, false);
      }}
      className={`group relative flex h-full flex-col ${deferred ? 'plip-deferred-card' : ''}`}
    >
      <button
        type="button"
        aria-label={translate("打开《{title}》", { title: book.title })}
        aria-pressed={manageMode ? selected : undefined}
        onPointerDown={prefetchCard}
        onClick={activateCard}
        className="plip-press-surface group/card relative flex flex-1 cursor-pointer flex-col text-left outline-none focus:outline-none focus-visible:outline-none"
      >
        <div className="relative w-full">
          <span className="plip-press-tint" aria-hidden="true" />
          <BookCover book={book} eager={eager} priority={priority}>{typeof downloadPercent === 'number' && <CoverDownloadBar percent={downloadPercent} />}</BookCover>

          {!manageMode && (book.isPrivate || book.pinned) && (
            <div className="pointer-events-none absolute top-1.5 left-1.5 @[480px]/shelf:top-2 @[480px]/shelf:left-2 z-[3] flex flex-col gap-1">
              {book.isPrivate && (
                <span role="img" aria-label={translate("私密")} className="grid size-4 @[480px]/shelf:size-5 place-items-center rounded-md bg-black/55 text-white">
                  <Lock className="size-2.5 @[480px]/shelf:size-3" aria-hidden="true" />
                </span>
              )}
              {book.pinned && (
                <span role="img" aria-label={translate("置顶")} className="grid size-4 @[480px]/shelf:size-5 place-items-center rounded-md bg-[var(--plip-accent)] text-[var(--plip-on-accent)]">
                  <Pin className="size-2.5 @[480px]/shelf:size-3" aria-hidden="true" />
                </span>
              )}
            </div>
          )}

          {manageMode && (
            <div
              className={`absolute top-1.5 right-1.5 @[480px]/shelf:top-2.5 @[480px]/shelf:right-2.5 z-[4] flex size-5 @[480px]/shelf:size-6 items-center justify-center rounded-full shadow-[var(--plip-elev-ctrl)] transition-colors ${
                selected
                  ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
                  : 'bg-[var(--plip-surface)] text-transparent'
              }`}
            >
              <Check className="h-3 w-3 @[480px]/shelf:h-3.5 @[480px]/shelf:w-3.5" />
            </div>
          )}
        </div>

        <h3
          title={book.title}
          className="mt-1.5 truncate w-full text-[11px] @[480px]/shelf:text-[13px] font-semibold leading-[1.3] @[480px]/shelf:leading-[1.35] text-[var(--plip-ink)] group-hover:text-[var(--plip-accent)] group-focus-visible/card:text-[var(--plip-accent)] transition-colors"
        >
          {book.title}
        </h3>
      </button>

      <div className="mt-auto flex min-w-0 items-center gap-0.5 pt-1">
        <p
          onPointerDown={prefetchCard}
          onClick={activateCard}
          className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-1 text-[11px] leading-tight text-[var(--plip-ink-muted)]"
        >
          {downloading ? (
            <span className="shrink-0">{translate("下载中…")}</span>
          ) : isFinished ? (
            <span className="shrink-0 font-medium text-[var(--plip-success-ink)]">{translate("已读完")}</span>
          ) : pct > 0 ? (
            <span className="shrink-0 font-medium tabular-nums text-[var(--plip-accent)]">{pct}%</span>
          ) : (
            <span className="shrink-0">{translate("未读")}</span>
          )}
          {typeof downloadPercent === 'number' && (
            <span className="shrink-0 tabular-nums">{downloadPercent}%</span>
          )}
          <span className="min-w-0 truncate">{`· ${author}`}</span>
        </p>
        {!manageMode && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              triggerHaptic('selection');
              onBookMenu(book.id, e.currentTarget);
            }}
            aria-label={translate("《{title}》更多操作", { title: book.title })}
            aria-expanded={Boolean(expandedMenuId)}
            aria-controls={expandedMenuId}
            data-book-menu-trigger
            title={translate("更多操作")}
            className="plip-nav-hit group/book-menu relative -mr-1 inline-grid size-5 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] aria-expanded:bg-[var(--plip-surface-hover)] aria-expanded:text-[var(--plip-ink)] pointer-fine:absolute pointer-fine:top-1 pointer-fine:right-1 pointer-fine:z-[4] pointer-fine:mr-0 pointer-fine:size-7 pointer-fine:text-[var(--plip-popover-text)] pointer-fine:opacity-0 pointer-fine:hover:bg-transparent pointer-fine:hover:text-[var(--plip-popover-text)] pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:aria-expanded:bg-transparent pointer-fine:aria-expanded:text-[var(--plip-popover-text)] pointer-fine:aria-expanded:opacity-100"
          >
            <span className="grid size-5 place-items-center rounded-full pointer-fine:bg-[var(--plip-popover-bg)] pointer-fine:text-[var(--plip-popover-text)] pointer-fine:transition-[background-color,transform] pointer-fine:group-hover/book-menu:scale-105" aria-hidden="true">
              <MoreHorizontal className="size-3.5 pointer-fine:size-3" />
            </span>
          </button>
        )}
      </div>
    </div>
  );
});

export const ShelfBookRow = memo(function ShelfBookRow({
  book, selected, manageMode, deferred, eager, priority, expandedMenuId, downloading, downloadPercent, onOpenBook, onPrefetchBook, onToggleSelect, onBookMenu,
  onListenBook,
}: ShelfBookProps & {
  // Match the existing relative time labels when a later render crosses a minute.
  currentMinute: number;
  onListenBook: (book: BookMeta) => void;
}) {
  const pct = Math.round(book.progress.percent);
  const finished = book.finished || pct >= 99;
  const author = formatBookAuthor(book.author);
  const { containerRef: rowRef, touchHandlers, consumeLongPress } = useCardLongPress({
    disabled: manageMode,
    ignoreSelector: '[data-row-action]',
    bookId: book.id,
    onTrigger: onBookMenu,
  });

  return (
    <div
      ref={rowRef}
      {...touchHandlers}
      onContextMenu={(e) => {
        if (manageMode) return;
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget.querySelector<HTMLElement>('[data-book-menu-trigger]') ?? e.currentTarget;
        onBookMenu(book.id, anchor, false);
      }}
      className={`group relative flex min-w-0 items-center gap-1 rounded-xl px-1 transition hover:bg-[var(--plip-surface-muted)] active:bg-[var(--plip-surface-hover)] page-desktop:gap-3.5 page-desktop:px-4 ${deferred ? 'plip-deferred-row' : ''}`}
    >
      <button
        type="button"
        aria-label={translate("打开《{title}》", { title: book.title })}
        aria-pressed={manageMode ? selected : undefined}
        onPointerDown={() => {
          if (!manageMode && !downloading) onPrefetchBook?.(book);
        }}
        onClick={(e) => {
          if (consumeLongPress()) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          if (manageMode) {
            triggerHaptic('selection');
            onToggleSelect(book.id);
          } else {
            onOpenBook(book);
          }
        }}
        className="group/row flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2.5 text-left outline-none focus:outline-none focus-visible:outline-none active:[scale:none] page-desktop:gap-3.5 page-desktop:py-3"
      >
        {manageMode && (
          <span
            aria-hidden="true"
            className={`grid size-5 shrink-0 place-items-center rounded-full transition-colors ${
              selected
                ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
                : 'bg-[var(--plip-ctrl-well)]'
            }`}
          >
            {selected && <Check className="size-3" />}
          </span>
        )}
        <BookCover book={book} size="sm" eager={eager} priority={priority} className="shrink-0">{typeof downloadPercent === 'number' && <CoverDownloadBar percent={downloadPercent} />}</BookCover>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {book.pinned && <Pin className="size-3 shrink-0 text-[var(--plip-accent)]" />}
            {book.isPrivate && <Lock className="size-3 shrink-0 text-[var(--plip-accent)]" />}
            <span title={book.title} className="truncate min-w-0 text-sm leading-tight font-semibold group-hover:text-[var(--plip-accent)] group-focus-visible/row:text-[var(--plip-accent)]">
              {book.title}
            </span>
          </span>
          <span className="mt-1 block break-words text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
            {author}
          </span>
          <span className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
            <span className={
              finished && !downloading
                ? 'shrink-0 font-medium text-[var(--plip-success-ink)]'
                : pct > 0 || downloading
                  ? 'shrink-0 font-medium text-[var(--plip-accent)] tabular-nums'
                  : 'shrink-0'
            }>
              {downloading
                ? (typeof downloadPercent === 'number' ? `${downloadPercent}%` : translate("下载中…"))
                : finished ? translate("已读完") : pct > 0 ? `${pct}%` : translate("未读")}
            </span>
            {book.readingSeconds > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>{translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}</span>
              </>
            )}
          </span>
          <span className="mt-0.5 hidden flex-wrap items-center gap-x-2.5 text-[11px] text-[var(--plip-ink-muted)] page-desktop:flex">
            <span>{author}</span>
            <span>{translate("{count} 章", { count: book.totalChapters })}</span>
            <span>{formatCharCount(book.totalChars)}</span>
            <span>{formatFileSize(book.fileSize)}</span>
            {book.readingSeconds > 0 && (
              <span>{translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}</span>
            )}
          </span>
        </span>
        <span className="hidden shrink-0 flex-col items-end text-right page-desktop:flex">
          <span className={`text-xs font-semibold tabular-nums ${
            finished && !downloading
              ? 'text-[var(--plip-success-ink)]'
              : downloading || pct > 0
                ? 'text-[var(--plip-accent)]'
                : 'text-[var(--plip-ink-muted)]'
          }`}>
            {downloading
              ? (typeof downloadPercent === 'number' ? `${downloadPercent}%` : translate("下载中…"))
              : finished ? translate("已读完") : pct > 0 ? `${pct}%` : translate("未读")}
          </span>
          <span className="text-[11px] text-[var(--plip-ink-muted)]">
            {formatRelativeTime(book.lastReadAt)}
          </span>
        </span>
      </button>
      {!manageMode && (
        <div data-row-action="" className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => onListenBook(book)}
            aria-label={translate("AI 听书：{title}", { title: book.title })}
            title={translate("听书")}
            className="plip-nav-hit relative group/listen grid size-7 cursor-pointer place-items-center rounded-full bg-[var(--plip-accent-soft-solid)] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] active:bg-[var(--plip-accent-soft-solid-hover)] page-desktop:flex page-desktop:h-7 page-desktop:w-auto page-desktop:gap-1 page-desktop:px-2.5 page-desktop:text-xs"
          >
            <Headphones className="size-3.5" />
            <span className="hidden page-desktop:inline">{translate("听书")}</span>
          </button>
          <button
            type="button"
            data-book-menu-trigger=""
            onClick={(e) => {
              e.stopPropagation();
              triggerHaptic('selection');
              onBookMenu(book.id, e.currentTarget);
            }}
            aria-label={translate("《{title}》更多操作", { title: book.title })}
            aria-expanded={Boolean(expandedMenuId)}
            aria-controls={expandedMenuId}
            title={translate("更多操作")}
            className="plip-nav-hit relative grid size-7 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] aria-expanded:bg-[var(--plip-surface-hover)] page-desktop:hidden"
          >
            <MoreHorizontal className="size-4" />
          </button>
        </div>
      )}
    </div>
  );
});
