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
  files?: ReadonlyArray<PwaLaunchFileHandle>;
}

interface LaunchQueueLike {
  setConsumer: (consumer: (params: PwaLaunchParams) => void) => void;
}

export type PwaUpdateStatus = 'idle' | 'checking' | 'current' | 'available' | 'applying' | 'failed';

export interface PwaRuntimeSnapshot {
  supported: boolean;
  isStandalone: boolean;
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

export function detectStandaloneMode(win?: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: boolean };
}): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return false;
  try {
    if (target.matchMedia?.('(display-mode: standalone)').matches) return true;
    if (target.matchMedia?.('(display-mode: minimal-ui)').matches) return true;
  } catch {
    // Ignore unsupported media queries.
  }
  return Boolean((target.navigator as { standalone?: boolean } | undefined)?.standalone);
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
let lastUpdateCheckAt = 0;

const listeners = new Set<() => void>();
const launchFileListeners = new Set<(files: File[]) => void>();
let pendingLaunchFiles: File[] = [];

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
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const touchPoints = typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0;
  updateSnapshot({
    isStandalone,
    iosInstallGuide: detectIosInstallable(ua, touchPoints, isStandalone),
    ...(isStandalone ? { canInstall: false } : {}),
  });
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

function bindRegistration(registration: ServiceWorkerRegistration): void {
  swRegistration = registration;
  const hasController = Boolean(navigator.serviceWorker.controller);
  const offlineReady = Boolean(registration.active || hasController);

  if (registration.waiting) {
    waitingWorker = registration.waiting;
    updateSnapshot({
      swRegistered: true,
      offlineReady,
      updateAvailable: true,
      updateDismissed: false,
      updateStatus: 'available',
    });
  } else {
    updateSnapshot({
      swRegistered: true,
      offlineReady,
    });
  }

  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed') {
        if (navigator.serviceWorker.controller) {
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
        updateSnapshot({ offlineReady: true });
      }
    });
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

  // Native Tauri builds already bundle all assets locally; a stale SW breaks chunk loading after updates.
  if (isTauriApp()) {
    updateSnapshot({ supported: false });
    if ('serviceWorker' in navigator && isProdBuild()) {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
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
  const ua = navigator.userAgent ?? '';
  const touchPoints = navigator.maxTouchPoints ?? 0;

  updateSnapshot({
    supported: true,
    isStandalone,
    iosInstallGuide: detectIosInstallable(ua, touchPoints, isStandalone),
    installDismissed: readInstallDismissed(),
    isOnline: navigator.onLine !== false,
  });

  try {
    const standaloneMedia = window.matchMedia('(display-mode: standalone)');
    standaloneMedia.addEventListener?.('change', syncStandaloneFlag);
  } catch {
    // Ignore older browsers without MediaQueryList.addEventListener.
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
      installing: false,
    });
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    clearInstallDismissed();
    updateSnapshot({
      canInstall: false,
      installing: false,
      installDismissed: false,
      iosInstallGuide: false,
    });
  });

  const launchQueue = (window as Window & { launchQueue?: LaunchQueueLike }).launchQueue;
  if (launchQueue && typeof launchQueue.setConsumer === 'function') {
    launchQueue.setConsumer((params) => {
      void resolveLaunchFiles(params).then((files) => {
        dispatchLaunchFiles(files);
      });
    });
  }

  if ('serviceWorker' in navigator && isProdBuild()) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      updateSnapshot({ offlineReady: true });
      if (reloadingForUpdate) {
        reloadingForUpdate = false;
        window.location.reload();
      }
    });

    const registerSw = () => {
      lastUpdateCheckAt = Date.now();
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((registration) => {
          bindRegistration(registration);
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
  if (!deferredPrompt) return 'unavailable';
  const promptEvent = deferredPrompt;
  updateSnapshot({ installing: true });
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    deferredPrompt = null;
    if (choice.outcome === 'accepted') {
      clearInstallDismissed();
      updateSnapshot({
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
    deferredPrompt = null;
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
  if (!swRegistration) return 'unavailable';
  if (waitingWorker || swRegistration.waiting) {
    waitingWorker = swRegistration.waiting ?? waitingWorker;
    updateSnapshot({
      updateAvailable: true,
      updateDismissed: false,
      updateStatus: 'available',
    });
    return 'available';
  }
  updateSnapshot({ updateStatus: 'checking' });
  lastUpdateCheckAt = Date.now();
  try {
    await swRegistration.update();
    const waiting = swRegistration.waiting;
    if (waiting) {
      waitingWorker = waiting;
      updateSnapshot({
        updateAvailable: true,
        updateDismissed: false,
        updateStatus: 'available',
      });
      return 'available';
    }
    const installing = swRegistration.installing;
    if (installing) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          installing.removeEventListener('statechange', onStateChange);
          resolve();
        };
        const onStateChange = () => {
          if (installing.state === 'installed' || installing.state === 'redundant' || installing.state === 'activated') {
            finish();
          }
        };
        installing.addEventListener('statechange', onStateChange);
        window.setTimeout(finish, 15_000);
      });
      if (swRegistration.waiting) {
        waitingWorker = swRegistration.waiting;
        updateSnapshot({
          updateAvailable: true,
          updateDismissed: false,
          updateStatus: 'available',
        });
        return 'available';
      }
    }
    updateSnapshot({ updateStatus: 'current' });
    return 'current';
  } catch {
    updateSnapshot({ updateStatus: 'failed' });
    return 'failed';
  }
}

export async function applyPwaUpdate(): Promise<boolean> {
  const worker = swRegistration?.waiting ?? waitingWorker;
  if (!worker) return false;
  reloadingForUpdate = true;
  updateSnapshot({ updateStatus: 'applying' });
  worker.postMessage({ type: 'SKIP_WAITING' });
  return true;
}
