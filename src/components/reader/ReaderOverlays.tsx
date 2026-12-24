import { useContext } from 'react';
import { translate } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import { imageSrcToJpegDataUrl } from '../../lib/ai/imageCapture';
import { saveNativePngDataUrl } from '../../lib/native/tauriBridge';
import { saveComicArchivePage } from '../../lib/native/comicArchive';
import { readSafeAreaInsets } from '../../lib/foldable';
import type { BookMeta, InlineFootnote } from '../../types/book';
import { Drawer, DrawerCloseButton } from '../common/Drawer';
import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { Download, Sparkles, X } from '../icons/IconfontIcons';

export interface ActiveFootnoteState {
  note: InlineFootnote;
  rect: DOMRect;
}

export interface PreviewImageState {
  src: string;
  caption?: string;
}

interface ReaderOverlaysProps {
  book: BookMeta;
  leavingScreen: boolean;
  activeFootnote: ActiveFootnoteState | null;
  previewImage: PreviewImageState | null;
  onCloseFootnote: () => void;
  onClosePreviewImage: () => void;
  onOpenAgentDrawer?: (payload: {
    bookId: string;
    imageDataUrl?: string;
    prompt: string;
    autoSend?: boolean;
  }) => void;
  onToast: (message: string) => void;
}

export function ReaderOverlays({
  book,
  leavingScreen,
  activeFootnote,
  previewImage,
  onCloseFootnote,
  onClosePreviewImage,
  onOpenAgentDrawer,
  onToast,
}: ReaderOverlaysProps) {
  const assetRevision = useContext(BookAssetRevisionContext);
  const previewSrc = previewImage ? resolveBookAssetUrl(previewImage.src, assetRevision) : '';
  return (
    <>
      {/* Inline footnote popover, constrained to the safe viewport */}
      <PopoverPresence>
        {activeFootnote && (() => {
          const safe = readSafeAreaInsets();
          const minLeft = safe.left + 12;
          const maxWidth = Math.max(180, window.innerWidth - safe.left - safe.right - 24);
          const popW = Math.min(320, maxWidth);
          const maxLeft = Math.max(minLeft, window.innerWidth - safe.right - popW - 12);
          return (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: `${popW}px`,
                left: `${Math.max(minLeft, Math.min(maxLeft, activeFootnote.rect.left - 80))}px`,
                top: `${
                  activeFootnote.rect.bottom + 140 > window.innerHeight - safe.bottom
                    ? Math.max(safe.top + 12, activeFootnote.rect.top - 130)
                    : activeFootnote.rect.bottom + 8
                }px`,
              }}
              className="fixed z-50 rounded-2xl bg-[var(--plip-surface)] p-4 shadow-2xl text-xs"
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-bold text-[var(--plip-accent)]">
                  {translate("注释 ·")} {activeFootnote.note.label}
                </span>
                <button
                  onClick={onCloseFootnote}
                  className="rounded-full p-0.5 text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="leading-relaxed text-[var(--plip-ink-soft)]">{activeFootnote.note.content}</p>
            </div>
          );
        })()}
      </PopoverPresence>

      <MotionPresence>
        {!leavingScreen && previewImage && (
          <Drawer label={translate("插图预览")} width="sm:max-w-[min(76vw,880px)]" onClose={onClosePreviewImage}>
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--plip-border)] px-4 py-3">
              <h2 className="min-w-0 flex-1 truncate text-sm font-bold" title={previewImage.caption}>
                {previewImage.caption || translate("插图预览")}
              </h2>
              {!book.isPrivate && onOpenAgentDrawer && (
                <button
                  type="button"
                  onClick={() => {
                    void imageSrcToJpegDataUrl(previewSrc)
                      .then((imageDataUrl) => {
                        onClosePreviewImage();
                        onOpenAgentDrawer({
                          bookId: book.id,
                          imageDataUrl,
                          prompt: translate("请结合当前章节，帮我解读这张图中的核心内容、图表或公式。"),
                          autoSend: true,
                        });
                      })
                      .catch(() => onToast(translate("读取图片失败")));
                  }}
                  className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                >
                  <Sparkles className="size-3.5" />
                  {translate("识图解读")}
                </button>
              )}
              <button
                onClick={() => {
                  const filename = translate("{title}-插图.png", { title: book.title });
                  void saveComicArchivePage(previewSrc, filename).then(async (result) => {
                    if (result === 'cancelled') return;
                    if (result === 'unhandled' && !await saveNativePngDataUrl(filename, previewSrc)) {
                      const a = document.createElement('a');
                      a.href = previewSrc;
                      a.download = filename;
                      a.click();
                    }
                    onToast(translate("已保存插图"));
                  }).catch(() => onToast(translate("插图保存失败")));
                }}
                className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
              >
                <Download className="size-3.5" />
                {translate("保存原图")}
              </button>
              <DrawerCloseButton onClose={onClosePreviewImage} />
            </div>
            <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--plip-surface-muted)] p-3 sm:p-5">
              <img src={previewSrc} alt={previewImage.caption || translate("书中插图")} decoding="async" className="mx-auto h-auto max-w-full rounded-lg" />
            </div>
          </Drawer>
        )}
      </MotionPresence>
    </>
  );
}
