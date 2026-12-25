import { memo, useEffect, useRef, useState } from 'react';
import { translate, type Locale } from '../../lib/i18n';
import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { triggerHaptic } from '../../lib/native/haptics';
import { formatCharCount, formatDuration, formatFileSize, formatRelativeTime } from '../../lib/utils';
import type { BookMeta } from '../../types/book';
import { BookCover } from '../common/BookCover';
import { Check, FileText, Headphones, Lock, MoreHorizontal, Pin } from '../icons/IconfontIcons';

export interface PendingBookImport {
  id: string;
  name: string;
  bookId?: string;
  saved?: boolean;
  cover?: Pick<BookMeta, 'title' | 'author' | 'format' | 'coverDataUrl' | 'coverTheme'>;
  progress: number | null;
  status: string;
  /**
   * The book is on the shelf, but its transcript is still being made. The
   * card keeps showing the progress instead of the finished book.
   */
  working?: boolean;
}

export const PendingShelfBook = memo(function PendingShelfBook({
  item, list,
}: {
  item: PendingBookImport;
  list: boolean;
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
      : 'flex min-w-0 flex-col'}
    >
      {item.cover ? (
        <BookCover book={item.cover} size={list ? 'sm' : 'md'} className="shrink-0">{overlay}</BookCover>
      ) : (
        <div className={`plip-book-cover grid shrink-0 place-items-center bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)] ${list ? 'h-[60px] w-11' : 'aspect-[3/4.15] w-full'}`}>
          <FileText aria-hidden="true" className={list ? 'size-4' : 'size-5'} />
          {overlay}
        </div>
      )}
      <div className={list ? 'min-w-0 flex-1' : 'mt-1.5 min-w-0'}>
        <p title={title} dir="auto" className={list
          ? 'line-clamp-2 text-sm leading-tight font-semibold [overflow-wrap:anywhere] page-desktop:line-clamp-1'
          : 'line-clamp-2 text-left text-[11px] leading-[1.3] font-semibold [overflow-wrap:anywhere] @[480px]/shelf:text-[13px] @[480px]/shelf:leading-[1.35]'}
        >
          {title}
        </p>
        <div className="mt-0.5 flex items-baseline gap-1 text-[9.5px] text-[var(--plip-ink-muted)] @[480px]/shelf:text-[10.5px]">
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
  expandedMenuId?: string;
  onOpenBook: (book: BookMeta) => void;
  onToggleSelect: (id: string) => void;
  onBookMenu: (bookId: string, anchor: HTMLElement, toggle?: boolean) => void;
}

export const ShelfBookCard = memo(function ShelfBookCard({
  book, selected, manageMode, deferred, expandedMenuId, downloading, downloadPercent, onOpenBook, onToggleSelect, onBookMenu,
}: ShelfBookProps) {
  const pct = Math.round(book.progress.percent);
  const isFinished = book.finished || pct >= 99;
  const author = formatBookAuthor(book.author);
  const cardRef = useRef<HTMLDivElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const chargeTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [charging, setCharging] = useState(false);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    if (chargeTimerRef.current !== null) {
      window.clearTimeout(chargeTimerRef.current);
      chargeTimerRef.current = null;
    }
    setCharging(false);
  };

  useEffect(() => clearLongPress, []);

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      aria-label={translate("打开《{title}》", { title: book.title })}
      onTouchStart={(e) => {
        if (manageMode || e.touches.length !== 1) return;
        const target = e.target;
        if (target instanceof Element && target.closest('[data-book-menu-trigger]')) return;
        const touch = e.touches[0];
        touchStartRef.current = { x: touch.clientX, y: touch.clientY };
        longPressTriggeredRef.current = false;
        clearLongPress();
        chargeTimerRef.current = window.setTimeout(() => setCharging(true), 110);
        longPressTimerRef.current = window.setTimeout(() => {
          longPressTimerRef.current = null;
          setCharging(false);
          longPressTriggeredRef.current = true;
          triggerHaptic('medium');
          const card = cardRef.current;
          const anchor = card?.querySelector<HTMLElement>('[data-book-menu-trigger]') ?? card;
          if (anchor) onBookMenu(book.id, anchor, false);
        }, 360);
      }}
      onTouchMove={(e) => {
        if (!touchStartRef.current || e.touches.length !== 1) return;
        const touch = e.touches[0];
        if (Math.hypot(touch.clientX - touchStartRef.current.x, touch.clientY - touchStartRef.current.y) > 8) {
          touchStartRef.current = null;
          clearLongPress();
        }
      }}
      onTouchEnd={() => {
        touchStartRef.current = null;
        clearLongPress();
      }}
      onTouchCancel={() => {
        touchStartRef.current = null;
        clearLongPress();
      }}
      onContextMenu={(e) => {
        if (manageMode) return;
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget.querySelector<HTMLButtonElement>('[data-book-menu-trigger]');
        if (anchor) onBookMenu(book.id, anchor, false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          if (manageMode) onToggleSelect(book.id);
          else onOpenBook(book);
        }
      }}
      className={`plip-press-surface group relative flex flex-col ${deferred ? 'plip-deferred-card' : ''} ${charging ? 'plip-card-charging' : ''}`}
      onClick={() => {
        if (longPressTriggeredRef.current) {
          longPressTriggeredRef.current = false;
          return;
        }
        if (manageMode) {
          triggerHaptic('selection');
          onToggleSelect(book.id);
        } else {
          onOpenBook(book);
        }
      }}
    >
      <div className="relative cursor-pointer">
        <span className="plip-press-tint" aria-hidden="true" />
        <BookCover book={book}>{typeof downloadPercent === 'number' && <CoverDownloadBar percent={downloadPercent} />}</BookCover>

        {!manageMode && (book.isPrivate || book.pinned) && (
          <div className="pointer-events-none absolute top-1.5 left-1.5 @[480px]/shelf:top-2 @[480px]/shelf:left-2 z-[3] flex flex-col gap-1">
            {book.isPrivate && (
              <span role="img" aria-label={translate("私密")} className="grid size-4 @[480px]/shelf:size-5 place-items-center rounded-md bg-black/55 text-white">
                <Lock className="size-2.5 @[480px]/shelf:size-3" aria-hidden="true" />
              </span>
            )}
            {book.pinned && (
              <span role="img" aria-label={translate("置顶")} className="grid size-4 @[480px]/shelf:size-5 place-items-center rounded-md bg-[var(--plip-accent)] text-white">
                <Pin className="size-2.5 @[480px]/shelf:size-3" aria-hidden="true" />
              </span>
            )}
          </div>
        )}

        {!manageMode && isFinished && (
          <div className="absolute bottom-1.5 left-1.5 @[480px]/shelf:bottom-2 @[480px]/shelf:left-2 z-[3] inline-flex items-center gap-0.5 rounded-md bg-emerald-600/92 px-1 py-0.5 text-[8.5px] @[480px]/shelf:px-1.5 @[480px]/shelf:text-[9.5px] font-semibold text-white">
            <Check className="h-2.5 w-2.5" />
            <span>{translate("已读完")}</span>
          </div>
        )}

        {manageMode && (
          <div
            className={`absolute top-1.5 right-1.5 @[480px]/shelf:top-2.5 @[480px]/shelf:right-2.5 z-[4] flex size-5 @[480px]/shelf:size-6 items-center justify-center rounded-full border-2 ${
              selected
                ? 'border-[var(--plip-accent)] bg-[var(--plip-accent)] text-white'
                : 'border-white/90 bg-black/35 text-transparent'
            }`}
          >
            <Check className="h-3 w-3 @[480px]/shelf:h-3.5 @[480px]/shelf:w-3.5" />
          </div>
        )}

        {!manageMode && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onBookMenu(book.id, e.currentTarget);
            }}
            aria-label={translate("《{title}》更多操作", { title: book.title })}
            aria-expanded={Boolean(expandedMenuId)}
            aria-controls={expandedMenuId}
            data-book-menu-trigger
            title={translate("更多操作")}
            className="group/book-menu absolute top-1 right-1 z-[4] grid size-7 cursor-pointer place-items-center rounded-full text-white opacity-90 transition sm:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:-top-1 pointer-coarse:-right-1 pointer-coarse:size-11"
          >
            <span className="grid size-4.5 @[480px]/shelf:size-5 place-items-center rounded-full bg-black/52 transition-colors group-hover/book-menu:bg-black/72" aria-hidden="true">
              <MoreHorizontal className="size-2.5 @[480px]/shelf:size-3" />
            </span>
          </button>
        )}
      </div>

      <div className="mt-1.5 cursor-pointer text-left">
        <h3 className="line-clamp-2 text-[11px] @[480px]/shelf:text-[13px] font-semibold leading-[1.3] @[480px]/shelf:leading-[1.35] text-[var(--plip-ink)] group-hover:text-[var(--plip-accent)] transition-colors">
          {book.title}
        </h3>
        <p className="mt-0.5 flex min-w-0 items-baseline gap-1 text-[9.5px] text-[var(--plip-ink-muted)] @[480px]/shelf:text-[10.5px]">
          {downloading ? (
            <span className="shrink-0">{translate("下载中…")}</span>
          ) : isFinished ? (
            <span className="shrink-0">{translate("已读完")}</span>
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
      </div>
    </div>
  );
});

