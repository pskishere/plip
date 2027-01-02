import '../../src/lib/legacyPolyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './reader.css';
import { createPluginContext } from '../../src/core/plugins/pluginContext';
import { ensureLocaleLoaded, isLocaleLoaded, syncDocumentLanguage } from '../../src/lib/i18n';
import { notesPlugin } from '../../src/plugins/notes/plugin';
import { ExtensionReaderApp } from './ExtensionReaderApp';

// Activate the built-in Notes plugin so highlights, thoughts, and Markdown export work natively.
const notesCtx = createPluginContext(notesPlugin.id, {
  grant: { allowPrivate: true },
});
const notesCleanup = notesPlugin.activate?.(notesCtx);
if (typeof notesCleanup === 'function') {
  notesCtx.onDispose(notesCleanup);
}

if (!('CSSStartingStyleRule' in window)) {
  document.documentElement.dataset.motionEntryFallback = '';
}

syncDocumentLanguage();

const EDITABLE_SELECTOR =
  'input:not([type="checkbox"],[type="radio"],[type="range"],[type="button"],[type="submit"],[type="reset"],[type="color"],[type="file"]), textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const SELECTABLE_SURFACE_SELECTOR =
  '.plip-content [data-block-idx][data-plain-text], .plip-content [data-translation-for][data-plain-text], .select-text';
const NON_SELECTABLE_CONTROL_SELECTOR =
  '.select-none, [data-ignore-offset="true"], .plip-reader-chrome, .plip-selection-toolbar, button, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], select, summary, nav, header, label, svg, img';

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

const mount = () => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ExtensionReaderApp />
    </StrictMode>,
  );
};

if (isLocaleLoaded()) {
  mount();
} else {
  void ensureLocaleLoaded().catch(() => {}).finally(mount);
}
