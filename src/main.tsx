import './lib/legacyPolyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { ensureLocaleLoaded, isLocaleLoaded } from './lib/i18n';
import { isTauriApp } from './lib/native/tauriBridge';
import { isExternalFeaturePluginsMode } from './lib/native/featurePluginRuntime';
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

// Register offline PWA service worker in web production only.
// Native Tauri builds already bundle all assets locally; a stale SW breaks chunk loading after updates.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  if (isTauriApp()) {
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
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
}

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
