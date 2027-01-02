import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../native/tauriBridge';
import type {
  FetchedWebResource,
  LocalizedWebAsset,
  ReaderWebViewNavState,
  WebCaptureSnapshot,
} from './webTypes';

export interface ReaderWebBarConfig {
  visible: boolean;
  url: string;
  placeholder: string;
  loading: boolean;
  submitting: boolean;
  readerLabel: string;
  sourceLabel: string;
  reloadTooltip: string;
  externalTooltip: string;
  dismissTooltip: string;
  showExtract: boolean;
  extractLabel: string;
  extractTooltip: string;
  theme: 'light' | 'sepia' | 'dark';
  accentColor: string;
  topOffset: number;
  bannerPhase: 'idle' | 'waiting' | 'extracting' | 'manual_auth' | 'manual_timeout';
  bannerText: string;
  bannerDismissible: boolean;
}

export interface ReaderWebBarActionEvent {
  action: 'switch_reader' | 'navigate' | 'reload' | 'extract' | 'open_external' | 'dismiss_banner';
  url?: string;
}

export function canUseNativeWebView(): boolean {
  return isTauriApp();
}

/**
 * Platforms that render a native floating frosted URL pill directly above the
 * embedded child WebView (macOS AppKit NSVisualEffectView, iOS UIKit
 * UIVisualEffectView, Android translucent overlay pill).
 * Windows/Linux fall back to the HTML URL bar above the child WebView.
 */
export function supportsNativeReaderFloatingBar(): boolean {
  if (!isTauriApp() || typeof navigator === 'undefined') return false;
  if (isIosRuntime() || isAndroidRuntime()) return true;
  return /Macintosh/i.test(navigator.userAgent);
}

export async function syncReaderWebViewBar(config: ReaderWebBarConfig): Promise<boolean> {
  if (!supportsNativeReaderFloatingBar()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('sync_reader_webview_bar', { state: config });
    return true;
  } catch {
    return false;
  }
}

export function listenReaderWebBarAction(
  handler: (event: ReaderWebBarActionEvent) => void,
): () => void {
  if (!supportsNativeReaderFloatingBar()) return () => {};
  let active = true;
  let unlistenTauri: (() => void) | null = null;

  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<ReaderWebBarActionEvent>('reader-webview-bar-action', (event) => {
        if (!active || !event.payload?.action) return;
        handler(event.payload);
      }),
    )
    .then((unlisten) => {
      if (active) unlistenTauri = unlisten;
      else unlisten();
    })
    .catch(() => {});

  const onWindowEvent = (raw: Event) => {
    if (!active) return;
    const detail = (raw as CustomEvent<ReaderWebBarActionEvent | undefined>).detail;
    if (detail?.action) {
      handler(detail);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('plip-reader-bar-action', onWindowEvent);
  }

  return () => {
    active = false;
    unlistenTauri?.();
    if (typeof window !== 'undefined') {
      window.removeEventListener('plip-reader-bar-action', onWindowEvent);
    }
  };
}

