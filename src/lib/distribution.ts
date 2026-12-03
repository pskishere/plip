export const IS_WEB_PLATFORM = typeof window !== 'undefined'
  && !('__TAURI_INTERNALS__' in window);

export const ZLIBRARY_ENABLED = import.meta.env.MODE !== 'app-store';
