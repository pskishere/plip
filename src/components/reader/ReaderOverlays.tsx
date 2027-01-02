import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { translate } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import { imageSrcToJpegDataUrl } from '../../lib/ai/imageCapture';
import {
  computePinchFocalOffset,
  computeSettleDuration,
  dampedRubberBand,
  smoothVelocity,
} from '../../lib/gesturePhysics';
import { DISMISS_DRAWER_EVENT, DRAWER_STATE_EVENT } from '../../hooks/useIosBackGesture';
import { triggerHaptic } from '../../lib/native/haptics';
import { isCoarsePointerMobile, isNativeMobileApp, mobileNativeShare } from '../../lib/native/mobileNative';
import { saveNativePngDataUrl } from '../../lib/native/tauriBridge';
import { saveComicArchivePage } from '../../lib/native/comicArchive';
import { readSafeAreaInsets } from '../../lib/foldable';
import type { BookMeta, InlineFootnote } from '../../types/book';
import { DrawerCloseButton } from '../common/Drawer';
import { ModalDialog } from '../common/ModalDialog';
import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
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
  const [chromeVisible, setChromeVisible] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const layoutMetricsRef = useRef<{
    stageWidth: number;
    stageHeight: number;
    stageCenterX: number;
    stageCenterY: number;
    imgWidth: number;
    imgHeight: number;
  } | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Live transform lives in a ref and paints directly to the GPU in rAF:
  // zero React re-renders per frame during pinch, pan, or swipe-to-dismiss.
  const liveRef = useRef({
    scale: 1,
    x: 0,
    y: 0,
    dismissY: 0,
    dragging: false,
    dismissing: false,
  });
  const rafRef = useRef(0);
  const singleTapTimerRef = useRef<number | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const gestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch' | 'dismiss';
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    startOffsetX: number;
    startOffsetY: number;
    startDist: number;
    startScale: number;
    startMidX: number;
    startMidY: number;
    lastTapAt: number;
    moved: boolean;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    lastY: 0,
    lastTime: 0,
    velocityY: 0,
    startOffsetX: 0,
    startOffsetY: 0,
    startDist: 0,
    startScale: 1,
    startMidX: 0,
    startMidY: 0,
    lastTapAt: 0,
    moved: false,
  });

  const measureLayoutMetrics = () => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img) {
      layoutMetricsRef.current = null;
      return null;
    }
    const rect = stage.getBoundingClientRect();
    const metrics = {
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      stageCenterX: rect.left + rect.width / 2,
      stageCenterY: rect.top + rect.height / 2,
      imgWidth: img.offsetWidth,
      imgHeight: img.offsetHeight,
    };
    layoutMetricsRef.current = metrics;
    return metrics;
  };

  const getPanBounds = (nextScale: number) => {
    if (nextScale <= 1) return { maxX: 0, maxY: 0 };
    const metrics = layoutMetricsRef.current ?? measureLayoutMetrics();
    if (!metrics) return { maxX: 0, maxY: 0 };
    const maxX = Math.max(0, (metrics.imgWidth * nextScale - metrics.stageWidth) / 2);
    const maxY = Math.max(0, (metrics.imgHeight * nextScale - metrics.stageHeight) / 2);
    return { maxX, maxY };
  };

  const clampPan = (x: number, y: number, nextScale: number, rubberBand = false) => {
    const { maxX, maxY } = getPanBounds(nextScale);
    const clampAxis = (val: number, limit: number) => {
      if (Math.abs(val) <= limit) return val;
      if (!rubberBand) return Math.sign(val) * limit;
      return Math.sign(val) * (limit + dampedRubberBand(Math.abs(val) - limit, 38, 125));
    };
    return { x: clampAxis(x, maxX), y: clampAxis(y, maxY) };
  };

  const paintLive = (animate = false, durationMs = 240) => {
    const backdrop = backdropRef.current;
    const img = imgRef.current;
    const { scale, x, y, dismissY, dismissing } = liveRef.current;
    if (!img) return;
    const absDismiss = Math.abs(dismissY);
    const dismissScale = scale <= 1.02 && absDismiss > 0
      ? Math.max(0.84, 1 - absDismiss / 920)
      : scale;
    const bgAlpha = dismissing ? 0 : Math.max(0.14, 1 - absDismiss / 360);
    const ease = dismissing ? 'cubic-bezier(0.22, 0.86, 0.24, 1)' : 'var(--plip-spring-screen)';

    if (backdrop) {
      backdrop.style.transition = animate ? `opacity ${Math.min(durationMs, 210)}ms ease-out` : 'none';
      backdrop.style.opacity = bgAlpha.toFixed(3);
    }

    img.style.animation = 'none';
    img.style.transition = animate
      ? `transform ${durationMs}ms ${ease}, opacity ${Math.min(durationMs, 190)}ms ease-out`
      : 'none';
    img.style.transform = `translate3d(${x.toFixed(1)}px, ${(y + dismissY).toFixed(1)}px, 0) scale(${(dismissing ? Math.max(0.8, dismissScale * 0.94) : dismissScale).toFixed(4)})`;
    img.style.opacity = dismissing ? '0' : '1';

    const hideChromeForDrag = dismissing || absDismiss > 10;
    const barOpacity = hideChromeForDrag ? '0' : '';
    if (topBarRef.current) topBarRef.current.style.opacity = barOpacity;
    if (bottomBarRef.current) bottomBarRef.current.style.opacity = barOpacity;
  };

  const schedulePaint = () => {
    if (!rafRef.current) {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = 0;
        paintLive(false);
      });
    }
  };

  const triggerDismiss = (direction: 1 | -1 = 1, velocityY = 0) => {
    const live = liveRef.current;
    if (live.dismissing) return;
    live.dismissing = true;
    live.dragging = false;
    const targetY = direction * Math.max(260, window.innerHeight * 0.56);
    const remaining = Math.max(0, Math.abs(targetY - live.dismissY));
    const duration = computeSettleDuration({
      remainingPx: remaining,
      velocityPxPerMs: Math.max(0, velocityY * direction),
      minMs: 235,
      maxMs: 360,
      baseSpeedPxPerMs: 0.85,
    });
    live.dismissY = targetY;
    paintLive(true, duration);
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      closeRef.current();
    }, duration);
  };

  useLayoutEffect(() => {
    const root = rootRef.current;
    window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
    const handleDismiss = () => triggerDismiss(1, 0);
    root?.addEventListener(DISMISS_DRAWER_EVENT, handleDismiss);
    return () => {
      root?.removeEventListener(DISMISS_DRAWER_EVENT, handleDismiss);
      window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') triggerDismiss(1, 0);
    };
    let resizeRaf = 0;
    const onViewportChange = () => {
      layoutMetricsRef.current = null;
      if (resizeRaf) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        measureLayoutMetrics();
      });
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('orientationchange', onViewportChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      if (singleTapTimerRef.current !== null) window.clearTimeout(singleTapTimerRef.current);
      if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    };
  }, []);

  return createPortal(
    <div
      ref={rootRef}
      data-app-drawer=""
      role="dialog"
      aria-modal="true"
      aria-label={caption || translate('插图预览')}
      className="plip-lightbox plip-lightbox-enter"
      style={{ backgroundColor: 'transparent' }}
      onTouchStart={(event) => {
        const live = liveRef.current;
        if (live.dismissing) return;
        // Cache stage & image geometry once at gesture start so touchmove never forces layout.
        measureLayoutMetrics();
        const g = gestureRef.current;
        g.moved = false;
        const now = performance.now();
        if (event.touches.length === 2) {
          if (singleTapTimerRef.current !== null) {
            window.clearTimeout(singleTapTimerRef.current);
            singleTapTimerRef.current = null;
          }
          const [a, b] = [event.touches[0], event.touches[1]];
          g.mode = 'pinch';
          g.startDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
          g.startScale = live.scale;
          g.startOffsetX = live.x;
          g.startOffsetY = live.y;
          g.startMidX = (a.clientX + b.clientX) / 2;
          g.startMidY = (a.clientY + b.clientY) / 2;
          live.dismissY = 0;
          live.dragging = true;
        } else if (event.touches.length === 1) {
          const t = event.touches[0];
          g.startX = t.clientX;
          g.startY = t.clientY;
          g.lastY = t.clientY;
          g.lastTime = now;
          g.velocityY = 0;
          g.startOffsetX = live.x;
          g.startOffsetY = live.y;
          g.mode = live.scale > 1.05 ? 'pan' : 'dismiss';
        }
      }}
      onTouchMove={(event) => {
        const live = liveRef.current;
        if (live.dismissing) return;
        const g = gestureRef.current;
        if (g.mode === 'pinch' && event.touches.length === 2) {
          g.moved = true;
          const [a, b] = [event.touches[0], event.touches[1]];
          const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
          const rawScale = g.startScale * (dist / g.startDist);
          const nextScale = rawScale < 1
            ? Math.max(0.84, 1 - dampedRubberBand(1 - rawScale, 0.16, 0.35))
            : Math.min(4.2, rawScale);
          const metrics = layoutMetricsRef.current ?? measureLayoutMetrics();
          const stageCenterX = metrics ? metrics.stageCenterX : window.innerWidth / 2;
          const stageCenterY = metrics ? metrics.stageCenterY : window.innerHeight / 2;
          const focal = computePinchFocalOffset({
            startOffsetX: g.startOffsetX,
            startOffsetY: g.startOffsetY,
            startScale: g.startScale,
            nextScale,
            startMidX: g.startMidX,
            startMidY: g.startMidY,
            currentMidX: (a.clientX + b.clientX) / 2,
            currentMidY: (a.clientY + b.clientY) / 2,
            stageCenterX,
            stageCenterY,
          });
          live.scale = nextScale;
          if (nextScale <= 1.02) {
            live.x = focal.x * 0.25;
            live.y = focal.y * 0.25;
          } else {
            const clamped = clampPan(focal.x, focal.y, nextScale, true);
            live.x = clamped.x;
            live.y = clamped.y;
          }
          schedulePaint();
          return;
        }
        if (event.touches.length !== 1 || g.mode === 'pinch') return;
        const t = event.touches[0];
        const now = performance.now();
        const dx = t.clientX - g.startX;
        const dy = t.clientY - g.startY;
        if (!g.moved && Math.hypot(dx, dy) > 6) {
          g.moved = true;
          live.dragging = true;
          if (singleTapTimerRef.current !== null) {
            window.clearTimeout(singleTapTimerRef.current);
            singleTapTimerRef.current = null;
          }
        }
        if (!g.moved) return;
        g.velocityY = smoothVelocity(g.velocityY, t.clientY - g.lastY, now - g.lastTime);
        g.lastY = t.clientY;
        g.lastTime = now;
        if (g.mode === 'pan') {
          const clamped = clampPan(g.startOffsetX + dx, g.startOffsetY + dy, live.scale, true);
          live.x = clamped.x;
          live.y = clamped.y;
        } else if (g.mode === 'dismiss') {
          live.dismissY = dy;
          live.x = dx * 0.35;
        }
        schedulePaint();
      }}
      onTouchEnd={(event) => {
        const live = liveRef.current;
        if (live.dismissing) return;
        const g = gestureRef.current;
        if (rafRef.current) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
          paintLive(false);
        }
        if (event.touches.length === 1 && g.mode === 'pinch') {
          // Smooth handoff when lifting one finger after pinch
          const t = event.touches[0];
          g.mode = live.scale > 1.05 ? 'pan' : 'none';
          g.startX = t.clientX;
          g.startY = t.clientY;
          g.startOffsetX = live.x;
          g.startOffsetY = live.y;
          return;
        }
        if (event.touches.length > 0) return;
        live.dragging = false;
        if (!g.moved) {
          const now = performance.now();
          const tap = event.changedTouches[0];
          if (now - g.lastTapAt < 250) {
            g.lastTapAt = 0;
            if (singleTapTimerRef.current !== null) {
              window.clearTimeout(singleTapTimerRef.current);
              singleTapTimerRef.current = null;
            }
            triggerHaptic('selection');
            if (live.scale > 1.1) {
              live.scale = 1;
              live.x = 0;
              live.y = 0;
            } else {
              const targetScale = 2.4;
              const metrics = layoutMetricsRef.current ?? measureLayoutMetrics();
              if (metrics && tap) {
                const nextOffset = clampPan(
                  (metrics.stageCenterX - tap.clientX) * (targetScale - 1),
                  (metrics.stageCenterY - tap.clientY) * (targetScale - 1),
                  targetScale,
                );
                live.x = nextOffset.x;
                live.y = nextOffset.y;
              }
              live.scale = targetScale;
            }
            paintLive(true, 390);
          } else {
            g.lastTapAt = now;
            singleTapTimerRef.current = window.setTimeout(() => {
              singleTapTimerRef.current = null;
              setChromeVisible((visible) => !visible);
            }, 230);
          }
          g.mode = 'none';
          return;
        }
        if (g.mode === 'dismiss') {
          const absDismiss = Math.abs(live.dismissY);
          const dir: 1 | -1 = live.dismissY >= 0 ? 1 : -1;
          const directedVel = g.velocityY * dir;
          const shouldDismiss =
            directedVel >= -0.1 &&
            (absDismiss >= 100 || (absDismiss >= 28 && directedVel >= 0.38));
          if (shouldDismiss) {
            triggerHaptic('light');
            triggerDismiss(dir, g.velocityY);
            g.mode = 'none';
            return;
          }
          live.dismissY = 0;
          live.x = 0;
          paintLive(true, 360);
          g.mode = 'none';
          return;
        }
        if (live.scale < 1.05) {
          live.scale = 1;
          live.x = 0;
          live.y = 0;
        } else {
          if (live.scale > 4) live.scale = 4;
          const clamped = clampPan(live.x, live.y, live.scale);
          live.x = clamped.x;
          live.y = clamped.y;
        }
        paintLive(true, 360);
        g.mode = 'none';
      }}
      onTouchCancel={() => {
        const live = liveRef.current;
        live.dragging = false;
        live.dismissY = 0;
        if (live.scale < 1.05) {
          live.scale = 1;
          live.x = 0;
          live.y = 0;
        } else {
          const clamped = clampPan(live.x, live.y, live.scale);
          live.x = clamped.x;
          live.y = clamped.y;
        }
        paintLive(true, 350);
        gestureRef.current.mode = 'none';
      }}
    >
      {/* GPU-composited backdrop animated via opacity instead of backgroundColor */}
      <div
        ref={backdropRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-black will-change-[opacity]"
      />

      {/* Top translucent bar */}
      <div
        ref={topBarRef}
        className={`pointer-events-auto absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-3 bg-gradient-to-b from-black/75 to-transparent px-4 pt-[max(14px,var(--plip-top-inset,env(safe-area-inset-top,0px)),calc(var(--plip-win-titlebar-h,0px)+8px))] pb-4 transition-opacity duration-300 ease-out ${
          chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onTouchStart={(e) => e.stopPropagation()}
      >
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-white/95">
          {caption || bookTitle}
        </h2>
        <button
          type="button"
          onClick={() => triggerDismiss(1, 0)}
          aria-label={translate('关闭')}
          className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full bg-[var(--plip-popover-bg)] text-[var(--plip-popover-text)] transition hover:opacity-90 active:opacity-80"
        >
          <X aria-hidden="true" />
        </button>
      </div>

      {/* Image stage */}
      <div ref={stageRef} className="relative z-[1] flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2">
        <img
          ref={imgRef}
          src={src}
          alt={caption || translate('书中插图')}
          decoding="async"
          onLoad={() => {
            measureLayoutMetrics();
          }}
          className="plip-lightbox-img-enter max-h-full max-w-full select-none object-contain will-change-transform"
        />
      </div>

      {/* Bottom floating actions */}
      <div
        ref={bottomBarRef}
        className={`pointer-events-auto absolute inset-x-0 bottom-0 z-10 flex items-center justify-center gap-2.5 bg-gradient-to-t from-black/80 to-transparent px-4 pt-6 pb-[max(18px,var(--plip-safe-bottom))] transition-opacity duration-300 ease-out ${
          chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onTouchStart={(e) => e.stopPropagation()}
      >
        {canAskAi && (
          <button
            type="button"
            onClick={onAskAi}
            className="flex h-10 items-center gap-1.5 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent)] px-4 text-xs font-medium text-[var(--plip-on-accent)] active:opacity-85 cursor-pointer"
          >
            <Sparkles className="size-4" />
            <span>{translate('识图解读')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onShare}
          className="flex h-10 items-center gap-1.5 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-popover-bg)] px-4 text-xs font-medium text-[var(--plip-popover-text)] transition hover:opacity-90 active:opacity-80 cursor-pointer"
        >
          <ExternalLink className="size-4" />
          <span>{translate('分享')}</span>
        </button>
        <button
          type="button"
          onClick={onSave}
          className="flex h-10 items-center gap-1.5 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-popover-bg)] px-4 text-xs font-medium text-[var(--plip-popover-text)] transition hover:opacity-90 active:opacity-80 cursor-pointer"
        >
          <Download className="size-4" />
          <span>{translate('保存原图')}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

export const ReaderOverlays = React.memo(function ReaderOverlays({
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
  const footnoteRef = useRef<HTMLDivElement>(null);
  const previewSrc = previewImage ? resolveBookAssetUrl(previewImage.src, assetRevision) : '';
  const useMobileLightbox = Boolean(previewImage) && isCoarsePointerMobile() && typeof window !== 'undefined' && window.innerWidth < 640;

  useOutsideDismiss({
    open: Boolean(activeFootnote),
    onDismiss: onCloseFootnote,
    isInside: (target) =>
      Boolean(
        footnoteRef.current?.contains(target) ||
        (target instanceof Element && target.closest('.plip-footnote-btn')),
      ),
  });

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
          const maxCap = Math.min(Math.round(window.innerHeight * 0.45), 280);
          const spaceBelow = window.innerHeight - safe.bottom - activeFootnote.rect.bottom - 16;
          const spaceAbove = activeFootnote.rect.top - safe.top - 16;
          const placeAbove = spaceBelow < Math.min(maxCap, 160) && spaceAbove > spaceBelow;
          const verticalPos = placeAbove
            ? {
                bottom: `${Math.max(safe.bottom + 12, window.innerHeight - activeFootnote.rect.top + 8)}px`,
                maxHeight: `${Math.max(100, Math.min(maxCap, spaceAbove))}px`,
              }
            : {
                top: `${Math.max(safe.top + 12, Math.min(window.innerHeight - safe.bottom - 112, activeFootnote.rect.bottom + 8))}px`,
                maxHeight: `${Math.max(100, Math.min(maxCap, spaceBelow))}px`,
              };
          return (
            <div
              ref={footnoteRef}
              role="dialog"
              aria-label={`${translate('注释 ·')} ${activeFootnote.note.label}`}
              onClick={(e) => e.stopPropagation()}
              style={{
                width: `${popW}px`,
                left: `${Math.max(minLeft, Math.min(maxLeft, activeFootnote.rect.left - 80))}px`,
                ...verticalPos,
              }}
              className="fixed z-[var(--plip-z-popover)] max-h-[min(45dvh,280px)] overflow-y-auto overscroll-contain rounded-2xl bg-[var(--plip-surface)] p-4 shadow-[var(--plip-toolbar-shadow)] text-xs"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--plip-accent)]">
                  {translate('注释 ·')} {activeFootnote.note.label}
                </span>
                <button
                  type="button"
                  aria-label={translate('关闭')}
                  onClick={onCloseFootnote}
                  className="plip-close-button grid shrink-0 place-items-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  <X aria-hidden="true" />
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
            <ModalDialog label={translate('插图预览')} width="max-w-[min(88vw,920px)]" onClose={onClosePreviewImage}>
              <div className="flex shrink-0 items-center gap-1.5 px-4 py-3 sm:px-5">
                <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold" title={previewImage.caption}>
                  {previewImage.caption || translate('插图预览')}
                </h2>
                {!book.isPrivate && onOpenAgentDrawer && (
                  <button
                    type="button"
                    onClick={handleAskAi}
                    data-variant="soft"
                    data-size="sm"
                    className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                  >
                    <Sparkles className="size-3.5" />
                    {translate('识图解读')}
                  </button>
                )}
                {isNativeMobileApp() && (
                  <button
                    type="button"
                    onClick={handleShare}
                    data-variant="secondary"
                    data-size="sm"
                    className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                  >
                    <ExternalLink className="size-3.5" />
                    {translate('分享')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSave}
                  data-variant="secondary"
                  data-size="sm"
                  className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                >
                  <Download className="size-3.5" />
                  {translate('保存原图')}
                </button>
                <DrawerCloseButton onClose={onClosePreviewImage} />
              </div>
              <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--plip-surface-muted)] p-3 sm:p-5">
                <img src={previewSrc} alt={previewImage.caption || translate('书中插图')} decoding="async" className="mx-auto h-auto max-w-full rounded-lg" />
              </div>
            </ModalDialog>
          )}
        </MotionPresence>
      )}
    </>
  );
});
