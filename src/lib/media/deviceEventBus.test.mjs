import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEVICE_BUS_EVENT,
  ensureDeviceBusConnected,
  getDeviceBusSnapshot,
  shouldPauseDeviceBusWhenHidden,
  startDeviceEventBus,
  stopDeviceEventBus,
} from './deviceEventBus.ts';
import {
  canRequestDesktopLiveTts,
  encodeEncryptedLiveTtsResponse,
  requestDesktopLiveTts,
} from './liveDesktopTts.ts';

test('shouldPauseDeviceBusWhenHidden keeps desktop, mobile, and web clients online in background', () => {
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'desktop', platform: 'macos' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'desktop', platform: 'windows' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'mobile', platform: 'ios' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'mobile', platform: 'android' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'web', platform: 'ios' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'web', platform: 'android' }), false);
  assert.equal(shouldPauseDeviceBusWhenHidden({ role: 'web', platform: 'web' }), false);
});

test('mobile device bus stays connected and answers desktop live TTS requests while hidden', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevEventSource = globalThis.EventSource;
  const prevWebSocket = globalThis.WebSocket;
  const prevFetch = globalThis.fetch;
  const prevNavigator = globalThis.navigator;

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  let visibilityState = 'visible';
  Object.defineProperty(docTarget, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  });

  const storage = new Map();
  const mockWindow = Object.assign(winTarget, {
    location: {
      hostname: 'tauri.localhost',
      protocol: 'http:',
      origin: 'http://tauri.localhost',
      pathname: '/',
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  });

  const sockets = [];
  const emitted = [];

  class FakeEventSource extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    onopen = null;
    onerror = null;
    constructor(url) {
      super();
      this.url = url;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(
          Object.assign(new Event('plip-upgrade'), {
            data: JSON.stringify({ transport: 'ws', path: '/api/device-events/ws' }),
          }),
        );
      });
    }
    close() {
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    sent = [];
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === FakeWebSocket.CLOSED) return;
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      });
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  const secret = 'mobile-bg-test-secret';
  globalThis.window = mockWindow;
  globalThis.document = docTarget;
  globalThis.EventSource = FakeEventSource;
  globalThis.WebSocket = FakeWebSocket;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
  });
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    emitted.push(parsed);
    if (parsed.type === 'tts.request') {
      const reqId = parsed.payload?.reqId;
      const wire = await encodeEncryptedLiveTtsResponse(secret, {
        reqId,
        ok: true,
        audioBase64: Buffer.from('FAKE_MP3').toString('base64'),
        mime: 'audio/mpeg',
      });
      queueMicrotask(() => {
        sockets.at(-1)?.onmessage?.({
          data: JSON.stringify({
            event: {
              type: 'tts.response',
              device: 'dev_desktop_1',
              ts: Date.now(),
              payload: wire,
            },
          }),
        });
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    startDeviceEventBus({
      provider: 'webdav',
      accountId: 'user@example.com',
      secret,
      role: 'mobile',
      platform: 'ios',
      capabilities: [],
      origin: 'https://plip.ycheung.cn',
    });

    const connected = await ensureDeviceBusConnected(1000);
    assert.equal(connected, true);
    assert.equal(sockets.length, 1);

    // Desktop announces itself online with live_tts capability.
    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: {
          type: 'device.presence',
          device: 'dev_desktop_1',
          ts: Date.now(),
          payload: {
            online: true,
            role: 'desktop',
            platform: 'macos',
            capabilities: ['live_tts', 'live_translation'],
          },
        },
      }),
    });

    assert.equal(getDeviceBusSnapshot().hasLiveTtsDesktop, true);
    assert.equal(canRequestDesktopLiveTts(), true);

    // Move mobile app to background (visibilitychange -> hidden + pagehide).
    visibilityState = 'hidden';
    docTarget.dispatchEvent(new Event('visibilitychange'));
    winTarget.dispatchEvent(new Event('pagehide'));

    // Mobile MUST stay connected and MUST NOT broadcast online: false.
    assert.equal(getDeviceBusSnapshot().connected, true);
    assert.equal(sockets[0].readyState, FakeWebSocket.OPEN);
    assert.equal(
      emitted.some((ev) => ev.type === 'device.presence' && ev.payload?.online === false),
      false,
    );

    // Live desktop TTS request in background succeeds end-to-end.
    const ttsResult = await requestDesktopLiveTts({
      text: 'Testing background desktop TTS',
      voice: 'news-female',
      skipLan: true,
    });
    assert.equal(ttsResult.transport, 'bus');
    assert.equal(ttsResult.audioBase64, Buffer.from('FAKE_MP3').toString('base64'));
    assert.equal(ttsResult.mime, 'audio/mpeg');

    // Also verify incoming events still dispatch while hidden.
    let sawEvent = false;
    const onBus = () => { sawEvent = true; };
    winTarget.addEventListener(DEVICE_BUS_EVENT, onBus);
    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: {
          type: 'job.progress',
          device: 'dev_desktop_1',
          ts: Date.now(),
          payload: { jobId: 'job_1', stage: 'running', progress: 0.5 },
        },
      }),
    });
    winTarget.removeEventListener(DEVICE_BUS_EVENT, onBus);
    assert.equal(sawEvent, true);

    // Simulate a sudden mobile network drop while STILL in the background:
    // ensureDeviceBusConnected must reconnect cleanly even when hidden.
    sockets[0].readyState = FakeWebSocket.CLOSED;
    sockets[0].onclose?.();
    assert.equal(getDeviceBusSnapshot().connected, false);
    const recovered = await ensureDeviceBusConnected(1000);
    assert.equal(recovered, true);
    assert.equal(getDeviceBusSnapshot().connected, true);
    assert.equal(sockets.length, 2);

    // Web client stays connected on visibilitychange -> hidden (tab switch)
    // and only tears down on a genuine non-persisted pagehide (tab close).
    stopDeviceEventBus();
    emitted.length = 0;
    visibilityState = 'visible';
    startDeviceEventBus({
      provider: 'webdav',
      accountId: 'user@example.com',
      secret,
      role: 'web',
      platform: 'web',
      capabilities: [],
      origin: 'https://plip.ycheung.cn',
    });
    assert.equal(await ensureDeviceBusConnected(1000), true);
    visibilityState = 'hidden';
    docTarget.dispatchEvent(new Event('visibilitychange'));
    assert.equal(getDeviceBusSnapshot().connected, true);
    assert.equal(
      emitted.some((ev) => ev.type === 'device.presence' && ev.payload?.online === false),
      false,
    );

    // Persisted pagehide (bfcache) keeps connection; non-persisted pagehide tears down.
    const persistedHide = Object.assign(new Event('pagehide'), { persisted: true });
    winTarget.dispatchEvent(persistedHide);
    assert.equal(getDeviceBusSnapshot().connected, true);

    const unloadHide = Object.assign(new Event('pagehide'), { persisted: false });
    winTarget.dispatchEvent(unloadHide);
    assert.equal(getDeviceBusSnapshot().connected, false);
    assert.equal(
      emitted.some((ev) => ev.type === 'device.presence' && ev.payload?.online === false),
      true,
    );
  } finally {
    stopDeviceEventBus();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.EventSource = prevEventSource;
    globalThis.WebSocket = prevWebSocket;
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: prevNavigator,
    });
  }
});
