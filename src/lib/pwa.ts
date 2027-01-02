import { isTauriApp } from './native/tauriBridge';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

export interface PwaLaunchFileHandle {
  kind?: string;
  name?: string;
  getFile?: () => Promise<File>;
}

export interface PwaLaunchParams {
  targetURL?: string;
  files?: ReadonlyArray<PwaLaunchFileHandle>;
}

interface LaunchQueueLike {
  setConsumer: (consumer: (params: PwaLaunchParams) => void) => void;
}

export type PwaUpdateStatus = 'idle' | 'checking' | 'current' | 'available' | 'applying' | 'failed';

export interface PwaRuntimeSnapshot {
  supported: boolean;
  isStandalone: boolean;
  windowControlsOverlay: boolean;
  installed: boolean;
  canInstall: boolean;
  iosInstallGuide: boolean;
  installing: boolean;
  installDismissed: boolean;
  swRegistered: boolean;
  offlineReady: boolean;
  updateAvailable: boolean;
  updateDismissed: boolean;
  updateStatus: PwaUpdateStatus;
  isOnline: boolean;
}

export const INSTALL_DISMISS_STORAGE_KEY = 'plip.pwa.install-dismissed-at';
export const INSTALL_DISMISS_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const VISIBILITY_CHECK_THROTTLE_MS = 10 * 60 * 1000;
const APPLY_UPDATE_TIMEOUT_MS = 6_000;
const DYNAMIC_IMPORT_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading (?:CSS )?chunk [\w-]+ failed|ChunkLoadError/i;

export function isDynamicImportError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'ChunkLoadError') {
    return true;
  }
  const message = error instanceof Error
    ? `${error.name}: ${error.message}`
    : typeof error === 'string'
      ? error
      : String(error);
  return DYNAMIC_IMPORT_ERROR_RE.test(message);
}

export function detectStandaloneMode(win?: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: boolean };
}): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return false;
  try {
    if (target.matchMedia?.('(display-mode: window-controls-overlay)').matches) return true;
    if (target.matchMedia?.('(display-mode: standalone)').matches) return true;
    if (target.matchMedia?.('(display-mode: minimal-ui)').matches) return true;
  } catch {
    // Ignore unsupported media queries.
  }
  return Boolean((target.navigator as { standalone?: boolean } | undefined)?.standalone);
}

export function detectWindowControlsOverlay(win?: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { windowControlsOverlay?: { visible?: boolean } };
}): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return false;
  const wco = (target.navigator as { windowControlsOverlay?: { visible?: boolean } } | undefined)
    ?.windowControlsOverlay;
  if (typeof wco?.visible === 'boolean') return wco.visible;
  try {
    return Boolean(target.matchMedia?.('(display-mode: window-controls-overlay)').matches);
  } catch {
    return false;
  }
}

export function detectIosInstallable(
  userAgent: string,
  maxTouchPoints: number,
  isStandalone: boolean,
): boolean {
  if (isStandalone || !userAgent) return false;
  const isIosUa = /iPad|iPhone|iPod/i.test(userAgent)
    || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
  return isIosUa;
}

export function isInstallDismissedAt(rawValue: string | null, now = Date.now()): boolean {
  if (!rawValue) return false;
  const timestamp = Number(rawValue);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
  return now - timestamp < INSTALL_DISMISS_TTL_MS;
}

export async function resolveLaunchFiles(params: PwaLaunchParams | null | undefined): Promise<File[]> {
  const handles = params?.files;
  if (!handles || handles.length === 0) return [];
  const files: File[] = [];
  for (const handle of handles) {
    if (!handle || typeof handle.getFile !== 'function') continue;
    try {
      const file = await handle.getFile();
      if (file) files.push(file);
    } catch {
      // Skip unreadable file handles.
    }
  }
  return files;
}

export function resolveLaunchHash(
  targetURL: string | undefined,
  currentOrigin: string,
  currentPathname: string,
): string | null {
  if (!targetURL) return null;
  try {
    const parsed = new URL(targetURL, `${currentOrigin}${currentPathname}`);
    if (parsed.origin !== currentOrigin) return null;
    const normalizedCurrent = currentPathname.endsWith('/index.html')
      ? currentPathname.slice(0, -'index.html'.length)
      : currentPathname;
    const normalizedTarget = parsed.pathname.endsWith('/index.html')
      ? parsed.pathname.slice(0, -'index.html'.length)
      : parsed.pathname;
    if (normalizedTarget !== normalizedCurrent) return null;
    return parsed.hash.startsWith('#/') ? parsed.hash : null;
  } catch {
    return null;
  }
}

