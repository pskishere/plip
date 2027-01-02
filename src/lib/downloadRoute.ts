import { useSyncExternalStore } from 'react';
import { isTauriApp } from './native/tauriBridge';

export type DownloadRoute = 'auto' | 'cn' | 'official';
export type EffectiveDownloadRoute = 'cn' | 'official';

export interface RouteProbeSummary {
  configured: DownloadRoute;
  effective: EffectiveDownloadRoute;
  domesticMs: number | null;
  officialMs: number | null;
  mirrorManifestLoaded: boolean;
}

export interface ModelMirrorsManifest {
  schemaVersion: number;
  updatedAt?: string;
  modelscopeRepo?: string;
  assets: Record<string, string[]>;
  bergamotBases: string[];
  githubPrefixes: string[];
}

const ROUTE_STORAGE_KEY = 'plip.download-route.v1';
const MIRROR_CACHE_STORAGE_KEY = 'plip.model-mirrors-cache.v1';
const MIRROR_MANIFEST_URL = 'https://plip.ycheung.cn/api/model-mirrors.json';
const MANIFEST_TTL_MS = 15 * 60 * 1000;
const PROBE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3_500;

const listeners = new Set<() => void>();

export function isDownloadRoute(value: unknown): value is DownloadRoute {
  return value === 'auto' || value === 'cn' || value === 'official';
}

function readStoredRoute(): DownloadRoute {
  if (typeof window === 'undefined') return 'auto';
  try {
    const raw = window.localStorage.getItem(ROUTE_STORAGE_KEY);
    if (isDownloadRoute(raw)) return raw;
  } catch {
    // Ignore storage access errors in restricted WebViews.
  }
  return 'auto';
}

let currentRoute: DownloadRoute = readStoredRoute();
let nativeSynced = false;

function notify() {
  for (const listener of listeners) listener();
}

export function getDownloadRoute(): DownloadRoute {
  return currentRoute;
}

export function setDownloadRoute(next: DownloadRoute): void {
  if (!isDownloadRoute(next)) return;
  const changed = currentRoute !== next;
  currentRoute = next;
  invalidateDownloadRouteProbe();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ROUTE_STORAGE_KEY, next);
    } catch {
      // Keep in-memory setting if storage is unavailable.
    }
  }
  if (isTauriApp()) {
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_download_route', { route: next }))
      .catch(() => {});
  }
  if (changed) notify();
}

function syncNativeRouteOnce(): void {
  if (nativeSynced || !isTauriApp()) return;
  nativeSynced = true;
  void import('@tauri-apps/api/core')
    .then(async ({ invoke }) => {
      const stored = readStoredRoute();
      // If user already picked a non-default route in web storage, push it to Rust;
      // otherwise hydrate from Rust's persisted download-route.json.
      if (stored !== 'auto') {
        await invoke('set_download_route', { route: stored });
        return;
      }
      const nativeRoute = await invoke<string>('get_download_route');
      if (isDownloadRoute(nativeRoute) && nativeRoute !== currentRoute) {
        currentRoute = nativeRoute;
        try {
          window.localStorage.setItem(ROUTE_STORAGE_KEY, nativeRoute);
        } catch {
          // Ignore storage errors.
        }
        notify();
      }
    })
    .catch(() => {
      nativeSynced = false;
    });
}

function subscribe(listener: () => void): () => void {
  syncNativeRouteOnce();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDownloadRoute(): DownloadRoute {
  return useSyncExternalStore(subscribe, getDownloadRoute, () => 'auto');
}

let cachedManifest: { value: ModelMirrorsManifest; fetchedAt: number } | null = null;
let manifestInFlight: Promise<ModelMirrorsManifest> | null = null;

function emptyManifest(): ModelMirrorsManifest {
  return {
    schemaVersion: 1,
    assets: {},
    bergamotBases: [],
    githubPrefixes: [],
  };
}

function sanitizeManifest(raw: unknown): ModelMirrorsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyManifest();
  const obj = raw as Record<string, unknown>;
  const isSafeHttps = (value: unknown): value is string => {
    if (typeof value !== 'string') return false;
    try {
      const parsed = new URL(value.trim());
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  };
  const assets: Record<string, string[]> = {};
  if (obj.assets && typeof obj.assets === 'object' && !Array.isArray(obj.assets)) {
    for (const [id, list] of Object.entries(obj.assets as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const clean = list.filter(isSafeHttps).map(u => u.trim());
      if (clean.length > 0) assets[id] = clean;
    }
  }
  const bergamotBases = Array.isArray(obj.bergamotBases)
    ? obj.bergamotBases
      .filter(isSafeHttps)
      .map(u => {
        const trimmed = u.trim();
        return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
      })
    : [];
  const githubPrefixes = Array.isArray(obj.githubPrefixes)
    ? obj.githubPrefixes
      .filter(isSafeHttps)
      .map(u => {
        const trimmed = u.trim();
        return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
      })
    : [];
  return {
    schemaVersion: 1,
    ...(typeof obj.updatedAt === 'string' ? { updatedAt: obj.updatedAt } : {}),
    ...(typeof obj.modelscopeRepo === 'string' ? { modelscopeRepo: obj.modelscopeRepo } : {}),
    assets,
    bergamotBases,
    githubPrefixes,
  };
}

function readCachedManifestFromStorage(): ModelMirrorsManifest {
  if (typeof window === 'undefined') return emptyManifest();
  try {
    const raw = window.localStorage.getItem(MIRROR_CACHE_STORAGE_KEY);
    if (!raw) return emptyManifest();
    return sanitizeManifest(JSON.parse(raw));
  } catch {
    return emptyManifest();
  }
}

export async function fetchModelMirrorsManifest(force = false): Promise<ModelMirrorsManifest> {
  if (!force && cachedManifest && Date.now() - cachedManifest.fetchedAt < MANIFEST_TTL_MS) {
    return cachedManifest.value;
  }
  if (!force && manifestInFlight) return manifestInFlight;

  const url =
    typeof location !== 'undefined' && location.hostname === 'plip.ycheung.cn'
      ? '/api/model-mirrors.json'
      : MIRROR_MANIFEST_URL;

  const task = (async () => {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        cache: force ? 'no-cache' : 'default',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = sanitizeManifest(await response.json());
      cachedManifest = { value: parsed, fetchedAt: Date.now() };
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(MIRROR_CACHE_STORAGE_KEY, JSON.stringify(parsed));
        } catch {
          // Ignore storage quota errors.
        }
      }
      return parsed;
    } catch {
      const fallback = cachedManifest?.value ?? readCachedManifestFromStorage();
      cachedManifest = { value: fallback, fetchedAt: Date.now() };
      return fallback;
    } finally {
      globalThis.clearTimeout(timer);
      manifestInFlight = null;
    }
  })();

  manifestInFlight = task;
  return task;
}

