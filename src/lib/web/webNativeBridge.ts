import { isTauriApp } from '../native/tauriBridge';
import type {
  FetchedWebResource,
  LocalizedWebAsset,
  ReaderWebViewNavState,
  WebCaptureSnapshot,
} from './webTypes';

export function canUseNativeWebView(): boolean {
  return isTauriApp();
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

  const response = await fetch(`./api/web-page?url=${encodeURIComponent(url)}`, { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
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
