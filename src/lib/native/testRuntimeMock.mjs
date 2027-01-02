// Shared window/navigator runtime stub helper for Node unit tests.

export function mockRuntime(t, { windowValue, navigatorValue }) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  if (windowValue === undefined) {
    delete globalThis.window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      value: windowValue,
      configurable: true,
      writable: true,
    });
  }

  if (navigatorValue !== undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      value: navigatorValue,
      configurable: true,
      writable: true,
    });
  }

  t.after(() => {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete globalThis.window;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete globalThis.navigator;
    }
  });
}
