import { isAndroidRuntime, isIosRuntime } from './tauriBridge';

/**
 * The phone apps are focused on staying linked with the desktop app for now.
 * Translation and read-aloud are turned off there until those flows are wired
 * end to end, so the phone only keeps sync, devices and desktop tasks.
 */
export function isHandheldApp(): boolean {
  return isIosRuntime() || isAndroidRuntime();
}

export function translationEnabledOnThisDevice(): boolean {
  return !isHandheldApp();
}

export function audiobookEnabledOnThisDevice(): boolean {
  return !isHandheldApp();
}
