import React, { type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { formatDuration } from '../../lib/utils';
import { ChevronLeft, LoaderCircle, Type } from '../icons/IconfontIcons';
import type { BookFormat } from '../../types/book';

export interface ReaderTopBarProps {
  headerRef: RefObject<HTMLElement | null>;
  pdfToggleRef: RefObject<HTMLButtonElement | null>;
  headerSubtitleInputRef: RefObject<HTMLInputElement | null>;
  showHud: boolean;
  sourceWebOpen: boolean;
  macOverlayTitlebar: boolean;
  fullHeightComic: boolean;
  isDuoRightRail: boolean;
  bookTitle: string;
  bookFormat: BookFormat;
  readingSeconds: number;
  currentChapterTitle?: string;
  pdfOriginalOpen: boolean;
  openingPdfOriginal: boolean;
  canTranslateBook: boolean;
  hasOriginalPdfText: boolean;
  translationActive: boolean;
  hasMediaSubtitles: boolean;
  onShowHud: () => void;
  onBack: () => void;
  onTogglePdfOriginal: () => void;
  onToggleTranslationPanel: () => void;
  onSubtitleFilePicked: (file: File | undefined) => void;
}

export const ReaderTopBar = React.memo(function ReaderTopBar({
  headerRef,
  pdfToggleRef,
  headerSubtitleInputRef,
  showHud,
  sourceWebOpen,
  macOverlayTitlebar,
  fullHeightComic,
  isDuoRightRail,
  bookTitle,
  bookFormat,
  readingSeconds,
  currentChapterTitle,
  pdfOriginalOpen,
  openingPdfOriginal,
  canTranslateBook,
  hasOriginalPdfText,
  translationActive,
  hasMediaSubtitles,
  onShowHud,
  onBack,
  onTogglePdfOriginal,
  onToggleTranslationPanel,
  onSubtitleFilePicked,
}: ReaderTopBarProps) {
  const visible = showHud || sourceWebOpen;

  return (
    <>
      {/* Subtle macOS Drag Strip even when HUD is hidden (so window is always draggable!) */}
      {!showHud && macOverlayTitlebar && !fullHeightComic && (
        <div
          data-tauri-drag-region
          onDoubleClick={onShowHud}
          className="absolute top-0 left-0 right-0 z-20 h-7 cursor-default"
        />
      )}

      {/* Immersive Auto-Hide Top Header (iOS Liquid-Glass Blur + Safe-Area Seamless) */}
      <header
        ref={headerRef}
        data-tauri-drag-region
        inert={!visible}
        aria-hidden={visible ? undefined : true}
        className={`plip-reader-chrome absolute top-0 left-0 z-30 bg-[var(--plip-paper)] ${
          isDuoRightRail
            ? 'right-[env(safe-area-inset-right,84px)] pt-1.5 pl-[max(10px,env(safe-area-inset-left,0px))] sm:pl-[max(20px,env(safe-area-inset-left,0px))]'
            : 'right-0 pt-[var(--plip-top-inset,env(safe-area-inset-top,0px))] plip-safe-x'
        } ${
          visible ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div
          data-tauri-drag-region
          className={`flex h-11 w-full items-center gap-2 px-2.5 sm:gap-3 sm:px-5 ${
            macOverlayTitlebar ? 'pointer-fine:h-11 pointer-fine:pl-20' : ''
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
            <button
              onClick={() => {
                triggerHaptic('light');
                onBack();
              }}
              title={translate('返回书架')}
              aria-label={translate('返回书架')}
              className="-ml-1.5 inline-flex h-10 min-w-10 shrink-0 cursor-pointer items-center justify-center gap-0.5 rounded-lg px-2 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:ml-0 sm:h-8 sm:min-w-0 sm:px-2"
            >
              <ChevronLeft aria-hidden="true" className="size-4.5 sm:size-4" />
              <span className="hidden sm:inline">{translate('书架')}</span>
            </button>
            <div className="hidden h-4 w-px shrink-0 bg-[var(--plip-border)] sm:block" />
            <div className="flex min-w-0 flex-col justify-center gap-0.5">
              <span className="truncate text-[13px] font-semibold leading-[1.15] tracking-tight text-[var(--plip-ink)] sm:text-[13.5px]">
                {bookTitle}
              </span>
              {currentChapterTitle && currentChapterTitle.trim() !== bookTitle.trim() && (
                <span className="truncate text-[11px] leading-[1.15] text-[var(--plip-ink-muted)]">
                  {currentChapterTitle}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1 text-xs text-[var(--plip-ink-muted)] sm:gap-1.5">
            {readingSeconds >= 60 && (
              <span className="mr-1.5 hidden text-[11px] tabular-nums lg:inline">
                {translate('已读 {duration}', { duration: formatDuration(readingSeconds) })}
              </span>
            )}
            {bookFormat === 'pdf' && (
              <button
                ref={pdfToggleRef}
                type="button"
                aria-label={translate(pdfOriginalOpen ? '切换到电子书' : '切换到 PDF 原文件')}
                disabled={openingPdfOriginal}
                aria-busy={openingPdfOriginal || undefined}
                onClick={onTogglePdfOriginal}
                className={`inline-flex h-8 page-desktop:h-6 shrink-0 cursor-pointer items-center rounded-md border px-2 page-desktop:px-1.5 text-xs page-desktop:text-[11px] font-medium transition ${
                  pdfOriginalOpen
                    ? 'border-transparent bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'border-[var(--plip-border)]/70 bg-[var(--plip-surface)]/60 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                }`}
              >
                {openingPdfOriginal ? (
                  <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" />
                ) : pdfOriginalOpen ? (
                  translate('电子书')
                ) : (
                  'PDF'
                )}
              </button>
            )}
            {canTranslateBook && (!pdfOriginalOpen || hasOriginalPdfText) && (
              <button
                type="button"
                onClick={onToggleTranslationPanel}
                title={translate('阅读翻译')}
                aria-label={translate('阅读翻译')}
                aria-pressed={translationActive}
                className={`inline-flex h-8 page-desktop:h-6 shrink-0 cursor-pointer items-center gap-1 page-desktop:gap-0.5 rounded-md border px-2 page-desktop:px-1.5 text-xs page-desktop:text-[11px] font-medium transition ${
                  translationActive
                    ? 'border-transparent bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'border-[var(--plip-border)]/70 bg-[var(--plip-surface)]/60 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                }`}
              >
                <Type aria-hidden="true" className="size-3" />
                <span>{translate('翻译')}</span>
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
