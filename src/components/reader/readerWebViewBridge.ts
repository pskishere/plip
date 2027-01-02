import { isTauriApp } from '../../lib/native/tauriBridge';
import {
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
} from '../../lib/web/webNativeBridge';

export type WebReaderMode = 'reader' | 'source';

export function supportsNativeEmbeddedBrowser(): boolean {
  return isTauriApp();
}

export async function destroyEmbeddedReaderWebView(): Promise<void> {
  if (!supportsNativeEmbeddedBrowser()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('hide_reader_webview', { destroy: true });
  } catch {
    // ignore teardown errors
  }
}

export { setReaderWebViewDesktopUa, setReaderWebViewPicker };
