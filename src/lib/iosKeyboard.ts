import { isTauriApp } from './native/runtimeEnv';
import { iosKeyboardDurationMs, iosKeyboardProgress } from './mobileKeyboardCurve';

const TEXT_ENTRY = 'textarea, input:not([type]), input:is([type="text"], [type="search"], [type="email"], [type="password"], [type="tel"], [type="url"], [type="number"]), [contenteditable="true"], [contenteditable=""]';

function isEditableTextEntry(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.matches('[readonly], :disabled')) return false;
  return el.matches(TEXT_ENTRY) || el.isContentEditable;
}

interface NativeKeyboardFrame {
  overlap: number;
  duration: number;
  curve: number;
}

export function isIosDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isAndroidDevice() {
  return /Android/i.test(navigator.userAgent);
}

function isTouchCapableViewport() {
  return isIosDevice()
    || isAndroidDevice()
    || (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches);
}

function findVerticalScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node.hasAttribute('data-keyboard-scroll')) return node;
    const style = window.getComputedStyle(node);
    if (
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight + 4
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Cross-platform mobile & tablet software keyboard coordinator:
 * - iOS / iPadOS native Tauri: syncs to UIKeyboardWillChangeFrame (`curve = 7` spring),
 *   uses GPU `translate3d` while animating chat composers to eliminate per-frame layout reflow,
 *   and pins the root cleanly without rubber-band bounce.
 * - Android (native WebView & Chrome) + Mobile Safari / PWA: tracks `visualViewport`
 *   keyboard overlap, exposes unified `--plip-keyboard-inset` / `--plip-keyboard-progress`
 *   and `data-mobile-keyboard`, hides floating bottom tab chrome cleanly, scrolls focused
 *   fields above the IME with comfortable breathing room, and supports swipe-down dismissal.
 */
export function observeIosKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport || !isTouchCapableViewport()) return;

  const root = document.documentElement;
  const app = document.getElementById('root');
  const ios = isIosDevice();
  const native = isTauriApp();
  if (ios) {
    root.dataset.ios = '';
    if (native) root.dataset.iosNative = '';
  }

  let restingHeight = window.innerHeight;
  let restingWidth = window.innerWidth;
  let frame = 0;
  let isOpen = false;
  let isMobileOpen = false;
  let isPinned = false;
  let lastPageTop = '';
  let lastLayoutHeight = '';
  let lastKeyboardHeight = '';
  let lastKeyboardOffsetTop = '';
  let lastKeyboardInset = '';
  let lastKeyboardTargetInset = '';
  let lastKeyboardProgress = '';
  let watchUntil = 0;
  let keyboardMotion: { from: number; target: number; start: number; duration: number; curve: number } | null = null;
  let keyboardTravel = 0;
  let chat: HTMLElement | null = null;
  let chatMode: 'none' | 'native' | 'web' = 'none';
  let lastChatInset = '';
  let lastChatShift = '';
  let lastChatProgress = '';
  let chatMoving = false;
  let lastScrolledEditor: HTMLElement | null = null;
  let lastScrollKeyboardInset = 0;
  let chatMetrics: {
    el: HTMLElement;
    chatBottom: number;
    chatBottomRelApp: number;
    scrollY: number;
  } | null = null;
  let appBaseTop = 0;
  let metricsDirty = true;

  function clearChatStyles(target: HTMLElement) {
    if (chatMode === 'none' && !lastChatInset && !lastChatShift && !lastChatProgress && !chatMoving) return;
    if (chatMode === 'web') delete target.dataset.keyboardChatActive;
    if (chatMode === 'native') delete target.dataset.keyboardChatNative;
    if (chatMoving) {
      delete target.dataset.keyboardChatMoving;
      chatMoving = false;
    }
    chatMode = 'none';
    if (lastChatInset) {
      target.style.removeProperty('--plip-chat-inset');
      lastChatInset = '';
    }
    if (lastChatShift) {
      target.style.removeProperty('--plip-chat-shift-y');
      lastChatShift = '';
    }
    if (lastChatProgress) {
      target.style.removeProperty('--plip-chat-keyboard-progress');
      lastChatProgress = '';
    }
  }

  function setChat(next: HTMLElement | null) {
    if (chat === next) return;
    if (chat) clearChatStyles(chat);
    chat = next;
    chatMetrics = null;
    metricsDirty = true;
  }

  function clearMobileKeyboardVars() {
    if (isMobileOpen) {
      isMobileOpen = false;
      delete root.dataset.mobileKeyboard;
    }
    if (lastKeyboardInset) {
      lastKeyboardInset = '';
      root.style.removeProperty('--plip-keyboard-inset');
    }
    if (lastKeyboardTargetInset) {
      lastKeyboardTargetInset = '';
      root.style.removeProperty('--plip-keyboard-target-inset');
    }
    if (lastKeyboardProgress) {
      lastKeyboardProgress = '';
      root.style.removeProperty('--plip-keyboard-progress');
    }
  }

  function clearKeyboardGeometry() {
    clearMobileKeyboardVars();
    if (isOpen) {
      isOpen = false;
      delete root.dataset.iosKeyboard;
    }
    if (lastKeyboardHeight) {
      lastKeyboardHeight = '';
      root.style.removeProperty('--plip-keyboard-height');
    }
    if (lastKeyboardOffsetTop) {
      lastKeyboardOffsetTop = '';
      root.style.removeProperty('--plip-keyboard-offset-top');
    }
  }

  function unpinApp() {
    if (!isPinned) return;
    isPinned = false;
    lastPageTop = '';
    lastLayoutHeight = '';
    delete root.dataset.iosKeyboardPinned;
    root.style.removeProperty('--plip-keyboard-page-top');
    root.style.removeProperty('--plip-keyboard-layout-height');
  }

  function getOverlapAt(time: number) {
    if (!keyboardMotion) return 0;
    const { from, target, start, duration, curve } = keyboardMotion;
    if (!duration || time >= start + duration) return target;
    const progress = iosKeyboardProgress(Math.max(0, (time - start) / duration), curve);
    return from + (target - from) * progress;
  }

  function isMotionActiveAt(time: number) {
    return Boolean(keyboardMotion && keyboardMotion.duration > 0 && time < keyboardMotion.start + keyboardMotion.duration);
  }

  function sync(time: number) {
    frame = 0;
    if (!viewport) return;
    const active = document.activeElement;
    const editor = isEditableTextEntry(active) ? active : null;

    if (editor || (chat && !chat.isConnected)) {
      setChat(editor?.closest('[data-keyboard-composer]')?.closest<HTMLElement>('[data-keyboard-chat]') ?? null);
    }

    // Snapshot base layout metrics BEFORE writing any CSS custom properties or data
    // attributes, and reuse the cached snapshot across all subsequent 120Hz rAF ticks
    // so keyboard motion never triggers per-frame forced reflows.
    if (metricsDirty || (chat && chatMetrics?.el !== chat)) {
      const appTop = app?.getBoundingClientRect().top ?? 0;
      const pinnedOffset = isPinned ? Number.parseFloat(lastPageTop) || 0 : 0;
      appBaseTop = appTop - pinnedOffset;
      if (chat && chat.isConnected) {
        const chatBottom = chat.getBoundingClientRect().bottom;
        chatMetrics = {
          el: chat,
          chatBottom,
          chatBottomRelApp: chatBottom - appTop,
          scrollY: window.scrollY,
        };
      } else {
        chatMetrics = null;
      }
      metricsDirty = false;
    }

    const atNormalScale = Math.abs(viewport.scale - 1) < 0.01;
    const nativeOverlap = ios ? (keyboardMotion?.target ?? 0) : 0;
    const motionRunning = ios && atNormalScale && isMotionActiveAt(time);
    const movingOverlap = ios && atNormalScale && keyboardMotion ? getOverlapAt(time) : 0;

    if (restingWidth !== window.innerWidth || (!editor && !isOpen && !isMobileOpen && !nativeOverlap && time >= watchUntil)) {
      restingWidth = window.innerWidth;
      restingHeight = window.innerHeight;
    } else if (!editor && !nativeOverlap && Math.abs(window.innerHeight - restingHeight) > 80) {
      restingHeight = window.innerHeight;
    }

    const visibleHeight = Math.min(viewport.height, restingHeight - nativeOverlap);
    const rawOverlap = Math.max(0, restingHeight - visibleHeight);
    const targetOverlap = ios && native && keyboardMotion ? keyboardMotion.target : rawOverlap;
    const keyboardVisible = Boolean(editor || isOpen || isMobileOpen || nativeOverlap)
      && atNormalScale
      && rawOverlap > 80
      && visibleHeight > 0;
    const effectiveOverlap = ios && native && keyboardMotion && keyboardTravel > 0
      ? movingOverlap
      : keyboardVisible ? rawOverlap : 0;
    const effectiveVisibleHeight = ios && native && keyboardMotion && keyboardTravel > 0
      ? Math.max(0, restingHeight - effectiveOverlap)
      : visibleHeight;

    // Only pin `#root` with `translate` when WebKit actually shifted `visualViewport.pageTop`.
    // Applying `translate: 0 0px` unconditionally turns `#root` into a new `position: fixed`
    // containing block on focus, causing fixed bars to twitch on the first keyboard frame.
    const pageDrifted = Math.abs(viewport.pageTop) > 0.5;
    if (ios && atNormalScale && pageDrifted && (keyboardVisible || (native && (editor || time < watchUntil)))) {
      if (!isPinned) {
        isPinned = true;
        root.dataset.iosKeyboardPinned = '';
      }
      const nextPageTop = `${viewport.pageTop}px`;
      if (lastPageTop !== nextPageTop) {
        lastPageTop = nextPageTop;
        root.style.setProperty('--plip-keyboard-page-top', nextPageTop);
      }
      const nextLayoutHeight = `${restingHeight}px`;
      if (lastLayoutHeight !== nextLayoutHeight) {
        lastLayoutHeight = nextLayoutHeight;
        root.style.setProperty('--plip-keyboard-layout-height', nextLayoutHeight);
      }
    } else if (ios) {
      unpinApp();
    }

    if (keyboardVisible || effectiveOverlap > 1) {
      if (!isMobileOpen && (keyboardVisible || nativeOverlap > 0)) {
        isMobileOpen = true;
        root.dataset.mobileKeyboard = '';
      }
      const nextInset = `${Math.round(effectiveOverlap)}px`;
      if (lastKeyboardInset !== nextInset) {
        lastKeyboardInset = nextInset;
        root.style.setProperty('--plip-keyboard-inset', nextInset);
      }
      const nextTargetInset = `${Math.round(targetOverlap)}px`;
      if (lastKeyboardTargetInset !== nextTargetInset) {
        lastKeyboardTargetInset = nextTargetInset;
        root.style.setProperty('--plip-keyboard-target-inset', nextTargetInset);
      }
      const travelBase = keyboardTravel > 0 ? keyboardTravel : Math.max(effectiveOverlap, restingHeight * 0.34);
      const progress = Math.min(1, Math.max(0, effectiveOverlap / Math.max(1, travelBase)));
      const nextProg = progress.toFixed(4);
      if (lastKeyboardProgress !== nextProg) {
        lastKeyboardProgress = nextProg;
        root.style.setProperty('--plip-keyboard-progress', nextProg);
      }

      if (keyboardVisible || (ios && native && effectiveOverlap > 1)) {
        if (ios && !isOpen) {
          isOpen = true;
          root.dataset.iosKeyboard = '';
        }
        const nextKeyboardHeight = `${Math.round(effectiveVisibleHeight)}px`;
        if (lastKeyboardHeight !== nextKeyboardHeight) {
          lastKeyboardHeight = nextKeyboardHeight;
          root.style.setProperty('--plip-keyboard-height', nextKeyboardHeight);
        }
        const nextKeyboardOffsetTop = `${viewport.offsetTop}px`;
        if (lastKeyboardOffsetTop !== nextKeyboardOffsetTop) {
          lastKeyboardOffsetTop = nextKeyboardOffsetTop;
          root.style.setProperty('--plip-keyboard-offset-top', nextKeyboardOffsetTop);
        }
      } else if (isOpen || lastKeyboardHeight || lastKeyboardOffsetTop) {
        if (isOpen) {
          isOpen = false;
          delete root.dataset.iosKeyboard;
        }
        if (lastKeyboardHeight) {
          lastKeyboardHeight = '';
          root.style.removeProperty('--plip-keyboard-height');
        }
        if (lastKeyboardOffsetTop) {
          lastKeyboardOffsetTop = '';
          root.style.removeProperty('--plip-keyboard-offset-top');
        }
      }
    } else if (isOpen || isMobileOpen) {
      clearKeyboardGeometry();
    }

    if (chat && chatMetrics && chatMetrics.el === chat) {
      const hasNativeTravel = Boolean(ios && keyboardMotion && keyboardTravel > 0);
      const overlap = hasNativeTravel ? movingOverlap : keyboardVisible ? rawOverlap : 0;
      if (ios && native && overlap > 0) {
        const inset = Math.max(0, chatMetrics.chatBottomRelApp - restingHeight + overlap);
        if (chatMode !== 'native') {
          if (chatMode === 'web') delete chat.dataset.keyboardChatActive;
          chat.dataset.keyboardChatNative = '';
          chatMode = 'native';
        }
        const travel = hasNativeTravel ? keyboardTravel : restingHeight * 0.38;
        const progress = Math.min(1, overlap / Math.max(overlap, travel));
        const nextProgress = progress.toFixed(4);
        if (lastChatProgress !== nextProgress) {
          lastChatProgress = nextProgress;
          chat.style.setProperty('--plip-chat-keyboard-progress', nextProgress);
        }
        const isEdgeSlide = Boolean(keyboardMotion && (keyboardMotion.from === 0 || keyboardMotion.target === 0));
        if (motionRunning && isEdgeSlide) {
          // GPU-only translate3d lift during open/close keyboard slide; when resizing an already-open
          // keyboard (e.g. EN ↔ 中文 candidate bar ↔ Emoji), update inset directly so messages never flash.
          if (!chatMoving) {
            chatMoving = true;
            chat.dataset.keyboardChatMoving = '';
          }
          const shift = Math.max(0, inset);
          const nextShift = `${shift.toFixed(1)}px`;
          if (lastChatShift !== nextShift) {
            lastChatShift = nextShift;
            chat.style.setProperty('--plip-chat-shift-y', nextShift);
          }
        } else {
          if (chatMoving) {
            chatMoving = false;
            delete chat.dataset.keyboardChatMoving;
            if (lastChatShift) {
              chat.style.removeProperty('--plip-chat-shift-y');
              lastChatShift = '';
            }
          }
          const nextInset = `${inset}px`;
          if (lastChatInset !== nextInset) {
            lastChatInset = nextInset;
            chat.style.setProperty('--plip-chat-inset', nextInset);
          }
        }
      } else if ((!ios || !native) && keyboardVisible) {
        const keyboardTop = viewport.offsetTop + visibleHeight;
        const currentChatBottom = chatMetrics.chatBottom - (window.scrollY - chatMetrics.scrollY);
        const inset = Math.max(0, currentChatBottom - keyboardTop);
        if (chatMode !== 'web') {
          if (chatMode === 'native') delete chat.dataset.keyboardChatNative;
          chat.dataset.keyboardChatActive = '';
          chatMode = 'web';
        }
        const nextInset = `${inset}px`;
        if (lastChatInset !== nextInset) {
          lastChatInset = nextInset;
          chat.style.setProperty('--plip-chat-inset', nextInset);
        }
      } else if (!editor) {
        setChat(null);
      } else {
        clearChatStyles(chat);
      }
    } else if (chat && !editor) {
      setChat(null);
    }

    // Keep focused inputs comfortably clear of both the keyboard top edge (including
    // iOS WKWebView's ^ v ✓ accessory bar) and sticky top navigation headers.
    const shouldRevealEditor = keyboardVisible && targetOverlap > 80 && editor && !editor.closest('[data-keyboard-composer]');
    if (shouldRevealEditor) {
      const scroll = findVerticalScrollContainer(editor);
      if (scroll && (editor !== lastScrolledEditor || Math.abs(targetOverlap - lastScrollKeyboardInset) > 12)) {
        lastScrolledEditor = editor;
        lastScrollKeyboardInset = targetOverlap;
        const field = editor.getBoundingClientRect();
        const bounds = scroll.getBoundingClientRect();
        const pinnedOffset = isPinned ? viewport.pageTop : 0;
        const keyboardTop = ios && native
          ? appBaseTop + pinnedOffset + restingHeight - targetOverlap
          : viewport.offsetTop + visibleHeight;
        const safeBottom = Math.min(bounds.bottom, keyboardTop) - 32;
        const safeTop = bounds.top + 20;
        if (field.bottom > safeBottom) {
          scroll.scrollTo({ top: scroll.scrollTop + (field.bottom - safeBottom), behavior: 'smooth' });
        } else if (field.top < safeTop) {
          scroll.scrollTo({ top: Math.max(0, scroll.scrollTop - (safeTop - field.top)), behavior: 'smooth' });
        }
      }
    } else if (!editor) {
      lastScrolledEditor = null;
      lastScrollKeyboardInset = 0;
    }

    if (time < watchUntil) schedule();
    else if (nativeOverlap === 0 && movingOverlap === 0) keyboardTravel = 0;
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync);
  }

  function scheduleWithMetrics() {
    metricsDirty = true;
    schedule();
  }

  function trackFocus(event: FocusEvent) {
    const isTextControl = isEditableTextEntry(event.target);
    if (event.type === 'focusin') {
      if (!isTextControl) {
        // Non-text controls (buttons, tabs, links) never summon the software keyboard;
        // only sync once if a keyboard session is already active.
        if (isOpen || isMobileOpen || isPinned || chat !== null || keyboardMotion !== null) {
          schedule();
        }
        return;
      }
      if (native) watchUntil = performance.now() + 550;
      metricsDirty = true;
      schedule();
      return;
    }

    // focusout: only watch/sync when leaving a real text-entry control or while a keyboard is active.
    if (!isTextControl && !isOpen && !isMobileOpen && !isPinned && chat === null && !keyboardMotion) {
      return;
    }
    if (native && (isTextControl || isOpen || isMobileOpen)) {
      watchUntil = performance.now() + 550;
    }
    schedule();
  }

  function updateNativeOverlap(event: Event) {
    const { detail } = event as CustomEvent<NativeKeyboardFrame>;
    if (!detail || !Number.isFinite(detail.overlap) || detail.overlap < 0) return;
    const { overlap, duration, curve } = detail;
    const now = performance.now();
    const effectiveDuration = iosKeyboardDurationMs(duration, curve);
    if (keyboardMotion?.target !== overlap) {
      const from = getOverlapAt(now);
      keyboardTravel = from > 0 ? Math.max(keyboardTravel, overlap, from) : overlap;
      keyboardMotion = { from, target: overlap, start: now, duration: effectiveDuration, curve };
      metricsDirty = true;
    }
    watchUntil = Math.max(watchUntil, now + effectiveDuration + 180);
    schedule();
  }

  // Native iMessage-like swipe-down dismissal when dragging inside a scroll area while the keyboard is open.
  let dismissTouch: { id: number; startX: number; startY: number } | null = null;
  function onTouchStart(event: TouchEvent) {
    if (!isMobileOpen || event.touches.length !== 1) {
      dismissTouch = null;
      return;
    }
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target || target.closest(TEXT_ENTRY) || target.closest('[data-keyboard-composer]')) {
      dismissTouch = null;
      return;
    }
    const inScrollable = Boolean(
      target.closest('[data-keyboard-scroll], [data-keyboard-chat], .plip-content-scroll, .plip-drawer-scroll-body'),
    );
    if (!inScrollable) {
      dismissTouch = null;
      return;
    }
    const t = event.touches[0];
    dismissTouch = { id: t.identifier, startX: t.clientX, startY: t.clientY };
  }

  function onTouchMove(event: TouchEvent) {
    if (!dismissTouch || !isMobileOpen) return;
    const touch = Array.from(event.touches).find((t) => t.identifier === dismissTouch?.id);
    if (!touch) return;
    const dy = touch.clientY - dismissTouch.startY;
    const dx = Math.abs(touch.clientX - dismissTouch.startX);
    if (dy > 32 && dy > dx * 1.3) {
      dismissTouch = null;
      const active = document.activeElement;
      if (isEditableTextEntry(active)) {
        active.blur();
      }
    }
  }

  function onTouchEnd() {
    dismissTouch = null;
  }

  viewport.addEventListener('resize', scheduleWithMetrics, { passive: true });
  viewport.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', scheduleWithMetrics, { passive: true });
  window.addEventListener('orientationchange', scheduleWithMetrics, { passive: true });
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('plip:ios-keyboard', updateNativeOverlap);
  document.addEventListener('focusin', trackFocus);
  document.addEventListener('focusout', trackFocus);
  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchmove', onTouchMove, { passive: true });
  document.addEventListener('touchend', onTouchEnd, { passive: true });
  document.addEventListener('touchcancel', onTouchEnd, { passive: true });
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener('resize', scheduleWithMetrics);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', scheduleWithMetrics);
    window.removeEventListener('orientationchange', scheduleWithMetrics);
    window.removeEventListener('scroll', schedule);
    window.removeEventListener('plip:ios-keyboard', updateNativeOverlap);
    document.removeEventListener('focusin', trackFocus);
    document.removeEventListener('focusout', trackFocus);
    document.removeEventListener('touchstart', onTouchStart);
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('touchcancel', onTouchEnd);
    if (chat) clearChatStyles(chat);
    clearKeyboardGeometry();
    unpinApp();
  };
}