let cachedProbe: { summary: RouteProbeSummary; probedAt: number } | null = null;
let probeInFlight: Promise<RouteProbeSummary> | null = null;

export function invalidateDownloadRouteProbe(): void {
  cachedProbe = null;
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    invalidateDownloadRouteProbe();
  });
}

async function probeUrlLatency(url: string): Promise<number | null> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok && response.status !== 206 && response.status !== 405) {
      return null;
    }
    return Math.max(1, Date.now() - started);
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function probeDownloadRoute(force = false): Promise<RouteProbeSummary> {
  syncNativeRouteOnce();
  if (!force && cachedProbe && Date.now() - cachedProbe.probedAt < PROBE_TTL_MS) {
    return {
      ...cachedProbe.summary,
      configured: currentRoute,
      effective: currentRoute === 'auto' ? cachedProbe.summary.effective : currentRoute,
    };
  }
  if (!force && probeInFlight) return probeInFlight;

  const task = (async (): Promise<RouteProbeSummary> => {
    try {
      if (isTauriApp()) {
        const { invoke } = await import('@tauri-apps/api/core');
        const native = await invoke<{
          configured: string;
          effective: string;
          domesticMs: number | null;
          officialMs: number | null;
          mirrorManifestLoaded: boolean;
        }>('probe_download_route');
        const summary: RouteProbeSummary = {
          configured: isDownloadRoute(native.configured) ? native.configured : currentRoute,
          effective: native.effective === 'official' ? 'official' : 'cn',
          domesticMs: typeof native.domesticMs === 'number' ? native.domesticMs : null,
          officialMs: typeof native.officialMs === 'number' ? native.officialMs : null,
          mirrorManifestLoaded: Boolean(native.mirrorManifestLoaded),
        };
        cachedProbe = { summary, probedAt: Date.now() };
        return summary;
      }

      const manifest = await fetchModelMirrorsManifest(force);
      const domesticProbeUrl =
        manifest.bergamotBases[0]
          ? `${manifest.bergamotBases[0]}db/models.json`
          : (typeof location !== 'undefined' && location.hostname === 'plip.ycheung.cn'
            ? '/api/model-mirrors.json'
            : MIRROR_MANIFEST_URL);
      const officialProbeUrl =
        'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/db/models.json';
      const [domesticMs, officialMs] = await Promise.all([
        probeUrlLatency(domesticProbeUrl),
        probeUrlLatency(officialProbeUrl),
      ]);
      const detected: EffectiveDownloadRoute =
        domesticMs !== null && (officialMs === null || domesticMs <= officialMs)
          ? 'cn'
          : officialMs !== null
            ? 'official'
            : 'cn';
      const summary: RouteProbeSummary = {
        configured: currentRoute,
        effective: currentRoute === 'auto' ? detected : currentRoute,
        domesticMs,
        officialMs,
        mirrorManifestLoaded: Object.keys(manifest.assets).length > 0 || manifest.bergamotBases.length > 0,
      };
      cachedProbe = { summary, probedAt: Date.now() };
      return summary;
    } catch {
      const fallback: RouteProbeSummary = {
        configured: currentRoute,
        effective: currentRoute === 'official' ? 'official' : 'cn',
        domesticMs: null,
        officialMs: null,
        mirrorManifestLoaded: false,
      };
      return fallback;
    } finally {
      probeInFlight = null;
    }
  })();

  probeInFlight = task;
  return task;
}

export async function resolveEffectiveDownloadRoute(
  options?: { forceProbe?: boolean },
): Promise<EffectiveDownloadRoute> {
  syncNativeRouteOnce();
  if (currentRoute === 'cn') return 'cn';
  if (currentRoute === 'official') return 'official';
  const summary = await probeDownloadRoute(Boolean(options?.forceProbe));
  return summary.effective;
}

export function isDomesticPreferredHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'plip.ycheung.cn'
      || host === 'modelscope.cn'
      || host.endsWith('.modelscope.cn')
      || host === 'hf-mirror.com'
      || host.endsWith('.hf-mirror.com');
  } catch {
    return false;
  }
}

export function orderByDownloadRoute<T>(
  items: readonly T[],
  isDomestic: (item: T) => boolean,
  effective: EffectiveDownloadRoute,
): T[] {
  const domestic: T[] = [];
  const other: T[] = [];
  for (const item of items) {
    if (isDomestic(item)) domestic.push(item);
    else other.push(item);
  }
  return effective === 'cn' ? [...domestic, ...other] : [...other, ...domestic];
}
