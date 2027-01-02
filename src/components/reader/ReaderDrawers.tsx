import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { formatDate, formatNumber, localizeLabel, translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { useLiveProgress } from '../../lib/reader/liveProgress';
import { BookCover } from '../common/BookCover';
import { DrawerCloseButton } from '../common/Drawer';
import { ModalDialog, ModalHeader } from '../common/ModalDialog';
import { Switch } from '../common/Switch';
import { ReaderSlideDrawer, readerDrawerHeaderPadding } from './ReaderSlideDrawer';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark as BookmarkIcon,
  BookOpen,
  Check,
  ChevronDown,
  FileText,
  Keyboard,
  Languages,
  List,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Sun,
  Trash2,
  Type,
  X,
  type IconComponent,
} from '../icons/IconfontIcons';
import type {
  AiSettings,
  BookMeta,
  Bookmark,
  ChapterData,
  FontFamily,
  PageFlipStyle,
  PageWidth,
  ReaderSettings,
  ReadingMode,
  ZhConvertMode,
} from '../../types/book';
import type { TranslationEngine, TranslationLanguage } from '../../lib/ai/bookTranslation';
import { useTocTranslation } from './hooks/useTocTranslation';
import { sanitizeTocDisplayTitle } from '../../lib/utils/chapterTitles';
import {
  resolveDefaultReaderSettings,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
} from '../../types/book';
import { isHandheldDevice } from '../../lib/mobilePerf';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { useReaderThemes } from '../../core/plugins/hostSlots';
import { DarkPaperColorPicker, PaperBackgroundPicker, PaperColorPicker } from './PaperColorPicker';
import { ReaderControlDrawer, READER_CONTROL_BODY, READER_CONTROL_SECTION, READER_CONTROL_TITLE } from './ReaderControlDrawer';
import { searchBookText, type BookSearchHit } from '../../lib/text/librarySearch';
import { formatCharCount } from '../../lib/utils';

/* ==================== 1. TOC & Bookmarks Drawer ==================== */
export type TocTab = 'toc' | 'bookmarks';

interface TocDrawerProps {
  book: BookMeta;
  currentChapterIndex: number;
  bookmarks: Bookmark[];
  tab: TocTab;
  translationLanguage?: TranslationLanguage;
  translationEngine?: TranslationEngine;
  aiSettings?: AiSettings;
  onOpenTranslationSettings?: () => void;
  onTabChange: (tab: TocTab) => void;
  onClose: () => void;
  onSelectChapter: (index: number) => void;
  onJumpBookmark: (bm: Bookmark) => void;
  onDeleteBookmark: (id: string) => void;
}

const TOC_VIRTUAL_THRESHOLD = 120;
const TOC_ROW_HEIGHT = 44;
const TOC_BILINGUAL_ROW_HEIGHT = 56;
const TOC_OVERSCAN = 12;

function setViewportScrolled(el: HTMLElement | null, scrolled: boolean) {
  if (!el) return;
  if (scrolled) {
    if (el.dataset.scrolled !== 'true') el.dataset.scrolled = 'true';
  } else if (el.dataset.scrolled !== undefined) {
    delete el.dataset.scrolled;
  }
}

const TocReadingProgress = memo(function TocReadingProgress({ bookId }: { bookId: string }) {
  const { percent, finished } = useLiveProgress(bookId);
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <div className="mt-2.5 flex items-center gap-2">
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]">
        <div
          className="h-full w-full origin-left rounded-full bg-[var(--plip-accent)] transition-transform duration-200"
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>
      <span className="shrink-0 text-[11px] font-medium leading-none tabular-nums text-[var(--plip-ink-muted)]">
        {finished ? translate('已读完') : `${clamped.toFixed(1)}%`}
      </span>
    </div>
  );
});

function renderHighlightedTitle(title: string, query: string) {
  if (!query) return title;
  const idx = title.toLowerCase().indexOf(query);
  if (idx < 0) return title;
  return (
    <>
      {title.slice(0, idx)}
      <mark className="rounded-xs bg-[var(--plip-accent)]/18 px-0.5 font-semibold text-current">
        {title.slice(idx, idx + query.length)}
      </mark>
      {title.slice(idx + query.length)}
    </>
  );
}

