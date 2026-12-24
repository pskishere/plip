import { useCallback, useEffect, useState, type RefObject } from 'react';
import { translate } from '../../../lib/i18n';
import type { ReaderSettings } from '../../../types/book';

export interface UseAutoScrollOptions {
  isPaginatedMode: boolean;
  chapterIndex: number;
  totalChapters: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  comicViewportRef: RefObject<HTMLDivElement | null>;
  nextChapterElRef: RefObject<HTMLElement | null>;
  goToChapter: (nextIndex: number) => void;
  updateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  onToast: (message: string) => void;
}

const SPEED_TABLE = [28, 46, 68, 96, 132];

/**
 * Floating-point sub-pixel carry auto-scroll loop so speeds 1 & 2 glide
 * smoothly even on 120Hz ProMotion displays.
 */
export function useAutoScroll({
  isPaginatedMode,
  chapterIndex,
  totalChapters,
  scrollContainerRef,
  comicViewportRef,
  nextChapterElRef,
  goToChapter,
  updateReaderSettings,
  onToast,
}: UseAutoScrollOptions) {
  const [autoScrollActive, setAutoScrollActive] = useState(false);
  const [autoScrollPaused, setAutoScrollPaused] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(2);

  const toggleAutoScroll = useCallback(() => {
    if (isPaginatedMode) {
      updateReaderSettings({ readingMode: 'scroll' });
      setAutoScrollActive(true);
      setAutoScrollPaused(false);
      onToast(translate('已切换至滚动模式并开启自动阅读'));
    } else {
      setAutoScrollActive((v) => !v);
      setAutoScrollPaused(false);
    }
  }, [isPaginatedMode, onToast, updateReaderSettings]);

  useEffect(() => {
    if (!autoScrollActive || autoScrollPaused || isPaginatedMode) return;
    let rafId = 0;
    let lastTime = performance.now();
    let subPixelCarry = 0;
    const pixelsPerSec = SPEED_TABLE[Math.max(0, Math.min(4, autoScrollSpeed - 1))] ?? 46;
    const comicStrip = comicViewportRef.current?.querySelector<HTMLElement>('.plip-comic-strip');

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      const el = comicStrip ?? scrollContainerRef.current;
      if (el) {
        subPixelCarry += pixelsPerSec * dt;
        const step = Math.floor(subPixelCarry);
        if (step >= 1) {
          subPixelCarry -= step;
          el.scrollTop += step;
        }
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
          if (!comicStrip && chapterIndex < totalChapters - 1) {
            // Next chapter is normally already mounted below; fall back only if not yet loaded.
            if (!nextChapterElRef.current) goToChapter(chapterIndex + 1);
          } else {
            setAutoScrollActive(false);
            onToast(translate('已自动阅读至全书末尾'));
            return;
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    autoScrollActive,
    autoScrollPaused,
    autoScrollSpeed,
    isPaginatedMode,
    chapterIndex,
    totalChapters,
    comicViewportRef,
    scrollContainerRef,
    nextChapterElRef,
    goToChapter,
    onToast,
  ]);

  return {
    autoScrollActive,
    setAutoScrollActive,
    autoScrollPaused,
    setAutoScrollPaused,
    autoScrollSpeed,
    setAutoScrollSpeed,
    toggleAutoScroll,
  };
}
