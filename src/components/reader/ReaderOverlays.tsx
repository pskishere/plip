import { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { translate } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import { imageSrcToJpegDataUrl } from '../../lib/ai/imageCapture';
import { triggerHaptic } from '../../lib/native/haptics';
import { isCoarsePointerMobile, isNativeMobileApp, mobileNativeShare } from '../../lib/native/mobileNative';
import { saveNativePngDataUrl } from '../../lib/native/tauriBridge';
import { saveComicArchivePage } from '../../lib/native/comicArchive';
import { readSafeAreaInsets } from '../../lib/foldable';
import type { BookMeta, InlineFootnote } from '../../types/book';
import { Drawer, DrawerCloseButton } from '../common/Drawer';
import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { Download, ExternalLink, Sparkles, X } from '../icons/IconfontIcons';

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

function MobileImageLightbox({
  src,
  caption,
  bookTitle,
  canAskAi,
  onAskAi,
  onSave,
  onShare,
  onClose,
}: {
  src: string;
  caption?: string;
  bookTitle: string;
  canAskAi: boolean;
  onAskAi: () => void;
  onSave: () => void;
  onShare: () => void;
  onClose: () => void;
}) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dismissY, setDismissY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const gestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch' | 'dismiss';
    startX: number;
    startY: number;
    startOffsetX: number;
    startOffsetY: number;
    startDist: number;
    startScale: number;
    lastTapAt: number;
    moved: boolean;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    startOffsetX: 0,
    startOffsetY: 0,
    startDist: 0,
    startScale: 1,
    lastTapAt: 0,
    moved: false,
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const bgOpacity = Math.max(0.25, 1 - Math.abs(dismissY) / 360);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={caption || translate('插图预览')}
      className="plip-lightbox"
      style={{ backgroundColor: `rgba(0, 0, 0, ${bgOpacity.toFixed(3)})` }}
      onTouchStart={(event) => {
        const g = gestureRef.current;
        g.moved = false;
        if (event.touches.length === 2) {
          const [a, b] = [event.touches[0], event.touches[1]];
          g.mode = 'pinch';
          g.startDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
          g.startScale = scale;
          setDragging(true);
        } else if (event.touches.length === 1) {
          const t = event.touches[0];
          g.startX = t.clientX;
          g.startY = t.clientY;
          g.startOffsetX = offset.x;
          g.startOffsetY = offset.y;
          g.mode = scale > 1.05 ? 'pan' : 'dismiss';
          setDragging(true);
        }
      }}
      onTouchMove={(event) => {
        const g = gestureRef.current;
        if (g.mode === 'pinch' && event.touches.length === 2) {
          g.moved = true;
          const [a, b] = [event.touches[0], event.touches[1]];
          const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
          const nextScale = Math.max(1, Math.min(4, g.startScale * (dist / g.startDist)));
          setScale(nextScale);
          if (nextScale <= 1.02) setOffset({ x: 0, y: 0 });
          return;
        }
        if (event.touches.length !== 1) return;
        const t = event.touches[0];
        const dx = t.clientX - g.startX;
        const dy = t.clientY - g.startY;
        if (Math.hypot(dx, dy) > 6) g.moved = true;
        if (g.mode === 'pan') {
          setOffset({ x: g.startOffsetX + dx, y: g.startOffsetY + dy });
        } else if (g.mode === 'dismiss' && dy > 0) {
          setDismissY(dy);
        }
      }}
      onTouchEnd={(event) => {
        const g = gestureRef.current;
        setDragging(false);
        if (event.touches.length > 0) return;
        if (!g.moved) {
          const now = performance.now();
          if (now - g.lastTapAt < 280) {
            g.lastTapAt = 0;
            triggerHaptic('selection');
            if (scale > 1.1) {
              setScale(1);
              setOffset({ x: 0, y: 0 });
            } else {
              setScale(2.4);
            }
          } else {
            g.lastTapAt = now;
            setChromeVisible((visible) => !visible);
          }
          g.mode = 'none';
          return;
        }
        if (g.mode === 'dismiss') {
          if (dismissY > 110) {
            triggerHaptic('light');
            onClose();
            return;
          }
          setDismissY(0);
        }
        if (scale < 1.05) {
          setScale(1);
          setOffset({ x: 0, y: 0 });
        }
        g.mode = 'none';
      }}
      onTouchCancel={() => {
        setDragging(false);
        setDismissY(0);
        gestureRef.current.mode = 'none';
      }}
    >
      {/* Top translucent bar */}
      <div
        className={`pointer-events-auto absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-3 bg-gradient-to-b from-black/75 to-transparent px-4 pt-[max(14px,var(--plip-top-inset,env(safe-area-inset-top,0px)))] pb-4 transition-opacity duration-200 ${
          chromeVisible && dismissY < 10 ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onTouchStart={(e) => e.stopPropagation()}
      >
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-white/95">
          {caption || bookTitle}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={translate('关闭')}
          className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/16 text-white backdrop-blur-md active:bg-white/28"
        >
          <X className="size-4.5" />
        </button>
      </div>

      {/* Image stage */}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2">
        <img
          src={src}
          alt={caption || translate('书中插图')}
          decoding="async"
          className="max-h-full max-w-full select-none object-contain"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y + dismissY}px, 0) scale(${scale})`,
            transition: dragging ? 'none' : 'transform 240ms var(--plip-spring-sheet)',
          }}
        />
      </div>

      {/* Bottom floating actions */}
      <div
        className={`pointer-events-auto absolute inset-x-0 bottom-0 z-10 flex items-center justify-center gap-2.5 bg-gradient-to-t from-black/80 to-transparent px-4 pt-6 pb-[max(18px,var(--plip-safe-bottom))] transition-opacity duration-200 ${
          chromeVisible && dismissY < 10 ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onTouchStart={(e) => e.stopPropagation()}
      >
        {canAskAi && (
          <button
            type="button"
            onClick={onAskAi}
            className="flex h-10 items-center gap-1.5 rounded-full bg-[var(--plip-accent)] px-4 text-xs font-semibold text-white active:opacity-85 cursor-pointer"
          >
            <Sparkles className="size-4" />
            <span>{translate('识图解读')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onShare}
          className="flex h-10 items-center gap-1.5 rounded-full bg-white/18 px-4 text-xs font-semibold text-white backdrop-blur-md active:bg-white/28 cursor-pointer"
        >
          <ExternalLink className="size-4" />
          <span>{translate('分享')}</span>
        </button>
        <button
          type="button"
          onClick={onSave}
          className="flex h-10 items-center gap-1.5 rounded-full bg-white/18 px-4 text-xs font-semibold text-white backdrop-blur-md active:bg-white/28 cursor-pointer"
        >
          <Download className="size-4" />
          <span>{translate('保存原图')}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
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
  const useMobileLightbox = Boolean(previewImage) && isCoarsePointerMobile() && typeof window !== 'undefined' && window.innerWidth < 640;

  const handleAskAi = () => {
    if (!onOpenAgentDrawer) return;
    void imageSrcToJpegDataUrl(previewSrc)
      .then((imageDataUrl) => {
        onClosePreviewImage();
        onOpenAgentDrawer({
          bookId: book.id,
          imageDataUrl,
          prompt: translate('请结合当前章节，帮我解读这张图中的核心内容、图表或公式。'),
          autoSend: true,
        });
      })
      .catch(() => onToast(translate('读取图片失败')));
  };

  const handleSave = () => {
    const filename = translate('{title}-插图.png', { title: book.title });
    void saveComicArchivePage(previewSrc, filename).then(async (result) => {
      if (result === 'cancelled') return;
      if (result === 'unhandled' && !await saveNativePngDataUrl(filename, previewSrc)) {
        const a = document.createElement('a');
        a.href = previewSrc;
        a.download = filename;
        a.click();
      }
      triggerHaptic('success');
      onToast(translate('已保存插图'));
    }).catch(() => onToast(translate('插图保存失败')));
  };

  const handleShare = () => {
    const filename = translate('{title}-插图.jpg', { title: book.title });
    void imageSrcToJpegDataUrl(previewSrc)
      .then((dataUrl) => mobileNativeShare({
        title: previewImage?.caption || book.title,
        dataUrl,
        fileName: filename,
      }))
      .then((shared) => {
        if (!shared) handleSave();
      })
      .catch(() => handleSave());
  };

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
                  {translate('注释 ·')} {activeFootnote.note.label}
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

      {!leavingScreen && previewImage && useMobileLightbox ? (
        <MobileImageLightbox
          src={previewSrc}
          caption={previewImage.caption}
          bookTitle={book.title}
          canAskAi={!book.isPrivate && Boolean(onOpenAgentDrawer)}
          onAskAi={handleAskAi}
          onSave={handleSave}
          onShare={handleShare}
          onClose={onClosePreviewImage}
        />
      ) : (
        <MotionPresence>
          {!leavingScreen && previewImage && (
            <Drawer label={translate('插图预览')} width="sm:max-w-[min(76vw,880px)]" onClose={onClosePreviewImage}>
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--plip-border)] px-4 py-3">
                <h2 className="min-w-0 flex-1 truncate text-sm font-bold" title={previewImage.caption}>
                  {previewImage.caption || translate('插图预览')}
                </h2>
                {!book.isPrivate && onOpenAgentDrawer && (
                  <button
                    type="button"
                    onClick={handleAskAi}
                    className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                  >
                    <Sparkles className="size-3.5" />
                    {translate('识图解读')}
                  </button>
                )}
                {isNativeMobileApp() && (
                  <button
                    type="button"
                    onClick={handleShare}
                    className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2 text-xs font-semibold text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <ExternalLink className="size-3.5" />
                    {translate('分享')}
                  </button>
                )}
                <button
                  onClick={handleSave}
                  className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  <Download className="size-3.5" />
                  {translate('保存原图')}
                </button>
                <DrawerCloseButton onClose={onClosePreviewImage} />
              </div>
              <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--plip-surface-muted)] p-3 sm:p-5">
                <img src={previewSrc} alt={previewImage.caption || translate('书中插图')} decoding="async" className="mx-auto h-auto max-w-full rounded-lg" />
              </div>
            </Drawer>
          )}
        </MotionPresence>
      )}
    </>
  );
}