export async function fetchWebPageResourceNative(
  url: string,
  signal?: AbortSignal,
): Promise<FetchedWebResource> {
  if (isTauriApp()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<FetchedWebResource>('fetch_webpage_resource', { url });
    } catch (err) {
      // Fallback for older binary where only fetch_webpage_html is registered.
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown command|not found/i.test(msg)) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const html = await invoke<string>('fetch_webpage_html', { url });
          return {
            url,
            status: 200,
            contentType: 'text/html',
            charset: 'UTF-8',
            html,
          };
        } catch {
          // fall through to web proxy
        }
      } else {
        throw err;
      }
    }
  }

  const response = await fetch(`./api/web-page?url=${encodeURIComponent(url)}`, {
    signal,
    headers: { 'X-Plip-Fetch': '1' },
  });
  if (!response.ok) {
    let detail = '';
    const ct = response.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      try {
        const body = await response.json() as { message?: unknown };
        if (typeof body?.message === 'string') {
          detail = body.message.trim();
        }
      } catch {
        // ignore malformed error JSON
      }
    }
    throw new Error(detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`);
  }
  const html = await response.text();
  return {
    url: response.headers.get('x-plip-final-url') || url,
    status: response.status,
    contentType: response.headers.get('x-plip-content-type') || 'text/html',
    charset: response.headers.get('x-plip-charset') || 'UTF-8',
    html,
  };
}

export async function scrapeWebPageViaWebView(
  url: string,
  desktopMode?: boolean,
): Promise<WebCaptureSnapshot | null> {
  if (!canUseNativeWebView()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<WebCaptureSnapshot>('scrape_webpage_webview', {
      url,
      desktopMode,
    });
    return result?.html ? result : null;
  } catch {
    return null;
  }
}

export async function captureLiveReaderWebView(options?: {
  expectedUrl?: string;
  allowCrossHost?: boolean;
  pickedSelector?: string;
}): Promise<WebCaptureSnapshot | null> {
  if (!canUseNativeWebView()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const captured = await invoke<WebCaptureSnapshot>('capture_reader_webview_html', {
      pickedSelector: options?.pickedSelector ?? null,
    });
    if (!captured?.html) return null;
    if (options?.expectedUrl && !options.allowCrossHost) {
      try {
        const expectedHost = new URL(options.expectedUrl).hostname.replace(/^www\./i, '').toLowerCase();
        const actualHost = new URL(captured.url).hostname.replace(/^www\./i, '').toLowerCase();
        if (expectedHost !== actualHost) return null;
      } catch {
        // ignore URL parse error
      }
    }
    return captured;
  } catch {
    return null;
  }
}

export async function localizeWebBookAssets(
  bookId: string,
  pageUrl: string,
  imageUrls: string[],
  useWebviewCookies = true,
): Promise<LocalizedWebAsset[]> {
  if (!isTauriApp() || imageUrls.length === 0) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<LocalizedWebAsset[]>('localize_web_book_assets', {
      bookId,
      pageUrl,
      imageUrls,
      useWebviewCookies,
    });
  } catch {
    return [];
  }
}

export async function getReaderWebViewNavState(): Promise<ReaderWebViewNavState | null> {
  if (!canUseNativeWebView()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<ReaderWebViewNavState>('reader_webview_nav_state');
  } catch {
    return null;
  }
}

export async function readerWebViewGoBack(): Promise<void> {
  if (!canUseNativeWebView()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('reader_webview_go_back');
}

export async function readerWebViewGoForward(): Promise<void> {
  if (!canUseNativeWebView()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('reader_webview_go_forward');
}

export async function setReaderWebViewDesktopUa(desktopMode: boolean): Promise<void> {
  if (!canUseNativeWebView()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('reader_webview_set_desktop_ua', { desktopMode });
}

export async function setReaderWebViewPicker(active: boolean): Promise<void> {
  if (!canUseNativeWebView()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('reader_webview_set_picker', { active });
}

export async function pauseReaderWebViewMedia(): Promise<void> {
  if (!canUseNativeWebView()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('pause_reader_webview_media');
  } catch {
    // Ignore when embedded browser is closed.
  }
}

export function listenReaderWebViewMediaPlay(handler: () => void): () => void {
  if (!canUseNativeWebView()) return () => {};
  let active = true;
  let unlistenTauri: (() => void) | null = null;

  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen('reader-webview-media-play', () => {
        if (active) handler();
      }),
    )
    .then((unlisten) => {
      if (active) unlistenTauri = unlisten;
      else unlisten();
    })
    .catch(() => {});

  const onWindowEvent = () => {
    if (active) handler();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('plip-reader-webview-media-play', onWindowEvent);
  }

  return () => {
    active = false;
    unlistenTauri?.();
    if (typeof window !== 'undefined') {
      window.removeEventListener('plip-reader-webview-media-play', onWindowEvent);
    }
  };
}
