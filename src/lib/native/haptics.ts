import { invoke } from '@tauri-apps/api/core';
import { isAndroidRuntime, isIosRuntime } from './tauriBridge';

export type HapticKind =
  | 'selection'
  | 'light'
  | 'medium'
  | 'heavy'
  | 'success'
  | 'warning'
  | 'error';

interface AndroidMobileNativeBridge {
  haptic?: (kind: string) => void;
}

let lastHapticAt = 0;

/**
 * Fires a lightweight native tactile cue on iOS (UIKit feedback generators) and
 * Android (View.performHapticFeedback). Silent no-op on desktop and web.
 */
export function triggerHaptic(kind: HapticKind = 'selection'): void {
  if (typeof window === 'undefined') return;
  const now = performance.now();
  const minGap = kind === 'selection' ? 24 : 16;
  if (now - lastHapticAt < minGap) return;
  lastHapticAt = now;

  const androidBridge = (window as Window & { __plipMobileNative?: AndroidMobileNativeBridge }).__plipMobileNative;
  if (androidBridge?.haptic) {
    try {
      androidBridge.haptic(kind);
      return;
    } catch {
      // Ignore bridge errors on detached WebViews.
    }
  }

  if (isIosRuntime()) {
    void invoke('trigger_mobile_haptic', { kind }).catch(() => {});
  } else if (isAndroidRuntime() && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    const ms = kind === 'heavy' ? 18 : kind === 'medium' ? 12 : 6;
    try {
      navigator.vibrate(ms);
    } catch {
      // Ignore if vibration is disallowed.
    }
  }
}
