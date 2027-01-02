import React, { useLayoutEffect, useRef, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { useBookReadingSeconds } from '../../lib/readingSecondsStore';
import { formatDuration } from '../../lib/utils';
import { NavBackButton } from '../common/NavBackButton';
import { Languages, LoaderCircle, Moon, Sun } from '../icons/IconfontIcons';
import type { BookFormat } from '../../types/book';

export interface ReaderTopBarProps {
  headerRef: RefObject<HTMLElement | null>;
  pdfToggleRef: RefObject<HTMLButtonElement | null>;
  headerSubtitleInputRef: RefObject<HTMLInputElement | null>;
  showHud: boolean;
  sourceWebOpen: boolean;
  macOverlayTitlebar: boolean;
  winCustomTitlebar: boolean;
  fullHeightComic: boolean;
  isDuoRightRail: boolean;
  bookId: string;
  bookTitle: string;
  bookFormat: BookFormat;
  readingSeconds: number;
  pdfOriginalOpen: boolean;
  openingPdfOriginal: boolean;
  canTranslateBook: boolean;
  hasOriginalPdfText: boolean;
  translationActive: boolean;
  translationRunning?: boolean;
  hasMediaSubtitles: boolean;
  isDark: boolean;
  backLabel?: string;
  backDesktopLabel?: string;
  extraActions?: React.ReactNode;
  onShowHud: () => void;
  onBack: () => void;
  onToggleTheme: () => void;
  onTogglePdfOriginal: () => void;
  onToggleTranslationPanel: () => void;
  onSubtitleFilePicked: (file: File | undefined) => void;
  /** Reports rendered header height while sourceWebOpen is active so ReaderOriginalWebSurface sits flush below it. */
  onSourceHeaderHeightChange?: (heightPx: number) => void;
}

export const ReaderTopBar = React.memo(function ReaderTopBar({
  headerRef,
  pdfToggleRef,
  headerSubtitleInputRef,
  showHud,
  sourceWebOpen,
  macOverlayTitlebar,
  winCustomTitlebar,
  fullHeightComic,
  isDuoRightRail,
  bookId,
  bookTitle,
  bookFormat,
  readingSeconds,
  pdfOriginalOpen,
  openingPdfOriginal,
  canTranslateBook,
  hasOriginalPdfText,
  translationActive,
  translationRunning = false,
  hasMediaSubtitles,
  isDark,
  backLabel,
  backDesktopLabel,
  extraActions,
  onShowHud,
  onBack,
  onToggleTheme,
  onTogglePdfOriginal,
  onToggleTranslationPanel,
  onSubtitleFilePicked,
  onSourceHeaderHeightChange,
}: ReaderTopBarProps) {
  const liveReadingSeconds = useBookReadingSeconds(bookId, readingSeconds);
  const onSourceHeaderHeightChangeRef = useRef(onSourceHeaderHeightChange);
  onSourceHeaderHeightChangeRef.current = onSourceHeaderHeightChange;
  const visible = showHud || sourceWebOpen;
  const desktopOverlayTitlebar = macOverlayTitlebar || winCustomTitlebar;
  const showPdfToggle = bookFormat === 'pdf';
  const showTranslateToggle = canTranslateBook && (!pdfOriginalOpen || hasOriginalPdfText);

  useLayoutEffect(() => {
    if (!winCustomTitlebar) return;
    document.documentElement.dataset.winReaderBar = visible ? 'open' : 'hidden';
    return () => {
      delete document.documentElement.dataset.winReaderBar;
    };
  }, [visible, winCustomTitlebar]);

  useLayoutEffect(() => {
    if (!sourceWebOpen) {
      onSourceHeaderHeightChangeRef.current?.(0);
      return;
    }
    const el = headerRef.current;
    if (!el) return;
    let last = -1;
    const measure = () => {
      const next = Math.ceil(el.offsetHeight || el.getBoundingClientRect().height);
      if (next > 0 && next !== last) {
        last = next;
        onSourceHeaderHeightChangeRef.current?.(next);
      }
    };
    measure();
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [sourceWebOpen, headerRef]);

  return (
    <>
      {/* Top edge reveal + macOS/Windows drag strip when top bar is auto-hidden */}
      {!visible && !fullHeightComic && (
        <div
          data-tauri-drag-region={desktopOverlayTitlebar ? '' : undefined}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') onShowHud();
          }}
          onDoubleClick={onShowHud}
          onContextMenu={winCustomTitlebar ? (event) => event.preventDefault() : undefined}
          className={`absolute top-0 left-0 right-0 z-[var(--plip-z-sticky)] cursor-default ${
            winCustomTitlebar ? 'h-8' : 'h-7'
          }`}
        />
      )}

      {/* Immersive Auto-Hide Paper-Seamless Top Header */}
      <header
        ref={headerRef}
        data-tauri-drag-region="deep"
        onContextMenu={winCustomTitlebar ? (event) => event.preventDefault() : undefined}
        inert={!visible}
        aria-hidden={visible ? undefined : true}
        className={`plip-reader-chrome select-none absolute top-0 left-0 z-[var(--plip-z-hud)] bg-[var(--plip-paper)] shadow-[var(--plip-topbar-shadow)] ${
          isDuoRightRail
            ? 'right-[env(safe-area-inset-right,84px)] pt-1.5 pl-[max(10px,env(safe-area-inset-left,0px))] sm:pl-[max(20px,env(safe-area-inset-left,0px))]'
            : 'right-0 pt-[var(--plip-top-inset,env(safe-area-inset-top,0px))] plip-safe-x'
        } ${
          visible ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div
          className={`flex h-11 w-full items-center gap-2 sm:gap-3 ${
            macOverlayTitlebar
              ? 'pr-3.5 pl-[80px] sm:pr-5'
              : winCustomTitlebar
                ? 'px-3.5 sm:pl-5 sm:pr-[max(20px,calc(var(--plip-win-controls-w,0px)+10px))]'
                : 'px-3.5 sm:px-5'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 page-desktop:gap-3">
            <NavBackButton
              onClick={onBack}
              label={backLabel ?? translate('返回书架')}
              desktopLabel={backDesktopLabel ?? translate('书架')}
              size="compact"
              className={macOverlayTitlebar ? '!ml-0' : undefined}
            />
            <span className="min-w-0 truncate text-[13.5px] font-semibold leading-5 tracking-tight text-[var(--plip-ink)] sm:text-[14px]">
              {bookTitle}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1 text-xs text-[var(--plip-ink-muted)] sm:gap-1.5">
            {liveReadingSeconds >= 60 && (
              <span className="mr-1.5 hidden text-[11px] tabular-nums lg:inline">
                {translate('已读 {duration}', { duration: formatDuration(liveReadingSeconds) })}
              </span>
            )}
            {extraActions}
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onToggleTheme();
              }}
              title={isDark ? translate('切换日间模式') : translate('切换深色模式')}
              aria-label={isDark ? translate('切换日间模式') : translate('切换深色模式')}
              className="plip-nav-hit relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] active:scale-95 pointer-fine:md:hidden"
            >
              {isDark ? <Sun aria-hidden="true" className="size-[17px]" /> : <Moon aria-hidden="true" className="size-[17px]" />}
            </button>
            {showPdfToggle && (
              <button
                ref={pdfToggleRef}
                type="button"
                aria-label={translate(pdfOriginalOpen ? '切换到电子书' : '切换到 PDF 原文件')}
                disabled={openingPdfOriginal}
                aria-busy={openingPdfOriginal || undefined}
                onClick={() => {
                  triggerHaptic('selection');
                  onTogglePdfOriginal();
                }}
                className={`plip-nav-hit relative inline-flex h-8 page-desktop:h-[30px] shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-md)] px-3 page-desktop:px-2.5 text-[12.5px] page-desktop:text-xs font-medium transition ${
                  pdfOriginalOpen
                    ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)]'
                    : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]'
                }`}
              >
                {openingPdfOriginal ? (
                  <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                ) : pdfOriginalOpen ? (
                  translate('电子书')
                ) : (
                  'PDF'
                )}
              </button>
            )}
            {showTranslateToggle && (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onToggleTranslationPanel();
                }}
                title={translate(translationRunning ? '正在翻译，点击查看或停止' : '阅读翻译')}
                aria-label={translate(translationRunning ? '正在翻译，点击查看或停止' : '阅读翻译')}
                aria-pressed={translationActive}
                aria-busy={translationRunning || undefined}
                className="plip-press-control plip-nav-hit relative inline-flex h-8 page-desktop:h-[30px] shrink-0 cursor-pointer items-center gap-1.5 page-desktop:gap-1 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent-soft-solid)] px-3 page-desktop:px-2.5 text-[12.5px] page-desktop:text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]"
              >
                {translationRunning ? (
                  <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                ) : (
                  <Languages aria-hidden="true" className="size-3.5" />
                )}
                <span>{translate(translationRunning ? '翻译中' : '翻译')}</span>
              </button>
            )}
            {hasMediaSubtitles && (
              <input
                ref={headerSubtitleInputRef}
                type="file"
                accept=".srt,.vtt,.ass,.ssa,text/*"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  onSubtitleFilePicked(file);
                }}
              />
            )}
          </div>
        </div>
      </header>
    </>
  );
});
