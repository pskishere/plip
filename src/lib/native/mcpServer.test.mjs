import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildLocalMcpClientConfig,
  getLocalMcpStatus,
  isLocalMcpSupported,
  startLocalMcpServer,
  stopLocalMcpServer,
} from './mcpServer.ts';
import { mockRuntime } from './testRuntimeMock.mjs';

test('isLocalMcpSupported returns false outside Tauri and on mobile runtimes, true on desktop Tauri', (t) => {
  // Node / no window
  mockRuntime(t, {
    windowValue: undefined,
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });
  assert.equal(isLocalMcpSupported(), false);

  // Browser web app (no __TAURI_INTERNALS__)
  Object.defineProperty(globalThis, 'window', {
    value: {},
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalMcpSupported(), false);

  // Desktop Tauri (macOS, Windows, Linux)
  Object.defineProperty(globalThis, 'window', {
    value: { __TAURI_INTERNALS__: {} },
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalMcpSupported(), true);

  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 0 },
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalMcpSupported(), true);

  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', maxTouchPoints: 0 },
    configurable: true,
    writable: true,
  });
  assert.equal(isLocalMcpSupported(), true);

  // Mobile Tauri: iPhone, iPad, iPadOS desktop-UA, Android
  for (const mobileNav of [
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5 },
  ]) {
    Object.defineProperty(globalThis, 'navigator', {
      value: mobileNav,
      configurable: true,
      writable: true,
    });
    assert.equal(isLocalMcpSupported(), false, `expected unsupported for UA ${mobileNav.userAgent}`);
  }
});

test('fallback behavior outside Tauri and on mobile returns stopped status or throws mcp_desktop_only', async (t) => {
  mockRuntime(t, {
    windowValue: undefined,
    navigatorValue: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', maxTouchPoints: 0 },
  });

  const expectedStopped = {
    running: false,
    endpoint: null,
    port: null,
    token: null,
    allowWrites: false,
  };

  assert.deepEqual(await getLocalMcpStatus(), expectedStopped);
  assert.deepEqual(await stopLocalMcpServer(), expectedStopped);
  await assert.rejects(startLocalMcpServer(), /mcp_desktop_only/);
  await assert.rejects(
    startLocalMcpServer({ port: 41234, allowWrites: true }),
    /mcp_desktop_only/,
  );

  // Mobile Tauri also falls back cleanly without invoking native desktop commands
  Object.defineProperty(globalThis, 'window', {
    value: { __TAURI_INTERNALS__: {} },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5 },
    configurable: true,
    writable: true,
  });

  assert.deepEqual(await getLocalMcpStatus(), expectedStopped);
  assert.deepEqual(await stopLocalMcpServer(), expectedStopped);
  await assert.rejects(startLocalMcpServer(), /mcp_desktop_only/);
});

test('buildLocalMcpClientConfig returns null when stopped or incomplete, and Streamable HTTP JSON when running', () => {
  assert.equal(
    buildLocalMcpClientConfig({ running: false, endpoint: null, token: null }),
    null,
  );
  assert.equal(
    buildLocalMcpClientConfig({
      running: false,
      endpoint: 'http://127.0.0.1:43210/mcp',
      token: 'secret-token',
    }),
    null,
  );
  assert.equal(
    buildLocalMcpClientConfig({
      running: true,
      endpoint: 'http://127.0.0.1:43210/mcp',
      token: null,
    }),
    null,
  );
  assert.equal(
    buildLocalMcpClientConfig({
      running: true,
      endpoint: '   ',
      token: 'secret-token',
    }),
    null,
  );
  assert.equal(
    buildLocalMcpClientConfig({
      running: true,
      endpoint: 'http://127.0.0.1:43210/mcp',
      token: '   ',
    }),
    null,
  );

  const snippet = buildLocalMcpClientConfig({
    running: true,
    endpoint: 'http://127.0.0.1:43210/mcp',
    token: '0123456789abcdef',
  });
  assert.ok(typeof snippet === 'string' && snippet.includes('\n'));
  assert.deepEqual(JSON.parse(snippet), {
    mcpServers: {
      plip: {
        url: 'http://127.0.0.1:43210/mcp',
        headers: {
          Authorization: 'Bearer 0123456789abcdef',
        },
      },
    },
  });
});
