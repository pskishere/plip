// z-library search ships in the native apps; the web reader excludes it entirely.
export const IS_WEB_PLATFORM = typeof window !== 'undefined'
  && !('__TAURI_INTERNALS__' in window);

export const ZLIBRARY_ENABLED = import.meta.env.MODE !== 'app-store' && !IS_WEB_PLATFORM;