export function parseCssColorToRgb(rawColor: string): [number, number, number] | null {
  const trimmed = rawColor.trim();
  if (!trimmed || trimmed === 'transparent') return null;

  const hex = trimmed.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
  const hexMatch = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (hexMatch) {
    const num = parseInt(hexMatch[1], 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+)%?)?\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined && Number(rgbMatch[4]) <= 0) return null;
    return [
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1])))),
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2])))),
      Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3])))),
    ];
  }

  const srgbMatch = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)%?)?\s*\)$/i.exec(trimmed);
  if (srgbMatch) {
    if (srgbMatch[4] !== undefined && Number(srgbMatch[4]) <= 0) return null;
    return [
      Math.max(0, Math.min(255, Math.round(Number(srgbMatch[1]) * 255))),
      Math.max(0, Math.min(255, Math.round(Number(srgbMatch[2]) * 255))),
      Math.max(0, Math.min(255, Math.round(Number(srgbMatch[3]) * 255))),
    ];
  }

  return null;
}

export function syncBrowserThemeColor(barColor: string, darkBars: boolean): void {
  if (typeof document === 'undefined' || !barColor) return;
  const root = document.documentElement;
  root.style.backgroundColor = barColor;
  root.style.colorScheme = darkBars ? 'dark' : 'light';
  if (document.body) {
    document.body.style.backgroundColor = barColor;
  }

  // Replacing <meta name="theme-color"> instead of mutating .content in place
  // ensures WebKit (iOS Safari / standalone PWAs) repaints the status bar immediately.
  const existing = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  const unchanged = existing.length === 1
    && !existing[0].media
    && existing[0].content.toLowerCase() === barColor.toLowerCase();
  if (!unchanged) {
    existing.forEach((el) => el.remove());
    const metaTheme = document.createElement('meta');
    metaTheme.name = 'theme-color';
    metaTheme.content = barColor;
    document.head.appendChild(metaTheme);
  }
}

function getServiceWorkerContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined') return null;
  try {
    return 'serviceWorker' in navigator ? navigator.serviceWorker : null;
  } catch {
    return null;
  }
}

function readInstallDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return isInstallDismissedAt(window.localStorage.getItem(INSTALL_DISMISS_STORAGE_KEY));
  } catch {
    return false;
  }
}

function writeInstallDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(INSTALL_DISMISS_STORAGE_KEY, String(Date.now()));
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

function clearInstallDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(INSTALL_DISMISS_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}

function isProdBuild(): boolean {
  return Boolean((import.meta as { env?: { PROD?: boolean } }).env?.PROD);
}

let snapshot: PwaRuntimeSnapshot = {
  supported: false,
  isStandalone: false,
  windowControlsOverlay: false,
  installed: false,
  canInstall: false,
  iosInstallGuide: false,
  installing: false,
  installDismissed: false,
  swRegistered: false,
  offlineReady: false,
  updateAvailable: false,
  updateDismissed: false,
  updateStatus: 'idle',
  isOnline: true,
};

let initialized = false;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;
let waitingWorker: ServiceWorker | null = null;
let reloadingForUpdate = false;
let applyUpdateTimer: number | null = null;
let activeUpdateCheck: Promise<'available' | 'current' | 'unavailable' | 'failed'> | null = null;
let persistenceRequested = false;
let lastUpdateCheckAt = 0;

const listeners = new Set<() => void>();
const launchFileListeners = new Set<(files: File[]) => void>();
const trackedInstallingWorkers = new WeakSet<ServiceWorker>();
let pendingLaunchFiles: File[] = [];

function clearApplyUpdateTimer(): void {
  if (applyUpdateTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(applyUpdateTimer);
    applyUpdateTimer = null;
  }
}

function requestPersistentStorage(): void {
  if (persistenceRequested || typeof navigator === 'undefined') return;
  const persist = navigator.storage?.persist;
  if (typeof persist !== 'function') return;
  persistenceRequested = true;
  void persist.call(navigator.storage).catch(() => {});
}

