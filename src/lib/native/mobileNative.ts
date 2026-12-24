import { invoke } from '@tauri-apps/api/core';
import { isAndroidRuntime, isIosRuntime, setIosReaderSelection } from './tauriBridge';

export interface AndroidMobileNativeApi {
  haptic?: (kind: string) => void;
  appReady?: () => void;
  setBackEnabled?: (enabled: boolean) => void;
  setReaderSelection?: (active: boolean) => void;
  setBrightness?: (value: number) => void;
  setKeepScreenOn?: (enabled: boolean) => void;
  setStatusBarHidden?: (hidden: boolean) => void;
  setVolumePageTurn?: (enabled: boolean) => void;
  share?: (title: string, text: string, dataUrl: string, fileName: string) => boolean;
}

function getAndroidBridge(): AndroidMobileNativeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { __plipMobileNative?: AndroidMobileNativeApi }).__plipMobileNative;
}

export function isNativeMobileApp(): boolean {
  return isIosRuntime() || isAndroidRuntime();
}

export function isCoarsePointerMobile(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 639px)').matches;
  } catch {
    return false;
  }
}

let appReadyNotified = false;

export function notifyMobileAppReady(): void {
  if (appReadyNotified || typeof window === 'undefined') return;
  appReadyNotified = true;
  const android = getAndroidBridge();
  if (android?.appReady) {
    try {
      android.appReady();
    } catch {
      // ignore
    }
    return;
  }
  if (isIosRuntime()) {
    void invoke('mobile_app_ready').catch(() => {});
  }
}

export function setAndroidBackEnabled(enabled: boolean): void {
  const android = getAndroidBridge();
  if (!android?.setBackEnabled) return;
  try {
    android.setBackEnabled(enabled);
  } catch {
    // ignore
  }
}

export function setMobileReaderSelection(active: boolean): void {
  if (isIosRuntime()) {
    setIosReaderSelection(active);
    return;
  }
  const android = getAndroidBridge();
  if (android?.setReaderSelection) {
    try {
      android.setReaderSelection(active);
    } catch {
      // ignore
    }
  }
}

export function setMobileBrightness(value: number | null): void {
  const android = getAndroidBridge();
  if (android?.setBrightness) {
    try {
      android.setBrightness(value === null ? -1 : value);
    } catch {
      // ignore
    }
    return;
  }
  if (isIosRuntime()) {
    void invoke('set_mobile_brightness', { value }).catch(() => {});
  }
}

export function setMobileKeepScreenOn(enabled: boolean): void {
  const android = getAndroidBridge();
  if (android?.setKeepScreenOn) {
    try {
      android.setKeepScreenOn(enabled);
    } catch {
      // ignore
    }
    return;
  }
  if (isIosRuntime()) {
    void invoke('set_mobile_keep_screen_on', { enabled }).catch(() => {});
  }
}

export function setMobileStatusBarHidden(hidden: boolean): void {
  const android = getAndroidBridge();
  if (android?.setStatusBarHidden) {
    try {
      android.setStatusBarHidden(hidden);
    } catch {
      // ignore
    }
    return;
  }
  if (isIosRuntime()) {
    void invoke('set_mobile_status_bar_hidden', { hidden }).catch(() => {});
  }
}

export function setMobileVolumePageTurn(enabled: boolean): void {
  const android = getAndroidBridge();
  if (android?.setVolumePageTurn) {
    try {
      android.setVolumePageTurn(enabled);
    } catch {
      // ignore
    }
    return;
  }
  if (isIosRuntime()) {
    void invoke('set_mobile_volume_page_turn', { enabled }).catch(() => {});
  }
}

export async function mobileNativeShare(payload: {
  title?: string;
  text?: string;
  dataUrl?: string;
  fileName?: string;
}): Promise<boolean> {
  const title = payload.title ?? '';
  const text = payload.text ?? '';
  const dataUrl = payload.dataUrl ?? '';
  const fileName = payload.fileName ?? '';

  const android = getAndroidBridge();
  if (android?.share) {
    try {
      return Boolean(android.share(title, text, dataUrl, fileName));
    } catch {
      return false;
    }
  }

  if (isIosRuntime()) {
    try {
      return await invoke<boolean>('mobile_native_share', {
        title: title || null,
        text: text || null,
        dataUrl: dataUrl || null,
        fileName: fileName || null,
      });
    } catch {
      return false;
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (text || title)) {
    try {
      await navigator.share({ title: title || undefined, text: text || undefined });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Smoothly scrolls the currently active top-level scroll container back to top.
 * Triggered on iOS status-bar tap and repeat-tapping the active bottom nav tab.
 */
export function scrollActiveViewToTop(): boolean {
  if (typeof document === 'undefined') return false;
  const openDrawer = Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]')).at(-1);
  const candidates: HTMLElement[] = [];
  if (openDrawer) {
    candidates.push(...Array.from(openDrawer.querySelectorAll<HTMLElement>('.overflow-y-auto, .overflow-auto')));
  } else {
    const collection = document.querySelector<HTMLElement>('.plip-collection-page:not([inert]) .overflow-y-auto');
    if (collection) candidates.push(collection);
    const activePage = document.querySelector<HTMLElement>('.plip-kept-page[data-active]');
    if (activePage) {
      candidates.push(...Array.from(activePage.querySelectorAll<HTMLElement>('.plip-content-scroll, .plip-agent-thread, .overflow-y-auto')));
    }
    const readerScroll = document.querySelector<HTMLElement>('.plip-reader-screen:not([inert]) .overflow-y-auto');
    if (readerScroll) candidates.unshift(readerScroll);
  }

  for (const el of candidates) {
    if (el.closest('[inert]') || el.getClientRects().length === 0) continue;
    if (el.scrollTop > 4) {
      el.scrollTo({ top: 0, behavior: 'smooth' });
      return true;
    }
  }
  return false;
}

export interface BookHeroOrigin {
  bookId: string;
  rect: DOMRect;
  coverSrc?: string;
  background?: string;
  capturedAt: number;
}

let pendingBookHero: BookHeroOrigin | null = null;

export function captureBookHeroOrigin(bookId: string, element: HTMLElement | null, coverSrc?: string): void {
  if (!element || typeof window === 'undefined') return;
  const cover = element.querySelector<HTMLElement>('.plip-book-cover') ?? element;
  const rect = cover.getBoundingClientRect();
  if (rect.width < 12 || rect.height < 12) return;
  const img = cover.querySelector<HTMLImageElement>('img');
  const style = window.getComputedStyle(cover);
  pendingBookHero = {
    bookId,
    rect,
    coverSrc: img?.currentSrc || coverSrc,
    background: style.background || style.backgroundColor,
    capturedAt: performance.now(),
  };
}

export function consumeBookHeroOrigin(bookId: string): BookHeroOrigin | null {
  const current = pendingBookHero;
  pendingBookHero = null;
  if (!current || current.bookId !== bookId) return null;
  if (performance.now() - current.capturedAt > 1200) return null;
  return current;
}
