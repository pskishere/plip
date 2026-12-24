import { isTauriApp } from './native/tauriBridge';

const TEXT_ENTRY = 'textarea, input:not([type]), input:is([type="text"], [type="search"], [type="email"], [type="password"], [type="tel"], [type="url"], [type="number"])';

interface NativeKeyboardFrame {
  overlap: number;
  duration: number;
  curve: number;
}

export function isIosDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function keyboardProgress(progress: number, curve: number) {
  if (curve === 1) return progress * progress;
  if (curve === 2) return 1 - (1 - progress) ** 2;
  if (curve === 3) return progress;
  return progress * progress * (3 - 2 * progress);
}

export function observeIosKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport || !isIosDevice()) return;

  const root = document.documentElement;
  const app = document.getElementById('root');
  const native = isTauriApp();
  root.dataset.ios = '';
  if (native) root.dataset.iosNative = '';
  let restingHeight = window.innerHeight;
  let restingWidth = window.innerWidth;
  let frame = 0;
  let isOpen = false;
  let watchUntil = 0;
  let keyboardMotion: { from: number; target: number; start: number; duration: number; curve: number } | null = null;
  let keyboardTravel = 0;
  let chat: HTMLElement | null = null;

  function setChat(next: HTMLElement | null) {
    if (chat === next) return;
    if (chat) {
      delete chat.dataset.keyboardChatActive;
      delete chat.dataset.keyboardChatNative;
      chat.style.removeProperty('--plip-chat-inset');
      chat.style.removeProperty('--plip-chat-keyboard-progress');
    }
    chat = next;
  }

  function clearKeyboardGeometry() {
    delete root.dataset.iosKeyboard;
    root.style.removeProperty('--plip-keyboard-height');
    root.style.removeProperty('--plip-keyboard-offset-top');
    isOpen = false;
  }

  function unpinApp() {
    delete root.dataset.iosKeyboardPinned;
    root.style.removeProperty('--plip-keyboard-page-top');
    root.style.removeProperty('--plip-keyboard-layout-height');
  }

  function getOverlapAt(time: number) {
    if (!keyboardMotion) return 0;
    const { from, target, start, duration, curve } = keyboardMotion;
    if (!duration || time >= start + duration) return target;
    const progress = keyboardProgress(Math.max(0, (time - start) / duration), curve);
    return from + (target - from) * progress;
  }

  function sync(time: number) {
    frame = 0;
    if (!viewport) return;
    const active = document.activeElement;
    const editor = active instanceof HTMLElement
      && active.matches(TEXT_ENTRY)
      && !active.matches('[readonly], :disabled') ? active : null;
    const atNormalScale = Math.abs(viewport.scale - 1) < 0.01;
    const nativeOverlap = keyboardMotion?.target ?? 0;
    const movingOverlap = atNormalScale && keyboardMotion ? getOverlapAt(time) : 0;

    if (restingWidth !== window.innerWidth || (!editor && !isOpen && !nativeOverlap && time >= watchUntil)) {
      restingWidth = window.innerWidth;
      restingHeight = window.innerHeight;
    } else if (!editor && !nativeOverlap && Math.abs(window.innerHeight - restingHeight) > 80) {
      // Live fold / unfold or Split View height change while keyboard is closed.
      restingHeight = window.innerHeight;
    }
    const visibleHeight = Math.min(viewport.height, restingHeight - nativeOverlap);
    const keyboardVisible = Boolean(editor || isOpen || nativeOverlap) && atNormalScale
      && restingHeight - visibleHeight > 80 && visibleHeight > 0;

    if (atNormalScale && (keyboardVisible || (native && (editor || time < watchUntil) && Math.abs(viewport.pageTop) > 0.5))) {
      root.dataset.iosKeyboardPinned = '';
      root.style.setProperty('--plip-keyboard-page-top', `${viewport.pageTop}px`);
      root.style.setProperty('--plip-keyboard-layout-height', `${restingHeight}px`);
    } else {
      unpinApp();
    }

    if (keyboardVisible) {
      isOpen = true;
      root.dataset.iosKeyboard = '';
      root.style.setProperty('--plip-keyboard-height', `${visibleHeight}px`);
      root.style.setProperty('--plip-keyboard-offset-top', `${viewport.offsetTop}px`);
    } else if (isOpen) {
      clearKeyboardGeometry();
    }

    if (editor || (chat && !chat.isConnected)) {
      setChat(editor?.closest('[data-keyboard-composer]')?.closest<HTMLElement>('[data-keyboard-chat]') ?? null);
    }
    if (chat) {
      const hasNativeTravel = Boolean(keyboardMotion && keyboardTravel > 0);
      const overlap = hasNativeTravel ? movingOverlap : keyboardVisible ? restingHeight - visibleHeight : 0;
      const keyboardTop = viewport.offsetTop + visibleHeight;
      const inset = native
        ? Math.max(0, chat.getBoundingClientRect().bottom - (app?.getBoundingClientRect().top ?? 0) - restingHeight + overlap)
        : Math.max(0, chat.getBoundingClientRect().bottom - keyboardTop);
      if (native && overlap > 0) {
        chat.dataset.keyboardChatNative = '';
        chat.style.setProperty('--plip-chat-inset', `${inset}px`);
        const travel = hasNativeTravel ? keyboardTravel : restingHeight * 0.38;
        const progress = Math.min(1, overlap / Math.max(overlap, travel));
        chat.style.setProperty('--plip-chat-keyboard-progress', progress.toFixed(4));
      } else if (!native && keyboardVisible) {
        chat.dataset.keyboardChatActive = '';
        chat.style.setProperty('--plip-chat-inset', `${inset}px`);
      } else if (!editor) {
        setChat(null);
      } else {
        delete chat.dataset.keyboardChatNative;
        delete chat.dataset.keyboardChatActive;
        chat.style.removeProperty('--plip-chat-inset');
        chat.style.removeProperty('--plip-chat-keyboard-progress');
      }
    }

    const scroll = editor?.closest<HTMLElement>('[data-keyboard-scroll]');
    if (keyboardVisible && editor && scroll) {
      const field = editor.getBoundingClientRect();
      const bounds = scroll.getBoundingClientRect();
      if (field.bottom > bounds.bottom - 8) scroll.scrollTop += field.bottom - bounds.bottom + 8;
      else if (field.top < bounds.top + 8) scroll.scrollTop -= bounds.top + 8 - field.top;
    }
    if (time < watchUntil) schedule();
    else if (nativeOverlap === 0 && movingOverlap === 0) keyboardTravel = 0;
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync);
  }

  function trackFocus() {
    if (native) watchUntil = performance.now() + 550;
    schedule();
  }

  function updateNativeOverlap(event: Event) {
    const { detail } = event as CustomEvent<NativeKeyboardFrame>;
    if (!detail || !Number.isFinite(detail.overlap) || detail.overlap < 0) return;
    const { overlap, duration, curve } = detail;
    const now = performance.now();
    if (keyboardMotion?.target !== overlap) {
      const from = getOverlapAt(now);
      keyboardTravel = from > 0 ? Math.max(keyboardTravel, overlap, from) : overlap;
      keyboardMotion = { from, target: overlap, start: now, duration, curve };
    }
    watchUntil = Math.max(watchUntil, now + duration + 180);
    schedule();
  }

  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('plip:ios-keyboard', updateNativeOverlap);
  document.addEventListener('focusin', trackFocus);
  document.addEventListener('focusout', trackFocus);
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    window.removeEventListener('scroll', schedule);
    window.removeEventListener('plip:ios-keyboard', updateNativeOverlap);
    document.removeEventListener('focusin', trackFocus);
    document.removeEventListener('focusout', trackFocus);
    setChat(null);
    clearKeyboardGeometry();
    unpinApp();
    delete root.dataset.iosNative;
    delete root.dataset.ios;
  };
}
