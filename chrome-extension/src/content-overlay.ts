/* Host-page fullscreen Shadow DOM overlay controller for Plip Chrome Extension. */

interface OverlayState {
  host: HTMLDivElement | null;
  backdrop: HTMLDivElement | null;
  iframe: HTMLIFrameElement | null;
  sessionKey: string | null;
  ready: boolean;
  fallbackTimer: number | null;
  closeTimer: number | null;
  savedHtmlOverflow: string;
  savedBodyOverflow: string;
  savedBodyPaddingRight: string;
  scrollLocked: boolean;
  previousFocus: HTMLElement | null;
  toastHost: HTMLDivElement | null;
  toastTimer: number | null;
}

(() => {
  const isContextAlive = () => {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };
  if (window.__plipExtOverlay?.isAlive?.()) return;
  // Clean up any stale overlay left over from a previous extension reload.
  try {
    window.__plipExtOverlay?.close();
  } catch {
    // Ignore stale context cleanup errors.
  }

  const HOST_ID = 'plip-reader-overlay-host';
  const TOAST_HOST_ID = 'plip-reader-toast-host';
  const READY_FALLBACK_MS = 4000;
  const EXIT_ANIMATION_MS = 180;

  const state: OverlayState = {
    host: null,
    backdrop: null,
    iframe: null,
    sessionKey: null,
    ready: false,
    fallbackTimer: null,
    closeTimer: null,
    savedHtmlOverflow: '',
    savedBodyOverflow: '',
    savedBodyPaddingRight: '',
    scrollLocked: false,
    previousFocus: null,
    toastHost: null,
    toastTimer: null,
  };

  function lockHostScroll(): void {
    if (state.scrollLocked) return;
    const html = document.documentElement;
    const body = document.body;
    state.savedHtmlOverflow = html.style.overflow;
    state.savedBodyOverflow = body ? body.style.overflow : '';
    state.savedBodyPaddingRight = body ? body.style.paddingRight : '';

    const scrollbarWidth = Math.max(0, window.innerWidth - html.clientWidth);
    html.style.overflow = 'hidden';
    if (body) {
      body.style.overflow = 'hidden';
      if (scrollbarWidth > 0) {
        const computed = window.getComputedStyle(body).paddingRight;
        const current = Number.parseFloat(computed) || 0;
        body.style.paddingRight = `${current + scrollbarWidth}px`;
      }
    }
    state.scrollLocked = true;
  }

  function unlockHostScroll(): void {
    if (!state.scrollLocked) return;
    document.documentElement.style.overflow = state.savedHtmlOverflow;
    if (document.body) {
      document.body.style.overflow = state.savedBodyOverflow;
      document.body.style.paddingRight = state.savedBodyPaddingRight;
    }
    state.scrollLocked = false;
  }

  function clearTimers(): void {
    if (state.fallbackTimer !== null) {
      window.clearTimeout(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.closeTimer !== null) {
      window.clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
  }

  function onHostKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && state.host) {
      event.preventDefault();
      event.stopPropagation();
      closeOverlay();
    }
  }

  function teardownImmediately(): void {
    clearTimers();
    window.removeEventListener('keydown', onHostKeyDown, true);
    if (state.host) {
      state.host.remove();
      state.host = null;
    }
    state.backdrop = null;
    state.iframe = null;
    state.sessionKey = null;
    state.ready = false;
    unlockHostScroll();
    if (state.previousFocus && typeof state.previousFocus.focus === 'function') {
      try {
        state.previousFocus.focus({ preventScroll: true });
      } catch {
        // Ignore if element detached.
      }
    }
    state.previousFocus = null;
  }

  function closeOverlay(): void {
    if (!state.host) return;
    clearTimers();
    const backdrop = state.backdrop;
    if (backdrop) {
      backdrop.classList.remove('plip-open');
      state.closeTimer = window.setTimeout(() => {
        teardownImmediately();
      }, EXIT_ANIMATION_MS);
    } else {
      teardownImmediately();
    }
  }

  function openOverlay(readerUrl: string, sessionKey: string, paperBg?: string): void {
    teardownImmediately();

    state.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    state.sessionKey = sessionKey;
    state.ready = false;

    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
    const resolvedBg = paperBg && /^#[0-9a-f]{3,8}$/i.test(paperBg)
      ? paperBg
      : (prefersDark ? '#202020' : '#ffffff');

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; display: block;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        inset: 0;
        z-index: 2147483647;
        display: block;
      }
      .plip-overlay-shell {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        background: ${resolvedBg};
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .plip-overlay-shell.plip-open {
        opacity: 1;
        transform: translateY(0);
      }
      .plip-overlay-frame {
        display: block;
        width: 100%;
        height: 100%;
        border: 0;
        margin: 0;
        padding: 0;
        background: ${resolvedBg};
        color-scheme: light dark;
      }
      @media (prefers-reduced-motion: reduce) {
        .plip-overlay-shell {
          transform: none;
          transition: opacity 100ms ease;
        }
      }
    `;

    const shell = document.createElement('div');
    shell.className = 'plip-overlay-shell';

    const iframe = document.createElement('iframe');
    iframe.className = 'plip-overlay-frame';
    iframe.title = 'Plip Reader';
    iframe.allow = 'fullscreen; clipboard-write';
    iframe.src = readerUrl;

    shell.appendChild(iframe);
    shadow.appendChild(style);
    shadow.appendChild(shell);

    (document.documentElement || document.body).appendChild(host);
    lockHostScroll();
    window.addEventListener('keydown', onHostKeyDown, true);

    state.host = host;
    state.backdrop = shell;
    state.iframe = iframe;

    requestAnimationFrame(() => {
      shell.classList.add('plip-open');
      try {
        iframe.focus();
      } catch {
        // Ignore focus errors before load.
      }
    });

    iframe.addEventListener('load', () => {
      try {
        iframe.focus();
      } catch {
        // Ignore focus errors.
      }
    });

    // If strict host CSP prevents mounting the extension iframe, seamlessly fall back to a tab.
    state.fallbackTimer = window.setTimeout(() => {
      if (state.ready || state.sessionKey !== sessionKey) return;
      void chrome.runtime.sendMessage({
        type: 'plip:fallback-open-tab',
        sessionKey,
      }).catch(() => {});
      teardownImmediately();
    }, READY_FALLBACK_MS);
  }

  function markReady(sessionKey: string): void {
    if (state.sessionKey !== sessionKey) return;
    state.ready = true;
    if (state.fallbackTimer !== null) {
      window.clearTimeout(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    try {
      state.iframe?.focus();
    } catch {
      // Ignore focus errors.
    }
  }

  function showToast(message: string): void {
    if (state.toastTimer !== null) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    if (state.toastHost) {
      state.toastHost.remove();
      state.toastHost = null;
    }

    const host = document.createElement('div');
    host.id = TOAST_HOST_ID;
    host.style.cssText = 'all: initial; position: fixed; top: 20px; left: 50%; transform: translateX(-50%); z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .toast {
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
        font-size: 13px;
        line-height: 1.4;
        color: #f8fafc;
        background: rgba(24, 24, 27, 0.92);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 999px;
        padding: 8px 16px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.24);
        backdrop-filter: blur(12px);
        max-width: min(86vw, 420px);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    `;
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.textContent = message;

    shadow.appendChild(style);
    shadow.appendChild(el);
    (document.documentElement || document.body).appendChild(host);
    state.toastHost = host;

    state.toastTimer = window.setTimeout(() => {
      host.remove();
      if (state.toastHost === host) state.toastHost = null;
      state.toastTimer = null;
    }, 3000);
  }

  async function fetchImageAsDataUrl(imageUrl: string): Promise<string | null> {
    if (!/^https?:\/\//i.test(imageUrl)) return null;
    const MAX_BYTES = 6 * 1024 * 1024;

    // 1. Try grabbing an already-decoded same-origin/CORS image directly from the live DOM.
    try {
      const imgs = document.querySelectorAll('img');
      for (const img of imgs) {
        const candidate = img.currentSrc || img.src;
        if (candidate !== imageUrl) continue;
        if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
        if (img.naturalWidth * img.naturalHeight > 16_000_000) continue;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0);
            const dataUrl = canvas.toDataURL('image/png');
            if (dataUrl && dataUrl.length <= MAX_BYTES * 1.4) return dataUrl;
          }
        } catch {
          // Canvas tainted by cross-origin image; fall through to credentialed fetch.
        }
        break;
      }
    } catch {
      // Ignore DOM scan failures.
    }

    // 2. Credentialed fetch inside the host page context (carries host cookies & Referer).
    try {
      const response = await fetch(imageUrl, { credentials: 'include' });
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!blob.size || blob.size > MAX_BYTES) return null;
      if (blob.type && !blob.type.startsWith('image/')) return null;
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }

  // Bridge element-picker selections back to the extension service worker.
  window.addEventListener('plip-ext-element-picked', () => {
    void chrome.runtime.sendMessage({ type: 'plip:element-picked' }).catch(() => {});
  });

  window.__plipExtOverlay = {
    isAlive: isContextAlive,
    isOpen: () => Boolean(state.host),
    open: openOverlay,
    markReady,
    close: closeOverlay,
    toast: showToast,
    fetchImageAsDataUrl,
  };
})();
