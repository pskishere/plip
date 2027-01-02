import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasDesktopOverlayTitlebar,
  hasMacOverlayTitlebar,
  hasWindowsCustomTitlebar,
  isAndroidRuntime,
  isIosRuntime,
  isTauriApp,
  isWindowsRuntime,
} from './runtimeEnv.ts';
import { mockRuntime } from './testRuntimeMock.mjs';

test('overlay titlebar detection distinguishes macOS, Windows, Linux, mobile, and web runtimes', (t) => {
  // Web browser on Windows must NOT activate the native Tauri custom titlebar.
  mockRuntime(t, {
    windowValue: {},
    navigatorValue: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0',
      maxTouchPoints: 0,
    },
  });
  assert.equal(isTauriApp(), false);
  assert.equal(isWindowsRuntime(), false);
  assert.equal(hasWindowsCustomTitlebar(), false);
  assert.equal(hasMacOverlayTitlebar(), false);
  assert.equal(hasDesktopOverlayTitlebar(), false);

  // Windows Tauri desktop (mouse & touch 2-in-1s both enable the frameless custom titlebar).
  Object.defineProperty(globalThis, 'window', {
    value: { __TAURI_INTERNALS__: {} },
    configurable: true,
    writable: true,
  });
  for (const maxTouchPoints of [0, 10]) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/136.0.0.0',
        maxTouchPoints,
      },
      configurable: true,
      writable: true,
    });
    assert.equal(isTauriApp(), true);
    assert.equal(isWindowsRuntime(), true);
    assert.equal(hasWindowsCustomTitlebar(), true);
    assert.equal(hasMacOverlayTitlebar(), false);
    assert.equal(hasDesktopOverlayTitlebar(), true);
    assert.equal(isIosRuntime(), false);
    assert.equal(isAndroidRuntime(), false);
  }

  // macOS Tauri desktop.
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      maxTouchPoints: 0,
    },
    configurable: true,
    writable: true,
  });
  assert.equal(isWindowsRuntime(), false);
  assert.equal(hasWindowsCustomTitlebar(), false);
  assert.equal(hasMacOverlayTitlebar(), true);
  assert.equal(hasDesktopOverlayTitlebar(), true);

  // Linux Tauri desktop keeps standard window chrome.
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15',
      maxTouchPoints: 0,
    },
    configurable: true,
    writable: true,
  });
  assert.equal(isWindowsRuntime(), false);
  assert.equal(hasWindowsCustomTitlebar(), false);
  assert.equal(hasMacOverlayTitlebar(), false);
  assert.equal(hasDesktopOverlayTitlebar(), false);

  // iPadOS desktop-mode UA & Android Tauri never activate desktop titlebars.
  for (const mobileNav of [
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5 },
  ]) {
    Object.defineProperty(globalThis, 'navigator', {
      value: mobileNav,
      configurable: true,
      writable: true,
    });
    assert.equal(hasWindowsCustomTitlebar(), false);
    assert.equal(hasMacOverlayTitlebar(), false);
    assert.equal(hasDesktopOverlayTitlebar(), false);
  }
});