function updateSnapshot(patch: Partial<PwaRuntimeSnapshot>): void {
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof PwaRuntimeSnapshot>) {
    if (snapshot[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) {
    listener();
  }
}

function syncStandaloneFlag(): void {
  const isStandalone = detectStandaloneMode();
  const windowControlsOverlay = detectWindowControlsOverlay();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const touchPoints = typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0;
  updateSnapshot({
    isStandalone,
    windowControlsOverlay,
    installed: snapshot.installed || isStandalone,
    iosInstallGuide: detectIosInstallable(ua, touchPoints, isStandalone),
    ...(isStandalone ? { canInstall: false } : {}),
  });
  if (isStandalone) requestPersistentStorage();
}

function dispatchLaunchFiles(files: File[]): void {
  if (!files.length) return;
  if (launchFileListeners.size === 0) {
    pendingLaunchFiles = [...pendingLaunchFiles, ...files];
    return;
  }
  for (const listener of launchFileListeners) {
    listener(files);
  }
}

function currentWaitingWorker(): ServiceWorker | null {
  if (swRegistration?.waiting && swRegistration.waiting.state !== 'redundant') {
    return swRegistration.waiting;
  }
  if (waitingWorker && waitingWorker.state === 'installed') {
    return waitingWorker;
  }
  return null;
}

function trackInstallingWorker(
  installing: ServiceWorker | null,
  registration: ServiceWorkerRegistration,
  sw: ServiceWorkerContainer,
): void {
  if (!installing || trackedInstallingWorkers.has(installing)) return;
  trackedInstallingWorkers.add(installing);

  const handleState = () => {
    if (installing.state === 'installed') {
      if (sw.controller) {
        waitingWorker = registration.waiting ?? installing;
        updateSnapshot({
          offlineReady: true,
          updateAvailable: true,
          updateDismissed: false,
          updateStatus: 'available',
        });
      } else {
        updateSnapshot({ offlineReady: true });
      }
    } else if (installing.state === 'activated') {
      if (waitingWorker === installing) waitingWorker = null;
      updateSnapshot({ offlineReady: true });
    } else if (installing.state === 'redundant' && waitingWorker === installing) {
      waitingWorker = null;
      const nextWaiting = currentWaitingWorker();
      updateSnapshot({
        updateAvailable: Boolean(nextWaiting),
        updateStatus: nextWaiting ? 'available' : 'idle',
      });
    }
  };

  installing.addEventListener('statechange', handleState);
  if (installing.state !== 'installing') {
    handleState();
  }
}

function bindRegistration(registration: ServiceWorkerRegistration, sw: ServiceWorkerContainer): void {
  swRegistration = registration;
  const hasController = Boolean(sw.controller);
  const offlineReady = Boolean(registration.active || hasController);

  if (registration.waiting && registration.waiting.state !== 'redundant') {
    waitingWorker = registration.waiting;
    updateSnapshot({
      swRegistered: true,
      offlineReady,
      updateAvailable: true,
      updateDismissed: false,
      updateStatus: 'available',
    });
  } else {
    waitingWorker = null;
    updateSnapshot({
      swRegistered: true,
      offlineReady,
      updateAvailable: false,
    });
  }

  // Catch any update that already started installing before `load` / `register()` resolved.
  if (registration.installing) {
    trackInstallingWorker(registration.installing, registration, sw);
  }

  registration.addEventListener('updatefound', () => {
    trackInstallingWorker(registration.installing, registration, sw);
  });
}

function triggerBackgroundUpdateCheck(): void {
  if (!swRegistration) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const now = Date.now();
  if (now - lastUpdateCheckAt < VISIBILITY_CHECK_THROTTLE_MS) return;
  lastUpdateCheckAt = now;
  void swRegistration.update().catch(() => {});
}

export function initPwaRuntime(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const sw = getServiceWorkerContainer();

  // Native Tauri builds already bundle all assets locally; a stale SW breaks chunk loading after updates.
  if (isTauriApp()) {
    updateSnapshot({ supported: false });
    if (sw && isProdBuild()) {
      sw.getRegistrations().then((registrations) => {
        registrations.forEach((registration) => {
          void registration.unregister();
        });
      }).catch(() => {});
      if ('caches' in window) {
        caches.keys().then((keys) =>
          Promise.all(keys.filter((key) => key.startsWith('plip-assets-')).map((key) => caches.delete(key)))
        ).catch(() => {});
      }
    }
    return;
  }

  const isStandalone = detectStandaloneMode();
  const windowControlsOverlay = detectWindowControlsOverlay();
  const ua = navigator.userAgent ?? '';
  const touchPoints = navigator.maxTouchPoints ?? 0;

  updateSnapshot({
    supported: true,
    isStandalone,
    windowControlsOverlay,
    installed: isStandalone,
    iosInstallGuide: detectIosInstallable(ua, touchPoints, isStandalone),
    installDismissed: readInstallDismissed(),
    isOnline: navigator.onLine !== false,
  });
  if (isStandalone) requestPersistentStorage();

  try {
    window.matchMedia('(display-mode: window-controls-overlay)').addEventListener?.('change', syncStandaloneFlag);
    window.matchMedia('(display-mode: standalone)').addEventListener?.('change', syncStandaloneFlag);
    window.matchMedia('(display-mode: minimal-ui)').addEventListener?.('change', syncStandaloneFlag);
  } catch {
    // Ignore older browsers without MediaQueryList.addEventListener.
  }

  try {
    const wco = (navigator as Navigator & { windowControlsOverlay?: EventTarget }).windowControlsOverlay;
    wco?.addEventListener?.('geometrychange', syncStandaloneFlag);
  } catch {
    // Ignore unsupported Window Controls Overlay implementations.
  }

  window.addEventListener('online', () => {
    updateSnapshot({ isOnline: true });
    triggerBackgroundUpdateCheck();
  });
  window.addEventListener('offline', () => {
    updateSnapshot({ isOnline: false });
  });

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    updateSnapshot({
      canInstall: !detectStandaloneMode(),
      installed: detectStandaloneMode(),
      installing: false,
    });
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    clearInstallDismissed();
    requestPersistentStorage();
    updateSnapshot({
      installed: true,
      canInstall: false,
      installing: false,
      installDismissed: false,
      iosInstallGuide: false,
    });
  });

  window.addEventListener('vite:preloadError', () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    void checkForPwaUpdate();
  });

  const launchQueue = (window as Window & { launchQueue?: LaunchQueueLike }).launchQueue;
  if (launchQueue && typeof launchQueue.setConsumer === 'function') {
    launchQueue.setConsumer((params) => {
      const targetHash = resolveLaunchHash(
        params?.targetURL,
        window.location.origin,
        window.location.pathname,
      );
      if (targetHash && window.location.hash !== targetHash) {
        window.location.hash = targetHash;
      }
      void resolveLaunchFiles(params).then((files) => {
        dispatchLaunchFiles(files);
      });
    });
  }

  if (sw && isProdBuild()) {
    try {
      sw.addEventListener('controllerchange', () => {
        clearApplyUpdateTimer();
        const nextWaiting = swRegistration?.waiting && swRegistration.waiting.state !== 'redundant'
          ? swRegistration.waiting
          : null;
        waitingWorker = nextWaiting;
        updateSnapshot({
          offlineReady: true,
          updateAvailable: Boolean(nextWaiting),
          updateStatus: nextWaiting ? 'available' : 'idle',
        });
        if (reloadingForUpdate) {
          reloadingForUpdate = false;
          window.location.reload();
        }
      });

      const registerSw = () => {
        lastUpdateCheckAt = Date.now();
        sw.register('./sw.js', { updateViaCache: 'none' })
          .then((registration) => {
            bindRegistration(registration, sw);
          })
          .catch(() => {});
      };

      if (document.readyState === 'complete') {
        registerSw();
      } else {
        window.addEventListener('load', registerSw, { once: true });
      }

      window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          triggerBackgroundUpdateCheck();
        }
      }, UPDATE_CHECK_INTERVAL_MS);

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          triggerBackgroundUpdateCheck();
        }
      });
    } catch {
      // Ignore Service Worker restrictions in strict private browsing / embedded WebViews.
    }
  }
}

