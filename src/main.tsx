import './lib/legacyPolyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { ensureLocaleLoaded, isLocaleLoaded, syncDocumentLanguage } from './lib/i18n';
import { isTauriApp } from './lib/native/tauriBridge';
import { isExternalFeaturePluginsMode } from './lib/native/featurePluginRuntime';
import { initPwaRuntime } from './lib/pwa';
import { activateBuiltinPlugins } from './plugins/builtin';

// In Web & App Store builds, Notes/AI ship as lazy built-in modules.
// In native non-App-Store builds, Notes/AI are standalone external `.plipx` packages.
if (!isExternalFeaturePluginsMode()) {
  activateBuiltinPlugins();
}

if (!('CSSStartingStyleRule' in window)) {
  document.documentElement.dataset.motionEntryFallback = '';
}

const androidBars = (window as Window & {
  __plipAndroidBars?: { getSafeAreaBottom?: () => number };
}).__plipAndroidBars;
if (androidBars || (isTauriApp() && /\bAndroid\b/i.test(navigator.userAgent))) {
  document.documentElement.dataset.androidNative = '';
}
const androidSafeBottom = androidBars?.getSafeAreaBottom?.();
if (typeof androidSafeBottom === 'number' && Number.isFinite(androidSafeBottom) && androidSafeBottom >= 0) {
  document.documentElement.style.setProperty('--plip-android-safe-bottom', `${androidSafeBottom}px`);
}

// Sync localized <link rel="manifest"> and document language on the first JS tick
// before browsers evaluate PWA installability.
syncDocumentLanguage();

// Initialize PWA install prompt capture, launchQueue file handling, and
// offline service worker registration in web builds (and clean up stale SWs in Tauri).
initPwaRuntime();

const mountApp = () => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
};

if (isLocaleLoaded()) {
  mountApp();
} else {
  void ensureLocaleLoaded().catch(() => {}).finally(mountApp);
}
