import { useCallback, useEffect, useRef, useState } from 'react';
import { triggerHaptic } from '../../../lib/native/haptics';
import {
  isNativeMobileApp,
  setMobileBrightness,
  setMobileKeepScreenOn,
  setMobileStatusBarHidden,
  setMobileVolumePageTurn,
} from '../../../lib/native/mobileNative';
import type { BookFormat, ReaderSettings } from '../../../types/book';
import type { ActivePanel } from '../readerParts';

export interface UseReaderNativeMobileOptions {
  leavingScreen: boolean;
  bookFormat: BookFormat;
  settings: ReaderSettings;
  showHud: boolean;
  sourceWebOpen: boolean;
  activePanel: ActivePanel;
  allowEdgeBrightness: boolean;
  isAudioPlayingForThisBook: boolean;
  pdfOriginalOpen: boolean;
  turnPdfPage: (step: number) => void;
  nextPageOrChapter: () => void;
  prevPageOrChapter: () => void;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
}

export function useReaderNativeMobile({
  leavingScreen,
  bookFormat,
  settings,
  showHud,
  sourceWebOpen,
  activePanel,
  allowEdgeBrightness,
  isAudioPlayingForThisBook,
  pdfOriginalOpen,
  turnPdfPage,
  nextPageOrChapter,
  prevPageOrChapter,
  onUpdateSettings,
}: UseReaderNativeMobileOptions) {
  const nativeMobile = isNativeMobileApp();
  const brightnessOpacity = nativeMobile ? 0 : Math.max(0, Math.min(0.65, 1 - (settings.brightness ?? 1)));
  const [edgeBrightnessHud, setEdgeBrightnessHud] = useState<number | null>(null);
  const edgeBrightnessTimerRef = useRef<number | null>(null);
  const statusBarHiddenRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const edgeBrightnessDragRef = useRef<{
    active: boolean;
    startY: number;
    startX: number;
    startVal: number;
    lastVal: number;
    hitLimit: boolean;
    dragging: boolean;
  }>({
    active: false,
    startY: 0,
    startX: 0,
    startVal: 1,
    lastVal: 1,
    hitLimit: false,
    dragging: false,
  });

  // Sync real hardware screen brightness on native mobile and restore on leave or park.
  useEffect(() => {
    if (!nativeMobile) return;
    setMobileBrightness(leavingScreen ? null : (settings.brightness ?? 1));
  }, [nativeMobile, leavingScreen, settings.brightness]);

  useEffect(() => {
    if (!nativeMobile) return;
    return () => {
      setMobileBrightness(null);
    };
  }, [nativeMobile]);

  // Keep screen awake while actively reading, with a 5-minute idle safeguard.
  useEffect(() => {
    if (!nativeMobile || leavingScreen || !settings.keepScreenOn) {
      if (nativeMobile) setMobileKeepScreenOn(false);
      return;
    }
    let idleTimer: number | null = null;
    const arm = () => {
      setMobileKeepScreenOn(true);
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => setMobileKeepScreenOn(false), 5 * 60 * 1000);
    };
    arm();
    window.addEventListener('pointerdown', arm, { passive: true });
    window.addEventListener('touchstart', arm, { passive: true });
    return () => {
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      window.removeEventListener('pointerdown', arm);
      window.removeEventListener('touchstart', arm);
      setMobileKeepScreenOn(false);
    };
  }, [nativeMobile, leavingScreen, settings.keepScreenOn]);

  // Optionally hide the mobile OS status bar when reader HUD is collapsed.
  useEffect(() => {
    if (!nativeMobile) return;
    const hidden =
      Boolean(settings.hideStatusBar) && !leavingScreen && !showHud && !sourceWebOpen && activePanel === 'none';
    if (statusBarHiddenRef.current !== hidden) {
      statusBarHiddenRef.current = hidden;
      setMobileStatusBarHidden(hidden);
    }
  }, [nativeMobile, leavingScreen, settings.hideStatusBar, showHud, sourceWebOpen, activePanel]);

  useEffect(() => {
    if (!nativeMobile) return;
    return () => {
      if (statusBarHiddenRef.current) {
        statusBarHiddenRef.current = false;
        setMobileStatusBarHidden(false);
      }
    };
  }, [nativeMobile]);

  // Volume button page turn (automatically yielded when audiobook or video is active).
  const volumeTurnActive =
    nativeMobile &&
    !leavingScreen &&
    Boolean(settings.volumePageTurn) &&
    !isAudioPlayingForThisBook &&
    bookFormat !== 'video' &&
    activePanel === 'none';

  useEffect(() => {
    if (!nativeMobile) return;
    setMobileVolumePageTurn(volumeTurnActive);
    if (!volumeTurnActive) return;
    const onVolumeKey = (event: Event) => {
      const dir = (event as CustomEvent<{ direction?: 'prev' | 'next' }>).detail?.direction;
      if (dir !== 'prev' && dir !== 'next') return;
      triggerHaptic('light');
      if (pdfOriginalOpen) turnPdfPage(dir === 'next' ? 1 : -1);
      else if (dir === 'next') nextPageOrChapter();
      else prevPageOrChapter();
    };
    window.addEventListener('plip:volume-key', onVolumeKey);
    return () => {
      window.removeEventListener('plip:volume-key', onVolumeKey);
      setMobileVolumePageTurn(false);
    };
  }, [nativeMobile, volumeTurnActive, pdfOriginalOpen, turnPdfPage, nextPageOrChapter, prevPageOrChapter]);

  useEffect(() => () => {
    if (edgeBrightnessTimerRef.current !== null) window.clearTimeout(edgeBrightnessTimerRef.current);
  }, []);

  const handleSurfaceTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (!nativeMobile || !allowEdgeBrightness || event.touches.length !== 1 || activePanel !== 'none') return;
      const target = event.target;
      if (target instanceof Element && target.closest('button, a, input, select, textarea, nav, header, [role="dialog"]')) {
        return;
      }
      const touch = event.touches[0];
      // Safe strip inside left margin (16..42px) so iOS 14px back-edge is untouched.
      if (touch.clientX >= 16 && touch.clientX <= 42 && touch.clientY > 90 && touch.clientY < window.innerHeight - 100) {
        const currentBrightness = settings.brightness ?? 1;
        edgeBrightnessDragRef.current = {
          active: true,
          startX: touch.clientX,
          startY: touch.clientY,
          startVal: currentBrightness,
          lastVal: currentBrightness,
          hitLimit: false,
          dragging: false,
        };
      }
    },
    [activePanel, allowEdgeBrightness, nativeMobile, settings.brightness],
  );

  const handleSurfaceTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const drag = edgeBrightnessDragRef.current;
    if (!drag.active || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (!drag.dragging) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        drag.active = false;
        return;
      }
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        drag.dragging = true;
      } else {
        return;
      }
    }
    const delta = -dy / Math.max(220, window.innerHeight * 0.45);
    const next = Math.round(Math.max(0.05, Math.min(1, drag.startVal + delta)) * 100) / 100;
    if (next !== drag.lastVal) {
      drag.lastVal = next;
      const atLimit = next <= 0.05 || next >= 1;
      if (atLimit && !drag.hitLimit) {
        drag.hitLimit = true;
        triggerHaptic('selection');
      } else if (!atLimit) {
        drag.hitLimit = false;
      }
      // Drive native hardware brightness & HUD immediately during drag; persist once on release.
      setMobileBrightness(next);
      setEdgeBrightnessHud(next);
    }
    if (edgeBrightnessTimerRef.current !== null) window.clearTimeout(edgeBrightnessTimerRef.current);
    edgeBrightnessTimerRef.current = window.setTimeout(() => setEdgeBrightnessHud(null), 900);
  }, []);

  const commitEdgeBrightnessDrag = useCallback(() => {
    const drag = edgeBrightnessDragRef.current;
    const wasDragging = drag.dragging;
    const shouldPersist = wasDragging && drag.lastVal !== drag.startVal;
    const finalVal = drag.lastVal;
    drag.active = false;
    drag.dragging = false;
    drag.hitLimit = false;
    if (wasDragging) {
      suppressClickUntilRef.current = performance.now() + 260;
    }
    if (shouldPersist) {
      onUpdateSettings({ brightness: finalVal });
    }
  }, [onUpdateSettings]);

  const handleSurfaceClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (performance.now() < suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  return {
    brightnessOpacity,
    edgeBrightnessHud,
    handleSurfaceTouchStart,
    handleSurfaceTouchMove,
    commitEdgeBrightnessDrag,
    handleSurfaceClickCapture,
  };
}