export function getPwaSnapshot(): PwaRuntimeSnapshot {
  return snapshot;
}

export function subscribePwaSnapshot(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribePwaLaunchFiles(handler: (files: File[]) => void): () => void {
  launchFileListeners.add(handler);
  if (pendingLaunchFiles.length > 0) {
    const queued = pendingLaunchFiles;
    pendingLaunchFiles = [];
    handler(queued);
  }
  return () => {
    launchFileListeners.delete(handler);
  };
}

export async function promptPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (snapshot.installing || !deferredPrompt) return 'unavailable';
  const promptEvent = deferredPrompt;
  deferredPrompt = null;
  updateSnapshot({ installing: true, canInstall: false });
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice.outcome === 'accepted') {
      clearInstallDismissed();
      requestPersistentStorage();
      updateSnapshot({
        installed: true,
        canInstall: false,
        installing: false,
        installDismissed: false,
      });
      return 'accepted';
    }
    writeInstallDismissed();
    updateSnapshot({
      canInstall: false,
      installing: false,
      installDismissed: true,
    });
    return 'dismissed';
  } catch {
    updateSnapshot({
      canInstall: false,
      installing: false,
    });
    return 'unavailable';
  }
}

export function dismissPwaInstallBanner(): void {
  writeInstallDismissed();
  updateSnapshot({ installDismissed: true });
}

export function dismissPwaUpdateNotice(): void {
  updateSnapshot({ updateDismissed: true });
}

