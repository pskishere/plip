import { isTauriApp } from '../native/tauriBridge';

export const OFFICIAL_WEBSITE_URL = 'https://plip.ycheung.cn/';
export const OFFICIAL_WEBSITE_DISPLAY = 'plip.ycheung.cn';

export function isStandaloneWebApp(): boolean {
  if (typeof window === 'undefined' || isTauriApp()) return false;
  return (
    window.matchMedia?.('(display-mode: standalone)')?.matches === true ||
    window.matchMedia?.('(display-mode: window-controls-overlay)')?.matches === true ||
    (window.navigator as { standalone?: boolean }).standalone === true
  );
}

/**
 * Returns the href for opening the Plip official website:
 * - In Web mode hosted on plip.ycheung.cn or under `/app`, navigates to `/`
 *   on the same origin (works in both production and local preview).
 * - Everywhere else (native Tauri apps, dev servers on other paths), links to
 *   the public official website URL.
 */
export function getOfficialWebsiteHref(): string {
  if (
    typeof window !== 'undefined' &&
    !isTauriApp() &&
    (window.location.hostname === 'plip.ycheung.cn' || window.location.pathname.startsWith('/app'))
  ) {
    return '/';
  }
  return OFFICIAL_WEBSITE_URL;
}

/** Open an http(s) URL in the system browser (using Tauri's native opener on desktop/mobile). */
export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isTauriApp()) {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_external_url', { url: trimmed });
    return;
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}

/**
 * Click handler for `<a target="_blank">` links so external URLs open in the
 * system browser inside Tauri apps (where `open_js_links_on_click` is disabled).
 */
export function handleExternalLinkClick(
  event: { preventDefault: () => void },
  url: string,
): void {
  if (!isTauriApp()) return;
  event.preventDefault();
  void openExternalUrl(url).catch((err) => {
    console.warn('Could not open external URL', err);
  });
}