export const ShelfBookRow = memo(function ShelfBookRow({
  book, selected, manageMode, deferred, expandedMenuId, downloading, downloadPercent, onOpenBook, onToggleSelect, onBookMenu,
  onOpenMindMap, onShowDetails, onListenBook,
}: ShelfBookProps & {
  // Match the existing relative time labels when a later render crosses a minute.
  currentMinute: number;
  onOpenMindMap: (book: BookMeta) => void;
  onShowDetails: (book: BookMeta) => void;
  onListenBook: (book: BookMeta) => void;
}) {
  const pct = Math.round(book.progress.percent);
  const finished = book.finished || pct >= 99;
  const author = formatBookAuthor(book.author);
  const rowRef = useRef<HTMLDivElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const chargeTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [charging, setCharging] = useState(false);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    if (chargeTimerRef.current !== null) {
      window.clearTimeout(chargeTimerRef.current);
      chargeTimerRef.current = null;
    }
    setCharging(false);
  };

  useEffect(() => clearLongPress, []);

  return (
    <div
      ref={rowRef}
      onTouchStart={(e) => {
        if (manageMode || e.touches.length !== 1) return;
        const target = e.target;
        if (target instanceof Element && target.closest('[data-row-action]')) return;
        const touch = e.touches[0];
        touchStartRef.current = { x: touch.clientX, y: touch.clientY };
        longPressTriggeredRef.current = false;
        clearLongPress();
        chargeTimerRef.current = window.setTimeout(() => setCharging(true), 110);
        longPressTimerRef.current = window.setTimeout(() => {
          longPressTimerRef.current = null;
          setCharging(false);
          longPressTriggeredRef.current = true;
          triggerHaptic('medium');
          const row = rowRef.current;
          const anchor = row?.querySelector<HTMLElement>('[data-book-menu-trigger]') ?? row;
          if (anchor) onBookMenu(book.id, anchor, false);
        }, 360);
      }}
      onTouchMove={(e) => {
        if (!touchStartRef.current || e.touches.length !== 1) return;
        const touch = e.touches[0];
        if (Math.hypot(touch.clientX - touchStartRef.current.x, touch.clientY - touchStartRef.current.y) > 8) {
          touchStartRef.current = null;
          clearLongPress();
        }
      }}
      onTouchEnd={() => {
        touchStartRef.current = null;
        clearLongPress();
      }}
      onTouchCancel={() => {
        touchStartRef.current = null;
        clearLongPress();
      }}
      onContextMenu={(e) => {
        if (manageMode) return;
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget.querySelector<HTMLElement>('[data-book-menu-trigger]') ?? e.currentTarget;
        onBookMenu(book.id, anchor, false);
      }}
      className={`plip-press-surface group relative flex items-center gap-1 rounded-lg px-1 transition hover:bg-[var(--plip-surface-hover)]/60 page-desktop:gap-3.5 page-desktop:px-4 ${deferred ? '[content-visibility:auto] [contain-intrinsic-block-size:auto_84px]' : ''} ${charging ? 'plip-card-charging' : ''}`}
    >
      <button
        type="button"
        aria-label={translate("打开《{title}》", { title: book.title })}
        aria-pressed={manageMode ? selected : undefined}
        onClick={() => {
          if (longPressTriggeredRef.current) {
            longPressTriggeredRef.current = false;
            return;
          }
          if (manageMode) {
            triggerHaptic('selection');
            onToggleSelect(book.id);
          } else {
            onOpenBook(book);
          }
        }}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2.5 text-left page-desktop:gap-3.5 page-desktop:py-3"
      >
        {manageMode && (
          <span
            aria-hidden="true"
            className={`grid size-5 shrink-0 place-items-center rounded-full border-2 ${
              selected
                ? 'border-[var(--plip-accent)] bg-[var(--plip-accent)] text-white'
                : 'border-[var(--plip-border-strong)]'
            }`}
          >
            {selected && <Check className="size-3" />}
          </span>
        )}
        <BookCover book={book} size="sm" className="shrink-0">{typeof downloadPercent === 'number' && <CoverDownloadBar percent={downloadPercent} />}</BookCover>
        <span className="min-w-0 flex-1">
          <span className="flex items-start gap-1.5">
            {book.pinned && <Pin className="mt-0.5 size-3 text-[var(--plip-accent)]" />}
            {book.isPrivate && <Lock className="mt-0.5 size-3 text-violet-500" />}
            <span className="line-clamp-2 min-w-0 text-sm leading-tight font-semibold [overflow-wrap:anywhere] group-hover:text-[var(--plip-accent)] page-desktop:line-clamp-1">
              {book.title}
            </span>
          </span>
          <span className="mt-1 block truncate text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
            {author}
          </span>
          <span className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
            <span className={pct > 0 || finished || downloading ? 'shrink-0 font-medium text-[var(--plip-accent)] tabular-nums' : 'shrink-0'}>
              {downloading
                ? (typeof downloadPercent === 'number' ? `${downloadPercent}%` : translate("下载中…"))
                : finished ? translate("已读完") : pct > 0 ? `${pct}%` : translate("未读")}
            </span>
            {book.readingSeconds > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}</span>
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
          <span className="text-xs font-semibold tabular-nums text-[var(--plip-accent)]">
            {pct > 0 ? `${pct}%` : translate("未开始")}
          </span>
          <span className="text-[10px] text-[var(--plip-ink-muted)]">
            {formatRelativeTime(book.lastReadAt)}
          </span>
        </span>
      </button>
      {!manageMode && (
        <div data-row-action="" className="flex shrink-0 items-center page-desktop:gap-1.5">
          <button
            type="button"
            onClick={() => onOpenMindMap(book)}
            className="hidden rounded-lg px-2.5 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] cursor-pointer page-desktop:block"
          >
            {translate("导图")}
          </button>
          <button
            type="button"
            onClick={() => onShowDetails(book)}
            className="hidden rounded-lg px-2.5 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer page-desktop:block"
          >
            {translate("详情")}
          </button>
          <button
            type="button"
            onClick={() => onListenBook(book)}
            aria-label={translate("AI 听书：{title}", { title: book.title })}
            title={translate("听书")}
            className="group/listen grid size-11 cursor-pointer place-items-center rounded-xl text-[var(--plip-accent)] transition page-desktop:flex page-desktop:h-auto page-desktop:w-auto page-desktop:gap-1 page-desktop:bg-[var(--plip-accent-soft)] page-desktop:px-3 page-desktop:py-1.5 page-desktop:text-xs page-desktop:font-medium page-desktop:hover:bg-[var(--plip-accent)] page-desktop:hover:text-white"
          >
            <span className="grid size-8 place-items-center rounded-xl bg-[var(--plip-accent-soft)] group-active/listen:bg-[var(--plip-accent)] group-active/listen:text-white page-desktop:contents">
              <Headphones className="size-[18px] page-desktop:size-3.5" />
            </span>
            <span className="hidden page-desktop:inline">{translate("听书")}</span>
          </button>
          <button
            type="button"
            data-book-menu-trigger=""
            onClick={(e) => onBookMenu(book.id, e.currentTarget)}
            aria-label={translate("《{title}》更多操作", { title: book.title })}
            aria-expanded={Boolean(expandedMenuId)}
            aria-controls={expandedMenuId}
            title={translate("更多操作")}
            className="grid size-11 cursor-pointer place-items-center rounded-xl text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] aria-expanded:bg-[var(--plip-surface-hover)] page-desktop:hidden"
          >
            <MoreHorizontal className="size-[18px]" />
          </button>
        </div>
      )}
    </div>
  );
});
