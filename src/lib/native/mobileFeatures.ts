import { isAndroidRuntime, isIosRuntime } from './tauriBridge';

/**
 * Phones can still use online translation, cloud-synced translations,
 * read-aloud, and desktop-delegated jobs; only heavy on-device ML compute
 * (local 1.35 GB MT / local TTS synthesis / desktop compute jobs) is kept off phones.
 */
export function isHandheldApp(): boolean {
  return isIosRuntime() || isAndroidRuntime();
}

export function translationEnabledOnThisDevice(): boolean {
  return true;
}

export function audiobookEnabledOnThisDevice(): boolean {
  return true;
}