export async function checkForPwaUpdate(): Promise<'available' | 'current' | 'unavailable' | 'failed'> {
  if (activeUpdateCheck) return activeUpdateCheck;
  if (!swRegistration) return 'unavailable';
  const existingWaiting = currentWaitingWorker();
  if (existingWaiting) {
    waitingWorker = existingWaiting;
    updateSnapshot({
      updateAvailable: true,
      updateDismissed: false,
      updateStatus: 'available',
    });
    return 'available';
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateSnapshot({ updateStatus: 'failed' });
    return 'failed';
  }

  const run = (async (): Promise<'available' | 'current' | 'unavailable' | 'failed'> => {
    updateSnapshot({ updateStatus: 'checking' });
    lastUpdateCheckAt = Date.now();
    try {
      await swRegistration!.update();
      const waiting = currentWaitingWorker();
      if (waiting) {
        waitingWorker = waiting;
        updateSnapshot({
          updateAvailable: true,
          updateDismissed: false,
          updateStatus: 'available',
        });
        return 'available';
      }
      const installing = swRegistration!.installing;
      if (installing) {
        let installFailed = false;
        await new Promise<void>((resolve) => {
          let settled = false;
          let timer: number | undefined;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) window.clearTimeout(timer);
            installing.removeEventListener('statechange', onStateChange);
            if (installing.state === 'redundant') installFailed = true;
            resolve();
          };
          const onStateChange = () => {
            if (installing.state !== 'installing') finish();
          };
          installing.addEventListener('statechange', onStateChange);
          if (installing.state !== 'installing') {
            finish();
            return;
          }
          timer = window.setTimeout(finish, 15_000);
        });
        const readyWaiting = currentWaitingWorker();
        if (readyWaiting) {
          waitingWorker = readyWaiting;
          updateSnapshot({
            updateAvailable: true,
            updateDismissed: false,
            updateStatus: 'available',
          });
          return 'available';
        }
        if (installFailed) {
          updateSnapshot({ updateStatus: 'failed' });
          return 'failed';
        }
      }
      updateSnapshot({ updateStatus: 'current' });
      return 'current';
    } catch {
      updateSnapshot({ updateStatus: 'failed' });
      return 'failed';
    } finally {
      activeUpdateCheck = null;
    }
  })();

  activeUpdateCheck = run;
  return run;
}

export async function applyPwaUpdate(): Promise<boolean> {
  if (reloadingForUpdate) return true;
  const worker = currentWaitingWorker();
  if (!worker) {
    waitingWorker = null;
    updateSnapshot({ updateAvailable: false, updateStatus: 'idle' });
    return false;
  }
  reloadingForUpdate = true;
  clearApplyUpdateTimer();
  updateSnapshot({ updateStatus: 'applying' });

  const onStateChange = () => {
    if (worker.state === 'redundant') {
      worker.removeEventListener('statechange', onStateChange);
      clearApplyUpdateTimer();
      reloadingForUpdate = false;
      waitingWorker = null;
      updateSnapshot({ updateAvailable: false, updateStatus: 'failed' });
    } else if (worker.state === 'activated' && reloadingForUpdate) {
      worker.removeEventListener('statechange', onStateChange);
      clearApplyUpdateTimer();
      reloadingForUpdate = false;
      window.location.reload();
    }
  };
  worker.addEventListener('statechange', onStateChange);
  applyUpdateTimer = window.setTimeout(() => {
    worker.removeEventListener('statechange', onStateChange);
    applyUpdateTimer = null;
    if (!reloadingForUpdate) return;
    reloadingForUpdate = false;
    const stillWaiting = currentWaitingWorker();
    waitingWorker = stillWaiting;
    updateSnapshot({
      updateAvailable: Boolean(stillWaiting),
      updateStatus: 'failed',
    });
  }, APPLY_UPDATE_TIMEOUT_MS);

  try {
    worker.postMessage({ type: 'SKIP_WAITING' });
    return true;
  } catch {
    worker.removeEventListener('statechange', onStateChange);
    clearApplyUpdateTimer();
    reloadingForUpdate = false;
    updateSnapshot({ updateStatus: 'failed' });
    return false;
  }
}

export async function reloadToLatestApp(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (snapshot.supported && !isTauriApp()) {
    if (currentWaitingWorker()) {
      const applied = await applyPwaUpdate();
      if (applied) return;
    } else if (swRegistration && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      const outcome = await checkForPwaUpdate();
      if (outcome === 'available') {
        const applied = await applyPwaUpdate();
        if (applied) return;
      }
    }
  }
  window.location.reload();
}
