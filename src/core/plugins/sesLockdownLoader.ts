let cachedSourcePromise: Promise<string | null> | null = null;

/**
 * Returns true when running in a Vite browser bundle outside App Store mode,
 * where the Agoric SES UMD bundle can be lazily loaded as raw text.
 *
 * Returns false in:
 * - `app-store` builds (`import.meta.env.MODE === 'app-store'`), allowing
 *   Vite/Rolldown to completely tree-shake `ses` (0 bytes in App Store builds).
 * - Node unit-test runs where `import.meta.env` is undefined and `?raw`
 *   queries are not handled by `scripts/ts-resolve-hook.mjs`.
 */
export function canAutoLoadSesLockdown(): boolean {
  if (typeof import.meta.env === 'undefined' || import.meta.env?.MODE === 'app-store') {
    return false;
  }
  return true;
}

/**
 * Lazily loads the minified Agoric SES UMD bundle (`lockdown.umd.min.js`) as raw
 * source text to prepend inside isolated plugin Web Workers.
 *
 * CRITICAL: Never execute `lockdown()` in the main UI/React/Node-host realm — this
 * loader ONLY returns source text for injection into dedicated plugin Workers.
 */
export async function loadSesLockdownSource(): Promise<string | null> {
  if (typeof import.meta.env === 'undefined' || import.meta.env?.MODE === 'app-store') {
    return null;
  }
  if (!cachedSourcePromise) {
    cachedSourcePromise = (async () => {
      try {
        // Relative path into `node_modules/ses/dist/` bypasses `ses`'s strict
        // package `exports` map in Vite 8 / Rolldown while emitting a separate
        // lazy raw chunk (completely tree-shaken in `--mode app-store`).
        const mod = await import('../../../node_modules/ses/dist/lockdown.umd.min.js?raw');
        const source = typeof mod.default === 'string' ? mod.default : null;
        if (source && source.length > 0) return source;
        cachedSourcePromise = null;
        return null;
      } catch {
        cachedSourcePromise = null;
        return null;
      }
    })();
  }
  return cachedSourcePromise;
}