export function TocDrawer({
  book,
  currentChapterIndex,
  bookmarks,
  tab,
  translationLanguage,
  translationEngine,
  aiSettings,
  onOpenTranslationSettings,
  onTabChange,
  onClose,
  onSelectChapter,
  onJumpBookmark,
  onDeleteBookmark,
}: TocDrawerProps) {
  const [filter, setFilter] = useState('');
  const tocListRef = useRef<HTMLDivElement>(null);
  const tocViewportRef = useRef<HTMLDivElement>(null);
  const bookmarksViewportRef = useRef<HTMLDivElement>(null);
  const tocScrollRafRef = useRef(0);
  const activeChapterRef = useRef<HTMLButtonElement>(null);
  const [tocStartRow, setTocStartRow] = useState(0);
  const [tocViewportHeight, setTocViewportHeight] = useState(640);
  const tocTranslation = useTocTranslation({
    book,
    targetLanguage: translationLanguage ?? 'zh-CN',
    engine: translationEngine ?? 'llm',
    aiSettings,
  });
  const canTranslateToc = Boolean(translationLanguage && book.toc.length > 0);
  const tocRowHeight =
    tocTranslation.showTranslated && tocTranslation.hasAnyTranslated
      ? TOC_BILINGUAL_ROW_HEIGHT
      : TOC_ROW_HEIGHT;
  const displayBookTitle =
    tocTranslation.showTranslated
    && tocTranslation.translatedBookTitle
    && tocTranslation.translatedBookTitle !== book.title
      ? tocTranslation.translatedBookTitle
      : book.title;
  const tabs = [
    { id: 'toc', label: translate("目录 ({count})", { count: book.toc.length }), icon: List },
    { id: 'bookmarks', label: translate("书签 ({count})", { count: bookmarks.length }), icon: BookmarkIcon },
  ] as const;

  function jumpToChapter(index: number) {
    triggerHaptic('selection');
    onSelectChapter(index);
    onClose();
  }

  const normalizedQuery = filter.trim().toLowerCase();
  const hasFilter = normalizedQuery.length > 0;

  const filteredToc = useMemo(() => {
    if (!normalizedQuery) return book.toc;
    return book.toc.filter((item) => {
      const displayTitle = sanitizeTocDisplayTitle(item.title, item.index);
      if (displayTitle.toLowerCase().includes(normalizedQuery)) return true;
      const translated = tocTranslation.translatedTitles[item.index];
      return Boolean(translated && translated.toLowerCase().includes(normalizedQuery));
    });
  }, [book.toc, normalizedQuery, tocTranslation.translatedTitles]);

  const bookmarkedChapters = useMemo(
    () => new Set(bookmarks.map((bm) => bm.chapterIndex)),
    [bookmarks],
  );

  const currentTocItem = useMemo(
    () => book.toc.find((item) => item.index === currentChapterIndex),
    [book.toc, currentChapterIndex],
  );

  const virtualizedToc = filteredToc.length > TOC_VIRTUAL_THRESHOLD;

  const scrollTocToActive = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const container = tocListRef.current;
      if (!container) return;
      if (virtualizedToc) {
        const idx = filteredToc.findIndex((item) => item.index === currentChapterIndex);
        if (idx < 0) return;
        const totalHeight = filteredToc.length * tocRowHeight;
        const maxScroll = Math.max(0, totalHeight - container.clientHeight);
        const targetTop = idx * tocRowHeight - (container.clientHeight - tocRowHeight) / 2;
        const clamped = Math.max(0, Math.min(maxScroll, targetTop));
        if (behavior === 'smooth') {
          container.scrollTo({ top: clamped, behavior: 'smooth' });
        } else {
          container.scrollTop = clamped;
          const nextRow = Math.floor(clamped / tocRowHeight);
          setTocStartRow((prev) => (prev === nextRow ? prev : nextRow));
          setViewportScrolled(tocViewportRef.current, clamped > 4);
        }
        return;
      }
      const activeEl = activeChapterRef.current;
      if (!activeEl) return;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const targetTop = activeEl.offsetTop - (container.clientHeight - activeEl.offsetHeight) / 2;
      const clamped = Math.max(0, Math.min(maxScroll, targetTop));
      if (behavior === 'smooth') {
        container.scrollTo({ top: clamped, behavior: 'smooth' });
      } else {
        container.scrollTop = clamped;
        setViewportScrolled(tocViewportRef.current, clamped > 4);
      }
    },
    [currentChapterIndex, filteredToc, tocRowHeight, virtualizedToc],
  );

  useEffect(() => {
    if (tocScrollRafRef.current) {
      window.cancelAnimationFrame(tocScrollRafRef.current);
      tocScrollRafRef.current = 0;
    }
    if (tab !== 'toc') setViewportScrolled(tocViewportRef.current, false);
    if (tab !== 'bookmarks') setViewportScrolled(bookmarksViewportRef.current, false);
  }, [tab]);

  useEffect(() => () => {
    if (tocScrollRafRef.current) {
      window.cancelAnimationFrame(tocScrollRafRef.current);
      tocScrollRafRef.current = 0;
    }
  }, []);

  useLayoutEffect(() => {
    if (tab !== 'toc') return;
    const container = tocListRef.current;
    if (!container) return;
    setTocViewportHeight(Math.max(240, container.clientHeight || 640));
    if (hasFilter) {
      const top = container.scrollTop;
      setViewportScrolled(tocViewportRef.current, top > 4);
      const nextRow = Math.floor(top / tocRowHeight);
      setTocStartRow((prev) => (prev === nextRow ? prev : nextRow));
      return;
    }
    scrollTocToActive('auto');
  }, [tab, hasFilter, book.id, scrollTocToActive, tocRowHeight]);

  const renderTocRow = (item: BookMeta['toc'][number], attachActiveRef: boolean) => {
    const active = item.index === currentChapterIndex;
    const isRead = item.index < currentChapterIndex;
    const isSubLevel = item.level > 0;
    const hasBookmark = bookmarkedChapters.has(item.index);
    const indentPx = 12 + Math.min(item.level, 4) * 14;
    const displayTitle = sanitizeTocDisplayTitle(item.title, item.index);
    const translated = tocTranslation.showTranslated ? tocTranslation.translatedTitles[item.index] : undefined;
    const hasDistinctTranslation = Boolean(translated && translated.trim() && translated.trim() !== displayTitle.trim());
    return (
      <div
        key={item.index}
        style={virtualizedToc ? { height: `${tocRowHeight}px` } : undefined}
        className="flex items-center px-2.5 py-0.5 sm:px-3"
      >
        <button
          ref={attachActiveRef && active ? activeChapterRef : undefined}
          type="button"
          aria-current={active ? 'location' : undefined}
          onClick={() => jumpToChapter(item.index)}
          style={{ paddingLeft: `${indentPx}px` }}
          className={`group relative flex ${
            virtualizedToc
              ? (tocRowHeight === TOC_BILINGUAL_ROW_HEIGHT ? 'h-[52px]' : 'h-10')
              : 'min-h-10 py-2'
          } w-full items-center justify-between gap-2.5 rounded-xl pr-3 text-left transition cursor-pointer ${
            isSubLevel ? 'text-[12.5px]' : 'text-[13px]'
          } ${
            active
              ? 'bg-[var(--plip-accent-soft-solid)] font-medium text-[var(--plip-accent)]'
              : isRead
                ? 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
          }`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {isSubLevel && !active && (
              <span
                aria-hidden="true"
                className="size-1 shrink-0 rounded-full bg-[var(--plip-ink-muted)]/45"
              />
            )}
            <span className="min-w-0 flex-1">
              <span className={`block ${virtualizedToc ? 'truncate' : 'leading-snug [overflow-wrap:anywhere]'}`}>
                {renderHighlightedTitle(hasDistinctTranslation ? translated! : displayTitle, normalizedQuery)}
              </span>
              {hasDistinctTranslation && (
                <span className={`mt-0.5 block truncate text-[11px] font-normal leading-snug ${
                  active ? 'text-[var(--plip-accent)]/75' : 'text-[var(--plip-ink-muted)]'
                }`}>
                  {renderHighlightedTitle(displayTitle, normalizedQuery)}
                </span>
              )}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {hasBookmark && (
              <BookmarkIcon
                aria-hidden="true"
                className={`size-3 shrink-0 ${
                  active ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-accent)]/75'
                }`}
              />
            )}
            {item.charCount > 0 && (
              <span
                className={`text-[11px] tabular-nums ${
                  active ? 'text-[var(--plip-accent)]/80' : 'text-[var(--plip-ink-muted)]/85'
                }`}
              >
                {formatCharCount(item.charCount)}
              </span>
            )}
          </span>
        </button>
      </div>
    );
  };

  return (
    <ReaderSlideDrawer side="left" label={translate("目录与书签")} maxWidth="sm:max-w-[380px]" onClose={onClose}>
      <div
        className={`flex items-start gap-3 px-5 pb-3 ${readerDrawerHeaderPadding('sm:pt-4')}`}
      >
        <BookCover book={book} size="sm" className="shrink-0" />
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex items-center justify-between gap-2">
            <h3
              title={displayBookTitle !== book.title ? `${displayBookTitle} · ${book.title}` : book.title}
              className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-snug tracking-tight text-[var(--plip-ink)]"
            >
              {displayBookTitle}
            </h3>
            <DrawerCloseButton onClose={onClose} />
          </div>
          <p className="mt-0.5 truncate text-[11.5px] leading-snug tabular-nums text-[var(--plip-ink-muted)]">
            {formatBookAuthor(book.author)} · {translate("{count} 章", { count: book.totalChapters })} · {formatCharCount(book.totalChars)}
          </p>
          <TocReadingProgress bookId={book.id} />
        </div>
      </div>

      <div className="px-5 pb-2.5">
        {(() => {
          const activeIndex = Math.max(0, tabs.findIndex((item) => item.id === tab));
          return (
            <div
              role="tablist"
              aria-label={translate("目录")}
              className="relative grid shrink-0 grid-cols-2"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 w-1/2 px-0.5 transition-transform duration-200 ease-out"
                style={{ transform: `translate3d(${activeIndex * 100}%, 0, 0)` }}
              >
                <span className="block h-full w-full rounded-full bg-[var(--plip-card-bg)] shadow-[var(--plip-elev-card)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]" />
              </span>
              {tabs.map(({ id, label, icon: Icon }) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      if (!active) triggerHaptic('selection');
                      onTabChange(id);
                    }}
                    className={`plip-nav-hit relative z-[1] flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-full px-1.5 text-[12.5px] leading-snug transition-colors ${
                      active
                        ? 'font-semibold text-[var(--plip-accent)]'
                        : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    <Icon
                      className={`size-3.5 shrink-0 ${active ? 'text-[var(--plip-accent)]' : 'opacity-75'}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 truncate whitespace-nowrap tabular-nums">{label}</span>
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>

      {tab === 'toc' ? (
        <>
          <div className="flex items-center gap-1.5 px-5 pb-2">
            <div
              data-compact="true"
              className="plip-search-bar relative flex min-w-0 flex-1 items-center pl-2.5 pr-1"
            >
              <Search className="pointer-events-none size-3.5 shrink-0 text-[var(--plip-ink-muted)]" />
              <input
                type="search"
                enterKeyHint="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={translate("筛选章节目录...")}
                className="h-full min-w-0 flex-1 bg-transparent pl-1.5 pr-1.5 text-[11.5px] text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:hidden"
              />
              {hasFilter && (
                <span className="mr-1 shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                  {filteredToc.length}/{book.toc.length}
                </span>
              )}
              {filter && (
                <button
                  type="button"
                  onClick={() => setFilter('')}
                  aria-label={translate("清空搜索")}
                  className="plip-close-button plip-close-clear grid shrink-0 cursor-pointer place-items-center"
                >
                  <X aria-hidden="true" />
                </button>
              )}
            </div>
            {canTranslateToc && (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  tocTranslation.toggle();
                }}
                aria-pressed={tocTranslation.showTranslated}
                title={translate(
                  tocTranslation.translating
                    ? '停止翻译目录'
                    : tocTranslation.showTranslated
                      ? '切回原目录'
                      : '翻译目录',
                )}
                aria-label={translate(
                  tocTranslation.translating
                    ? '停止翻译目录'
                    : tocTranslation.showTranslated
                      ? '切回原目录'
                      : '翻译目录',
                )}
                data-variant={tocTranslation.showTranslated || tocTranslation.translating ? 'soft' : 'secondary'}
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
              >
                {tocTranslation.translating ? (
                  <RefreshCw className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <Languages className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="tabular-nums">
                  {tocTranslation.translating
                    ? `${tocTranslation.translatedCount}/${tocTranslation.totalCount}`
                    : tocTranslation.showTranslated
                      ? translate('译文')
                      : translate('翻译')}
                </span>
              </button>
            )}
            {book.toc.length > 1 && !hasFilter && currentTocItem && (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  scrollTocToActive('smooth');
                }}
                title={translate('跳转至{title}', {
                  title:
                    (tocTranslation.showTranslated && tocTranslation.translatedTitles[currentTocItem.index])
                    || sanitizeTocDisplayTitle(currentTocItem.title, currentTocItem.index),
                })}
                aria-label={translate('跳转至{title}', {
                  title:
                    (tocTranslation.showTranslated && tocTranslation.translatedTitles[currentTocItem.index])
                    || sanitizeTocDisplayTitle(currentTocItem.title, currentTocItem.index),
                })}
                data-variant="secondary"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
              >
                <span className="size-[5px] rounded-full bg-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate('在读')}</span>
              </button>
            )}
          </div>
          {tocTranslation.error && (
            <div
              role="alert"
              className="mx-5 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2 text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]"
            >
              <span className="min-w-0 flex-1">{tocTranslation.error.message}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {tocTranslation.error.canRetry && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      tocTranslation.retry();
                    }}
                    data-variant="soft"
                    data-size="xs"
                    className="plip-btn plip-press-control plip-nav-hit relative"
                  >
                    {translate('重试')}
                  </button>
                )}
                {tocTranslation.error.needsSettings && onOpenTranslationSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      onOpenTranslationSettings();
                    }}
                    data-variant="soft"
                    data-size="xs"
                    className="plip-btn plip-press-control plip-nav-hit relative"
                  >
                    {translate('翻译设置')}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={translate('关闭')}
                  onClick={tocTranslation.clearError}
                  className="plip-close-button plip-close-clear grid shrink-0 cursor-pointer place-items-center"
                >
                  <X aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
          <div
            ref={tocViewportRef}
            style={{ '--plip-mask-bottom': '24px' } as React.CSSProperties}
            className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
          >
            <div
              ref={tocListRef}
              onScroll={() => {
                if (tocScrollRafRef.current) return;
                tocScrollRafRef.current = window.requestAnimationFrame(() => {
                  tocScrollRafRef.current = 0;
                  const container = tocListRef.current;
                  if (!container) return;
                  const top = container.scrollTop;
                  setViewportScrolled(tocViewportRef.current, top > 4);
                  if (virtualizedToc) {
                    const nextRow = Math.floor(top / tocRowHeight);
                    setTocStartRow((prev) => (prev === nextRow ? prev : nextRow));
                  }
                });
              }}
              className="relative flex-1 overflow-y-auto overscroll-contain pt-1.5 pb-6"
            >
              {filteredToc.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
                  <div className="flex size-10 items-center justify-center rounded-2xl bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                    <Search className="size-4" aria-hidden="true" />
                  </div>
                  <p className="mt-3 text-xs text-[var(--plip-ink-muted)]">
                    {translate('暂无可显示的章节')}
                  </p>
                  {hasFilter && (
                    <button
                      type="button"
                      onClick={() => setFilter('')}
                      data-variant="secondary"
                      data-size="sm"
                      className="plip-btn plip-press-control plip-nav-hit relative mt-3"
                    >
                      {translate('清空搜索')}
                    </button>
                  )}
                </div>
              ) : virtualizedToc ? (() => {
                const startIndex = Math.max(0, tocStartRow - TOC_OVERSCAN);
                const visibleRows = Math.ceil(tocViewportHeight / tocRowHeight) + 1;
                const endIndex = Math.min(
                  filteredToc.length,
                  tocStartRow + visibleRows + TOC_OVERSCAN,
                );
                return (
                  <div style={{ height: `${filteredToc.length * tocRowHeight}px`, position: 'relative' }}>
                    <div style={{ transform: `translate3d(0, ${startIndex * tocRowHeight}px, 0)` }}>
                      {filteredToc.slice(startIndex, endIndex).map((item) => renderTocRow(item, false))}
                    </div>
                  </div>
                );
              })() : (
                filteredToc.map((item) => renderTocRow(item, true))
              )}
            </div>
          </div>
        </>
      ) : (
        <div
          ref={bookmarksViewportRef}
          style={{ '--plip-mask-bottom': '24px' } as React.CSSProperties}
          className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
        >
          <div
            onScroll={(event) => {
              setViewportScrolled(bookmarksViewportRef.current, event.currentTarget.scrollTop > 4);
            }}
            className="flex-1 overflow-y-auto overscroll-contain space-y-1 px-2.5 pt-1.5 pb-6 sm:px-3"
          >
            {bookmarks.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
                <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                  <BookmarkIcon className="size-5" aria-hidden="true" />
                </div>
                <p className="mt-3 max-w-[220px] text-xs leading-relaxed text-[var(--plip-ink-muted)]">
                  {translate("暂无书签。按 B 或点击书签按钮即可添加。")}
                </p>
              </div>
            ) : (
              bookmarks.map((bm) => (
                <div
                  key={bm.id}
                  className="plip-press-surface group relative rounded-xl transition hover:bg-[var(--plip-surface-muted)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      onJumpBookmark(bm);
                      onClose();
                    }}
                    className="block w-full rounded-xl p-3 pr-10 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--plip-accent)]">
                      <BookmarkIcon className="size-3 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 leading-snug [overflow-wrap:anywhere]">{bm.chapterTitle}</span>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                      {bm.excerpt}
                    </p>
                    {bm.createdAt > 0 && (
                      <div className="mt-2 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                        {formatDate(bm.createdAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </div>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={translate("删除")}
                    onClick={() => {
                      triggerHaptic('warning');
                      onDeleteBookmark(bm.id);
                    }}
                    className="plip-nav-hit absolute right-2 top-2 flex size-6 items-center justify-center rounded-full text-[var(--plip-ink-muted)] opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100 hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </ReaderSlideDrawer>
  );
}

/* ==================== 3. Reader appearance and typography ==================== */
interface AppearancePanelProps {
  fixedLayout?: boolean;
  notesEnabled?: boolean;
  showPaperThemePicker?: boolean;
  comicDirection?: 'ltr' | 'rtl';
  onComicDirectionChange?: (direction: 'ltr' | 'rtl') => void;
  settings: ReaderSettings;
  onChange: (patch: Partial<ReaderSettings>) => void;
  onClose: () => void;
  toggleKey?: string;
}

const FONTS: Array<{ value: FontFamily; label: string; sampleClass: string }> = [
  { value: 'sans', label: '黑体', sampleClass: 'plip-font-sans' },
  { value: 'serif', label: '宋体', sampleClass: 'plip-font-serif' },
  { value: 'kai', label: '楷体', sampleClass: 'plip-font-kai' },
  { value: 'mono', label: '等宽', sampleClass: 'plip-font-mono' },
];

const SPACING_CONTROLS = [
  { key: 'lineHeight', label: '行距', unit: '×', min: 1.2, max: 3.0, step: 0.1 },
  { key: 'letterSpacing', label: '字距', unit: 'em', min: -0.04, max: 0.24, step: 0.02 },
  { key: 'paragraphSpacing', label: '段距', unit: 'em', min: 0.2, max: 2.8, step: 0.15 },
] as const;

const DESKTOP_SPACING_PRESETS = [
  { id: 'compact', label: '紧凑', lineHeight: 1.7, letterSpacing: 0, paragraphSpacing: 0.75 },
  { id: 'balanced', label: '适中', lineHeight: 2.2, letterSpacing: 0.02, paragraphSpacing: 1.05 },
  { id: 'relaxed', label: '宽松', lineHeight: 2.4, letterSpacing: 0.04, paragraphSpacing: 1.5 },
] as const;

const MOBILE_SPACING_PRESETS = [
  { id: 'compact', label: '紧凑', lineHeight: 1.6, letterSpacing: 0, paragraphSpacing: 0.6 },
  { id: 'balanced', label: '适中', lineHeight: 1.8, letterSpacing: 0.02, paragraphSpacing: 0.75 },
  { id: 'relaxed', label: '宽松', lineHeight: 2.1, letterSpacing: 0.04, paragraphSpacing: 1.05 },
] as const;

const STEPPER_BUTTON = 'plip-nav-hit relative grid size-7 shrink-0 place-items-center rounded-[7px] text-[var(--plip-ink-soft)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface)] enabled:hover:text-[var(--plip-ink)] enabled:hover:shadow-[var(--plip-elev-ctrl)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-30';

function AppearanceChoices<Value extends string>({ label, value, options, columns, onChange, hideLegend = false, inline = false, controlMinWidth }: {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string; icon?: IconComponent; sampleClass?: string; hiddenClass?: string }[];
  columns: string;
  onChange: (value: Value) => void;
  hideLegend?: boolean;
  inline?: boolean;
  controlMinWidth?: string;
}) {
  const buttons = (
    <div
      role={inline ? 'group' : undefined}
      aria-label={inline ? label : undefined}
      className={`grid gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px] ${columns} ${controlMinWidth ?? ''}`}
    >
      {options.map(({ value: option, label: optionLabel, icon: Icon, sampleClass = '', hiddenClass = '' }) => (
        <button key={option} type="button" aria-pressed={value === option} onClick={() => { triggerHaptic('selection'); onChange(option); }}
          className={`plip-nav-hit relative flex h-7 pointer-coarse:h-7.5 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-[7.5px] px-2 text-center text-[12px] font-medium leading-none text-[var(--plip-ink-muted)] transition hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:bg-[var(--plip-surface)] aria-pressed:text-[var(--plip-ink)] aria-pressed:shadow-[var(--plip-elev-ctrl)] dark:aria-pressed:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)] ${sampleClass} ${hiddenClass}`}>
          {Icon && <Icon className="size-3.5 shrink-0" aria-hidden="true" />}
          <span className="min-w-0 whitespace-nowrap">{optionLabel}</span>
        </button>
      ))}
    </div>
  );

  if (inline) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <span className="text-[13px] font-medium text-[var(--plip-ink)]">{label}</span>
        {buttons}
      </div>
    );
  }

  return (
    <fieldset className="min-w-0">
      <legend className={hideLegend ? 'sr-only' : 'mb-1.5 text-[13px] font-medium text-[var(--plip-ink)]'}>{label}</legend>
      {buttons}
    </fieldset>
  );
}

export function AppearancePanel({
  settings, onChange, onClose, toggleKey, fixedLayout = false, notesEnabled = true, showPaperThemePicker = false, comicDirection, onComicDirectionChange,
}: AppearancePanelProps) {
  const { isPluginEnabled } = useBuiltinPlugins();
  const pluginThemes = useReaderThemes(isPluginEnabled);
  const [moreLayoutOpen, setMoreLayoutOpen] = useState(false);
  const sectionId = useId();
  const fontSizeId = useId();
  const moreLayoutId = useId();
  const handheld = isHandheldDevice();
  const defaultReaderSettings = resolveDefaultReaderSettings(handheld);
  const spacingPresets = handheld ? MOBILE_SPACING_PRESETS : DESKTOP_SPACING_PRESETS;
  const clampedFontSize = Math.max(READER_FONT_SIZE_MIN, Math.min(READER_FONT_SIZE_MAX, settings.fontSize));
  const fontSizeProgress = `${((clampedFontSize - READER_FONT_SIZE_MIN) / (READER_FONT_SIZE_MAX - READER_FONT_SIZE_MIN)) * 100}%`;
  const activeSpacingPreset = spacingPresets.find((preset) => (
    Math.abs((settings.lineHeight ?? defaultReaderSettings.lineHeight) - preset.lineHeight) < 0.05
    && Math.abs((settings.letterSpacing ?? defaultReaderSettings.letterSpacing) - preset.letterSpacing) < 0.011
    && Math.abs((settings.paragraphSpacing ?? defaultReaderSettings.paragraphSpacing) - preset.paragraphSpacing) < 0.08
  ))?.id ?? null;

  return (
    <ReaderControlDrawer
      title={translate("排版与纸色")}
      onClose={onClose}
      toggleKey={toggleKey}
      mobileMaxHeight="max-h-[76dvh]"
    >
      <div
        key="main-appearance"
        className={`${READER_CONTROL_BODY} space-y-1`}
      >
        {/* 1. Light & Paper */}
        <section
          aria-labelledby={sectionId + '-display'}
          className={`${READER_CONTROL_SECTION} py-1.5`}
        >
          {showPaperThemePicker && (
            <>
              <h3 id={sectionId + '-display'} className={READER_CONTROL_TITLE}>
                <Sun className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate("阅读显示")}</span>
              </h3>
              <PaperColorPicker
                label={translate("纸色")}
                variant="swatch"
                value={settings.theme}
                customThemeId={settings.customThemeId}
                onChange={(paper) => onChange({
                  appAppearance: paper === 'dark' ? 'dark' : 'light',
                  theme: paper,
                  customThemeId: undefined,
                })}
              />
            </>
          )}

          <PaperBackgroundPicker
            label={translate("背景")}
            heading={
              !showPaperThemePicker ? (
                <h3 id={sectionId + '-display'} className={READER_CONTROL_TITLE}>
                  <Sun className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                  <span>{translate("阅读显示")}</span>
                </h3>
              ) : undefined
            }
            theme={showPaperThemePicker ? settings.theme : settings.appAppearance}
            textured={settings.paperTexture !== false}
            darkPaperBg={settings.darkPaperBg ?? 'carbon'}
            onChange={paperTexture => onChange({ paperTexture })}
          />

          {settings.appAppearance === 'dark' && (
            <DarkPaperColorPicker
              label={translate("夜间底色")}
              value={settings.darkPaperBg ?? 'carbon'}
              customActive={Boolean(settings.customThemeId)}
              onChange={darkPaperBg => onChange({ darkPaperBg, customThemeId: undefined })}
            />
          )}

          {pluginThemes.length > 0 && (
            <fieldset className="min-w-0">
              <legend className="mb-1.5 text-[13px] font-medium text-[var(--plip-ink)]">{translate("插件主题")}</legend>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  aria-pressed={!settings.customThemeId}
                  onClick={() => {
                    triggerHaptic('selection');
                    onChange({ theme: settings.appAppearance, customThemeId: undefined });
                  }}
                  className="plip-chip plip-press-control plip-nav-hit relative w-full"
                >
                  <span>{translate("跟随全局")}</span>
                </button>
                {pluginThemes.map((theme) => {
                  const selected = settings.customThemeId === theme.id;
                  const themeLabel = typeof theme.label === 'function' ? theme.label() : theme.label;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        triggerHaptic('selection');
                        onChange({ theme: theme.base, customThemeId: theme.id });
                      }}
                      style={{ backgroundColor: theme.tokens.paper, color: theme.tokens.ink }}
                      className={`plip-nav-hit relative flex min-h-7 pointer-coarse:min-h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[8px] px-2 py-1 text-[11.5px] font-medium leading-tight transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${
                        selected
                          ? 'shadow-[var(--plip-elev-card)]'
                          : 'shadow-[var(--plip-elev-ctrl)] opacity-85 hover:opacity-100 hover:shadow-[var(--plip-elev-card)]'
                      }`}
                    >
                      <span className="break-words">{themeLabel}</span>
                      {selected && <Check className="size-3 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}
        </section>

        {fixedLayout && (
          <section aria-labelledby={sectionId + '-flow'} className={READER_CONTROL_SECTION}>
            <h3 id={sectionId + '-flow'} className={READER_CONTROL_TITLE}>
              <BookOpen className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
              <span>{translate("翻页设置")}</span>
            </h3>

            <AppearanceChoices<ReadingMode>
              label={translate("翻页模式")}
              value={settings.readingMode === 'dual' ? 'dual' : 'paged'}
              columns="grid-cols-2"
              inline
              controlMinWidth="min-w-[176px]"
              onChange={readingMode => onChange({ readingMode })}
              options={[
                { value: 'paged', label: translate("单页翻页") },
                { value: 'dual', label: translate("双页翻页") },
              ]}
            />

            <AppearanceChoices<PageFlipStyle>
              label={translate("翻页动效")}
              value={settings.pageFlipStyle ?? 'curl'}
              columns="grid-cols-2"
              inline
              controlMinWidth="min-w-[176px]"
              onChange={pageFlipStyle => onChange({ pageFlipStyle })}
              options={[
                { value: 'curl', label: translate("仿真翻书") },
                { value: 'slide', label: translate("左右平移") },
              ]}
            />
          </section>
        )}

        {!fixedLayout && (
          <>
            {/* 2. Reading Flow & Page Layout */}
            <section
              aria-labelledby={sectionId + '-flow'}
              className={`${READER_CONTROL_SECTION} space-y-3 py-1.5`}
            >
              <h3 id={sectionId + '-flow'} className={READER_CONTROL_TITLE}>
                <BookOpen className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate("翻页设置")}</span>
              </h3>

              <AppearanceChoices<ReadingMode>
                label={translate("翻页模式")}
                value={settings.readingMode}
                columns={comicDirection ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-3'}
                inline
                controlMinWidth={comicDirection ? 'min-w-[210px]' : 'min-w-[176px] sm:min-w-[222px]'}
                onChange={readingMode => onChange({ readingMode })}
                options={[
                  { value: 'scroll', label: translate("上下滚动") },
                  {
                    value: 'paged',
                    label: translate("单页翻页"),
                    sampleClass: !comicDirection && settings.readingMode === 'dual'
                      ? 'max-sm:bg-[var(--plip-surface)] max-sm:text-[var(--plip-ink)] max-sm:shadow-[var(--plip-elev-ctrl)] max-sm:dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]'
                      : undefined,
                  },
                  { value: 'dual', label: translate(comicDirection ? "双页翻页" : "桌面双栏"), hiddenClass: comicDirection ? '' : 'hidden sm:flex' },
                ]}
              />

              {comicDirection && onComicDirectionChange && settings.readingMode !== 'scroll' && (
                <AppearanceChoices<'ltr' | 'rtl'>
                  label={translate("翻页方向")}
                  value={comicDirection}
                  columns="grid-cols-2"
                  inline
                  controlMinWidth="min-w-[176px]"
                  onChange={onComicDirectionChange}
                  options={[
                    { value: 'ltr', label: translate("从左到右") },
                    { value: 'rtl', label: translate("从右到左") },
                  ]}
                />
              )}

              {settings.readingMode !== 'scroll' && (
                <AppearanceChoices<PageFlipStyle>
                  label={translate("翻页动效")}
                  value={settings.pageFlipStyle ?? 'curl'}
                  columns="grid-cols-2"
                  inline
                  controlMinWidth="min-w-[176px]"
                  onChange={pageFlipStyle => onChange({ pageFlipStyle })}
                  options={[
                    { value: 'curl', label: translate("仿真翻书") },
                    { value: 'slide', label: translate("左右平移") },
                  ]}
                />
              )}
            </section>

            {/* 3a. Font size & family */}
            <section
              aria-labelledby={sectionId + '-text'}
              className={`@container/appearance ${READER_CONTROL_SECTION} space-y-3 py-1.5`}
            >
              <h3 id={sectionId + '-text'} className={READER_CONTROL_TITLE}>
                <Type className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate("文字排版")}</span>
              </h3>

              {/* Font Size (single-row A− slider A+, no numeric readout) */}
              <div className="flex min-h-8 items-center justify-between gap-3">
                <label htmlFor={fontSizeId} className="shrink-0 text-[13px] font-medium text-[var(--plip-ink)]">{translate("字号")}</label>
                <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                  <button
                    type="button"
                    aria-label={translate("减小字号")}
                    disabled={settings.fontSize <= READER_FONT_SIZE_MIN}
                    onClick={() => onChange({ fontSize: Math.max(READER_FONT_SIZE_MIN, settings.fontSize - 1) })}
                    className={`${STEPPER_BUTTON} text-[11.5px] font-medium`}
                  >
                    A−
                  </button>
                  <input
                    id={fontSizeId}
                    type="range"
                    min={READER_FONT_SIZE_MIN}
                    max={READER_FONT_SIZE_MAX}
                    step={1}
                    value={clampedFontSize}
                    aria-label={translate("调节字号大小")}
                    style={{ '--slider-progress': fontSizeProgress } as React.CSSProperties}
                    onChange={event => onChange({ fontSize: Number(event.target.value) })}
                    className="plip-appearance-range w-full max-w-[10.5rem] sm:max-w-[11.5rem]"
                  />
                  <button
                    type="button"
                    aria-label={translate("增大字号")}
                    disabled={settings.fontSize >= READER_FONT_SIZE_MAX}
                    onClick={() => onChange({ fontSize: Math.min(READER_FONT_SIZE_MAX, settings.fontSize + 1) })}
                    className={`${STEPPER_BUTTON} -mr-1 text-[13.5px] font-medium`}
                  >
                    A+
                  </button>
                </div>
              </div>

              {/* Font Family */}
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-[13px] font-medium text-[var(--plip-ink)]">{translate("字体")}</legend>
                <div className="grid grid-cols-2 gap-2">
                  {FONTS.map(font => {
                    const selected = settings.fontFamily === font.value;
                    return (
                      <button
                        key={font.value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onChange({ fontFamily: font.value, customFontId: undefined })}
                        className={`plip-nav-hit relative flex h-8.5 pointer-coarse:h-9 min-w-0 cursor-pointer items-center gap-2 rounded-[9px] px-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] ${
                          selected
                            ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
                            : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`shrink-0 text-[13.5px] font-semibold leading-none ${font.sampleClass} ${
                            selected
                              ? 'text-[var(--plip-accent)]'
                              : 'text-[var(--plip-ink)]'
                          }`}
                        >
                          Aa
                        </span>
                        <span className={`min-w-0 break-words text-[12.5px] leading-tight font-medium ${font.sampleClass}`}>
                          {localizeLabel(font.label)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            </section>

            {/* 3b. Cardless inline collapsible fine-tuning (spacing presets, width, zh convert & detailed layout) */}
            <section
              aria-label={translate("排版微调")}
              className={`${READER_CONTROL_SECTION} py-1`}
            >
              <div>
                <button
                  type="button"
                  aria-expanded={moreLayoutOpen}
                  aria-controls={moreLayoutId}
                  onClick={() => {
                    triggerHaptic('selection');
                    setMoreLayoutOpen((open) => !open);
                  }}
                  className="plip-collapse-trigger min-h-8.5 py-1"
                >
                  <span className={READER_CONTROL_TITLE}>
                    <Sliders className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                    <span>{translate("排版微调")}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-[var(--plip-ink-muted)]">
                    <span>{translate(moreLayoutOpen ? "收起" : "展开")}</span>
                    <span className="plip-collapse-chev" aria-hidden="true">
                      <ChevronDown className="size-3.5" />
                    </span>
                  </span>
                </button>
                <div
                  id={moreLayoutId}
                  data-open={moreLayoutOpen ? 'true' : undefined}
                  inert={!moreLayoutOpen || undefined}
                  className="plip-collapse-body"
                >
                  <div className="plip-collapse-inner">
                    <div className="space-y-2.5 pt-2">
                      {/* Spacing Preset (紧凑 / 适中 / 宽松) */}
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                        <span className="text-[13px] font-medium text-[var(--plip-ink)]">{translate("间距")}</span>
                        <div
                          role="group"
                          aria-label={translate("间距")}
                          className="grid min-w-[186px] grid-cols-3 gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px]"
                        >
                          {spacingPresets.map((preset) => {
                            const selected = activeSpacingPreset === preset.id;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => {
                                  triggerHaptic('selection');
                                  onChange({
                                    lineHeight: preset.lineHeight,
                                    letterSpacing: preset.letterSpacing,
                                    paragraphSpacing: preset.paragraphSpacing,
                                  });
                                }}
                                className="plip-nav-hit relative flex h-7 pointer-coarse:h-7.5 min-w-0 cursor-pointer items-center justify-center rounded-[7.5px] px-2 text-[12px] font-medium leading-none text-[var(--plip-ink-muted)] transition hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:bg-[var(--plip-surface)] aria-pressed:text-[var(--plip-ink)] aria-pressed:shadow-[var(--plip-elev-ctrl)] dark:aria-pressed:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]"
                              >
                                <span className="whitespace-nowrap">{translate(preset.label)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Page Width (inline) */}
                      <AppearanceChoices<PageWidth>
                        label={translate("页宽")}
                        value={settings.pageWidth === 'narrow' ? 'narrow' : 'auto'}
                        columns="grid-cols-2"
                        inline
                        controlMinWidth="min-w-[186px]"
                        onChange={pageWidth => onChange({ pageWidth })}
                        options={[
                          { value: 'auto', label: translate("自适应") },
                          { value: 'narrow', label: translate("精致") },
                        ]}
                      />

                      {/* Zh Convert (inline) */}
                      <AppearanceChoices<ZhConvertMode>
                        label={translate("繁简")}
                        value={settings.zhConvert ?? 'original'}
                        columns="grid-cols-3"
                        inline
                        controlMinWidth="min-w-[186px]"
                        onChange={zhConvert => onChange({ zhConvert })}
                        options={[
                          { value: 'original', label: translate("原文") },
                          { value: 'simplified', label: translate("简体") },
                          { value: 'traditional', label: translate("繁體") },
                        ]}
                      />

                      <div className="space-y-2 pt-1">
                        {SPACING_CONTROLS.map(({ key, label, unit, min, max, step }) => {
                          const displayLabel = translate(label);
                          const value = settings[key] ?? defaultReaderSettings[key];
                          const adjust = (delta: number) => {
                            triggerHaptic('selection');
                            const next = Number((value + delta).toFixed(2));
                            onChange({ [key]: Math.min(max, Math.max(min, next)) });
                          };
                          return (
                            <div key={key} className="flex min-h-8.5 items-center justify-between gap-3">
                              <span className="text-[13px] font-medium text-[var(--plip-ink)]">{displayLabel}</span>
                              <div className="inline-flex min-w-[186px] shrink-0 items-center justify-between gap-1 rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px]">
                                <button type="button" aria-label={translate("减小{label}", { label: displayLabel })}
                                  disabled={value <= min} onClick={() => adjust(-step)} className={STEPPER_BUTTON}>
                                  <Minus className="size-3.5" aria-hidden="true" />
                                </button>
                                <output aria-label={displayLabel} className="flex min-w-[4rem] flex-1 items-baseline justify-center gap-0.5 whitespace-nowrap text-[12.5px] font-semibold leading-none tabular-nums text-[var(--plip-ink)]">
                                  {formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 2 })}
                                  <span className="text-[10.5px] font-normal text-[var(--plip-ink-muted)]">{unit}</span>
                                </output>
                                <button type="button" aria-label={translate("增大{label}", { label: displayLabel })}
                                  disabled={value >= max} onClick={() => adjust(step)} className={STEPPER_BUTTON}>
                                  <Plus className="size-3.5" aria-hidden="true" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="space-y-1">
                        {([
                          { key: 'textIndent', label: translate("首行缩进") },
                          { key: 'justify', label: translate("两端对齐") },
                          ...(notesEnabled ? [{ key: 'showInlineThoughts' as const, label: translate("想法气泡") }] : []),
                        ] as Array<{ key: 'textIndent' | 'justify' | 'showInlineThoughts'; label: string }>).map(({ key, label }) => (
                          <label
                            key={key}
                            className="flex min-h-8.5 cursor-pointer items-center justify-between gap-3"
                          >
                            <span className="text-[13px] font-medium text-[var(--plip-ink)]">{label}</span>
                            <Switch
                              checked={Boolean(settings[key])}
                              onCheckedChange={(checked) => onChange({ [key]: checked })}
                              aria-label={label}
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </>
        )}
      </div>
    </ReaderControlDrawer>
  );
}

/* ==================== 4. In-Book Full-Text Search Drawer ==================== */
interface SearchDrawerProps {
  allChapters: ChapterData[];
  initialQuery: string;
  /** Precomputed search hits from the reader when `hitsQuery` matches `query` (avoids scanning the book twice). */
  hits?: BookSearchHit[];
  hitsQuery?: string;
  activeIndex?: number | null;
  onQueryChange: (q: string) => void;
  onSelectHit: (index: number, hits: BookSearchHit[]) => void;
  onClose: () => void;
}

export function SearchDrawer({
  allChapters,
  initialQuery,
  hits,
  hitsQuery,
  activeIndex = null,
  onQueryChange,
  onSelectHit,
  onClose,
}: SearchDrawerProps) {
  const [input, setInput] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery.trim());
  const searchViewportRef = useRef<HTMLDivElement>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      const next = input.trim();
      setQuery(next);
      onQueryChange(next);
    }, 180);
    return () => clearTimeout(id);
  }, [input, onQueryChange]);

  const results = useMemo(() => {
    if (hits && hitsQuery !== undefined && hitsQuery === query) return hits;
    return searchBookText(allChapters, query, 120);
  }, [allChapters, hits, hitsQuery, query]);
  const searching = query !== input.trim();

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const close = () => {
    onQueryChange(input.trim());
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    const hits = trimmed === query ? results : searchBookText(allChapters, trimmed, 120);
    if (trimmed !== query) {
      setQuery(trimmed);
      onQueryChange(trimmed);
    }
    if (!hits.length) return;
    const nextIdx =
      trimmed === query && activeIndex !== null && activeIndex >= 0 && activeIndex < hits.length
        ? (event.shiftKey ? (activeIndex - 1 + hits.length) % hits.length : (activeIndex + 1) % hits.length)
        : 0;
    onSelectHit(nextIdx, hits);
    onClose();
  };

  return (
    <ReaderSlideDrawer side="right" label={translate("搜索全书正文内容...")} maxWidth="sm:max-w-[460px]" onClose={close}>
      <div
        className={`flex items-center gap-2 px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-3.5')}`}
      >
        <div
          data-compact="true"
          className="plip-search-bar flex min-w-0 flex-1 items-center gap-2 pl-3 pr-1.5"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--plip-ink-muted)]" />
          <input
            type="search"
            enterKeyHint="search"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={translate("搜索全书正文内容...")}
            autoFocus
            className="h-full min-w-0 flex-1 bg-transparent text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:hidden"
          />
          {input && (
            <button
              type="button"
              onClick={() => {
                setInput('');
                setQuery('');
                onQueryChange('');
              }}
              aria-label={translate("清空搜索")}
              className="plip-close-button plip-close-clear grid shrink-0 cursor-pointer place-items-center"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <DrawerCloseButton onClose={close} />
      </div>

        <div role="status" className="px-5 py-2 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
          {searching ? translate("检索中…") : query
            ? translate("找到 {length} 处匹配{value2}", { length: results.length, value2: results.length >= 120 ? translate("（仅显示前 120 条）") : "" })
            : translate("输入关键词即可检索全书所有章节")}
        </div>

        <div
          ref={searchViewportRef}
          style={{ '--plip-mask-bottom': '24px' } as React.CSSProperties}
          className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
        >
          <div
            onScroll={(event) => {
              setViewportScrolled(searchViewportRef.current, event.currentTarget.scrollTop > 4);
            }}
            className="flex-1 overflow-y-auto overscroll-contain space-y-1 px-2 pt-2 pb-6"
          >
            {!searching && results.map((hit, idx) => {
              const isActive = activeIndex === idx && query === input.trim();
              return (
                <button
                  key={`${hit.chapterIndex}-${hit.blockIndex}-${hit.textOffset}`}
                  ref={isActive ? activeItemRef : undefined}
                  onClick={() => {
                    onSelectHit(idx, results);
                    onClose();
                  }}
                  className={`plip-press-surface block w-full rounded-[10px] px-3 py-2.5 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer ${
                    isActive ? 'bg-[var(--plip-accent-soft-solid)]' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--plip-accent)]">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <FileText className="h-3 w-3 shrink-0" />
                      <span className="leading-snug [overflow-wrap:anywhere]">{hit.chapterTitle}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-muted)]">
                      {idx + 1} / {results.length}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                    {hit.before}
                    <mark className="rounded-sm bg-[var(--plip-accent-soft)] px-0.5 font-medium text-[var(--plip-accent)]">{hit.match}</mark>
                    {hit.after}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
    </ReaderSlideDrawer>
  );
}

/* ==================== 5. Keyboard Shortcuts Drawer ==================== */
export function ShortcutsDrawer({
  onClose,
  notesEnabled = true,
  aiEnabled = true,
}: {
  onClose: () => void;
  notesEnabled?: boolean;
  aiEnabled?: boolean;
}) {
  const rows: Array<[string, string]> = [
    [translate("← / →  或  J / K"), translate("翻页 / 滚动阅读（到页尾自动切章）")],
    ['[  /  ]', translate("上一章 / 下一章")],
    ['Space', translate("向下翻页")],
    ['M', translate("切换 滚动 / 单页翻页 / 桌面双栏 模式")],
    ['T', translate("打开 / 关闭章节目录与书签")],
    ...(notesEnabled ? [['N', translate("打开 / 关闭笔记与想法")] as [string, string]] : []),
    ['A', translate("打开 / 关闭排版与繁简设置")],
    ['D', translate("快速切换日间 / 深色主题")],
    ['R', translate("开始 / 暂停听书")],
    ...(aiEnabled ? [['I', translate("打开 / 关闭伴读问答")] as [string, string]] : []),
    ['H', translate("显示 / 隐藏沉浸阅读上下菜单栏")],
    ['B', translate("添加 / 移除本章书签")],
    ['⌘ / Ctrl + K', translate("全局快捷命令面板（跨书搜/换主播）")],
    ['⌘ / Ctrl + F', translate("全书正文搜索")],
    ['F', translate("进入 / 退出沉浸全屏")],
    ['Esc', translate("关闭面板或返回书架")],
  ];

  return (
    <ModalDialog label={translate("快捷键")} width="max-w-md" onClose={onClose}>
      <ModalHeader title={translate("快捷键")} onClose={onClose} icon={<Keyboard className="size-4 text-[var(--plip-accent)]" />} />
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-4 pb-5 pt-1">
        {rows.map(([keys, desc]) => (
          <div key={keys} className="flex items-center justify-between gap-4 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--plip-surface-muted)]">
            <span className="text-[var(--plip-ink-soft)]">{desc}</span>
            <kbd className="plip-kbd max-w-[52%] text-right text-[var(--plip-ink)]">
              {keys}
            </kbd>
          </div>
        ))}
      </div>
    </ModalDialog>
  );
}
