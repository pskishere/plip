/**
 * Lightweight runtime platform detection helpers.
 *
 * Kept in a zero-dependency leaf module so low-level bridges (`iosKeyboard`,
 * `micRecorder`, `tauriBridge`, etc.) can inspect the host environment without
 * introducing circular imports.
 */

export function isTauriApp(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function hasMacOverlayTitlebar(): boolean {
  return (
    isTauriApp()
    && typeof navigator !== 'undefined'
    && !isIosRuntime()
    && /Macintosh/i.test(navigator.userAgent)
  );
}

export function isWindowsRuntime(): boolean {
  return (
    isTauriApp()
    && typeof navigator !== 'undefined'
    && /\bWindows\b/i.test(navigator.userAgent)
  );
}

export function hasWindowsCustomTitlebar(): boolean {
  return isWindowsRuntime();
}

export function hasDesktopOverlayTitlebar(): boolean {
  return hasMacOverlayTitlebar() || hasWindowsCustomTitlebar();
}

/**
 * Whether the app runs on Android.
 *
 * The Android build ships none of the external binaries the desktop build
 * bundles, so the features that need them have to be handled apart.
 */
export function isAndroidRuntime(): boolean {
  return isTauriApp() && typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent);
}

/**
 * Whether the app runs on iOS.
 *
 * The iPhone build cannot lift a session out of a browser: Safari keeps its
 * cookies to itself and the app has no way of reading them. The session
 * comes from an exported cookies.txt instead.
 */
export function isIosRuntime(): boolean {
  if (!isTauriApp() || typeof navigator === 'undefined') return false;
  if (/\b(iPhone|iPad|iPod)\b/i.test(navigator.userAgent)) return true;
  // The iPad asks for the desktop site, so it answers as a Mac. The touch
  // points tell the two apart.
  return /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
}
