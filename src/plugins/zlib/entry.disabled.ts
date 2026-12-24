import type { ZlibPluginEntry } from './types';

/**
 * Disabled static entry used by app-store builds so Vite omits all Zlib views,
 * API helpers, route strings, and native command markers from the bundle.
 */
export const zlibPlugin: ZlibPluginEntry = {
  enabled: false,
  loginHash: '',
  isRoute: () => false,
  View: null,
  fallback: null,
  createImporter: null,
};
