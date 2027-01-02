import './lib/legacyPolyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { isEinkBuild } from './lib/eink';
import { ensureLocaleLoaded, isLocaleLoaded, syncDocumentLanguage } from './lib/i18n';
import { hasMacOverlayTitlebar, hasWindowsCustomTitlebar, isTauriApp } from './lib/native/tauriBridge';
import { isExternalFeaturePluginsMode } from './lib/native/featurePluginRuntime';
import { initPwaRuntime } from './lib/pwa';
import { activateBuiltinPlugins } from './plugins/builtin';

// In Web & App Store builds, Notes/AI ship as lazy built-in modules.
// In native non-App-Store builds, Notes/AI are standalone external `.plipx` packages.
if (!isExternalFeaturePluginsMode()) {
  activateBuiltinPlugins();
}

if (isEinkBuild()) {
  document.documentElement.dataset.eink = 'on';
}

if (!('CSSStartingStyleRule' in window)) {
  document.documentElement.dataset.motionEntryFallback = '';
}

const androidBars = (window as Window & {
  __plipAndroidBars?: {
    getSafeAreaTop?: () => number;
    getSafeAreaBottom?: () => number;
  };
}).__plipAndroidBars;
if (androidBars || (isTauriApp() && /\bAndroid\b/i.test(navigator.userAgent))) {
  document.documentElement.dataset.androidNative = '';
}
if (hasMacOverlayTitlebar()) {
  document.documentElement.dataset.macOverlay = '';
}
if (hasWindowsCustomTitlebar()) {
  document.documentElement.dataset.winTitlebar = '';
}
const androidSafeTop = androidBars?.getSafeAreaTop?.();
if (typeof androidSafeTop === 'number' && Number.isFinite(androidSafeTop) && androidSafeTop >= 0) {
  document.documentElement.style.setProperty('--plip-android-safe-top', `${androidSafeTop}px`);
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

// Prevent accidental text selection on UI chrome & interactive controls across desktop
// and mobile WebViews while keeping inputs, reading surfaces, and explicit `.select-text`
// content freely selectable.
const EDITABLE_SELECTOR =
  'input:not([type="checkbox"],[type="radio"],[type="range"],[type="button"],[type="submit"],[type="reset"],[type="color"],[type="file"]), textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const SELECTABLE_SURFACE_SELECTOR =
  '.plip-content [data-block-idx][data-plain-text], .plip-content [data-translation-for][data-plain-text], .plip-pdf-text-layer, .select-text';
const NON_SELECTABLE_CONTROL_SELECTOR =
  '.select-none, [data-ignore-offset="true"], .plip-reader-chrome, .plip-selection-toolbar, .plip-mini-player, .plip-comic-surface, button, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], select, summary, nav, header, label, svg, img';

document.addEventListener(
  'selectstart',
  (event) => {
    const node = event.target;
    const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
    if (!el) {
      event.preventDefault();
      return;
    }
    if (el.closest(EDITABLE_SELECTOR)) return;
    const selectable = el.closest(SELECTABLE_SURFACE_SELECTOR);
    if (!selectable) {
      event.preventDefault();
      return;
    }
    const blocked = el.closest(NON_SELECTABLE_CONTROL_SELECTOR);
    if (blocked && selectable.contains(blocked)) {
      event.preventDefault();
    }
  },
  true,
);

const strictModeEnabled = import.meta.env.VITE_REACT_STRICT === '1';

const mountApp = () => {
  createRoot(document.getElementById('root')!).render(
    strictModeEnabled ? (
      <StrictMode>
        <App />
      </StrictMode>
    ) : (
      <App />
    ),
  );
};

if (isLocaleLoaded()) {
  mountApp();
} else {
  void ensureLocaleLoaded().catch(() => {}).finally(mountApp);
}
