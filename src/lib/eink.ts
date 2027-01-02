import type { PageFlipStyle, ReaderSettings } from '../types/book';

declare const __PLIP_EINK_BUILD__: boolean | undefined;

/**
 * True when this bundle was compiled with `PLIP_EINK_BUILD=1` (e.g. the
 * lightweight Android E-Ink APK targeting devices such as iReader Neo2 Pro).
 */
export function isEinkBuild(): boolean {
  return typeof __PLIP_EINK_BUILD__ === 'boolean' && __PLIP_EINK_BUILD__;
}

/**
 * True when the document is currently rendering in E-Ink mode (`<html data-eink="on">`).
 */
export function isEinkModeActive(): boolean {
  if (typeof document === 'undefined') return isEinkBuild();
  return document.documentElement.dataset.eink === 'on';
}

/**
 * True whenever transitions, page-flip animations, and elastic drag effects
 * should be skipped — either because the OS requested reduced motion or
 * because E-Ink mode is active.
 */
export function isMotionReduced(): boolean {
  if (isEinkModeActive()) return true;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Builds the settings patch applied when toggling E-Ink mode on or off.
 * Turning it on switches to crisp, flicker-free defaults while preserving
 * user customization afterwards.
 */
export function buildEinkModePatch(
  enabled: boolean,
  current: Pick<ReaderSettings, 'pageFlipStyle' | 'paperTexture' | 'readingMode' | 'volumePageTurn'>,
  options?: { enableVolumeKeys?: boolean },
): Partial<ReaderSettings> {
  if (enabled) {
    return {
      einkMode: true,
      appAppearance: 'light',
      theme: 'light',
      customThemeId: undefined,
      paperTexture: false,
      pageFlipStyle: 'none',
      readingMode: current.readingMode === 'scroll' ? 'paged' : current.readingMode,
      ...(options?.enableVolumeKeys ? { volumePageTurn: true } : {}),
    };
  }
  const nextFlip: PageFlipStyle = current.pageFlipStyle === 'none' ? 'curl' : current.pageFlipStyle;
  return {
    einkMode: false,
    pageFlipStyle: nextFlip,
  };
}
