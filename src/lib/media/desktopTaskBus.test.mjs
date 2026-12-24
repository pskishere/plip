import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDeviceEventBus } from '../../../server/device-events.mjs';
import {
  emitDeviceEvent,
  getDeviceBusSnapshot,
  startDeviceEventBus,
  stopDeviceEventBus,
  subscribeDeviceBus,
} from './deviceEventBus.ts';

/** Minimal streaming-fetch EventSource for Node tests. */
class NodeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  onopen = null;
  onerror = null;
  onmessage = null;
  readyState = NodeEventSource.CONNECTING;
  #controller = new AbortController();
  #listeners = new Map();

  constructor(url) {
    this.url = url;
    void this.#run();
  }

  async #run() {
    try {
      const response = await fetch(this.url, { signal: this.#controller.signal });
      if (!response.ok || !response.body) {
        this.readyState = NodeEventSource.CLOSED;
        this.onerror?.();
        return;
      }
      this.readyState = NodeEventSource.OPEN;
      this.onopen?.();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let idx = buffer.indexOf('\n\n'); idx !== -1; idx = buffer.indexOf('\n\n')) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventName = 'message';
          const dataLines = [];
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          const event = new MessageEvent(eventName, { data: dataLines.join('\n') });
          this.onmessage?.(event);
          for (const listener of this.#listeners.get(eventName) ?? []) listener(event);
        }
      }
      this.readyState = NodeEventSource.CLOSED;
    } catch {
      if (this.readyState !== NodeEventSource.CLOSED) {
        this.readyState = NodeEventSource.CLOSED;
        this.onerror?.();
      }
    }
  }

  addEventListener(type, listener) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.#listeners.get(type)?.delete(listener);
  }

  close() {
    this.readyState = NodeEventSource.CLOSED;
    this.#controller.abort();
  }
}

function waitFor(predicate, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch {
        // retry until timeout
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error('timed out waiting for condition'));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('deviceEventBus exchanges presence, job requests, progress, and completions with a live SSE peer', async (t) => {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const server = http.createServer((req, res) => {
    void bus.handle(req, res, new URL(req.url, 'http://127.0.0.1'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const originalEventSource = globalThis.EventSource;
  const originalWindow = globalThis.window;
  const target = new EventTarget();
  globalThis.EventSource = NodeEventSource;
  globalThis.window = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    location: { hostname: '127.0.0.1' },
    navigator: { onLine: true, userAgent: 'node-test' },
  };

  let peer;
  t.after(() => {
    peer?.close();
    stopDeviceEventBus();
    bus.close();
    server.close();
    globalThis.EventSource = originalEventSource;
    globalThis.window = originalWindow;
  });

  startDeviceEventBus({
    provider: 'dropbox',
    accountId: 'acct-1',
    secret: 'bus-secret',
    role: 'desktop',
    platform: 'macOS',
    capabilities: ['youtube_transcript'],
    origin,
  });
  await waitFor(() => getDeviceBusSnapshot().connected);
  const channel = getDeviceBusSnapshot().channelId;
  assert.match(channel, /^[a-f0-9]{64}$/);

  // Outbound: peer receives desktop presence and job completion.
  const peerEvents = [];
  peer = new NodeEventSource(
    `${origin}/api/device-events/stream?channel=${encodeURIComponent(channel)}&device=phone-1`,
  );
  peer.onmessage = (event) => {
    try {
      peerEvents.push(JSON.parse(event.data));
    } catch {
      // ignore non-JSON frame
    }
  };
  await waitFor(() => peerEvents.some((event) => event.type === 'device.presence'));

  const sent = await emitDeviceEvent('job.completed', {
    jobId: 'job-1',
    kind: 'book_translation',
    bookId: 'book-1',
  });
  assert.equal(sent, true);
  await waitFor(() =>
    peerEvents.some((event) => event.type === 'job.completed' && event.payload?.jobId === 'job-1'),
  );
  const completed = peerEvents.find((event) => event.type === 'job.completed');
  assert.equal(completed.payload.kind, 'book_translation');
  assert.equal(completed.payload.bookId, 'book-1');

  // Inbound: peer job request and progress arrive as DOM events and update snapshot state.
  const seen = [];
  target.addEventListener('plip:device-event', (event) => seen.push(event.detail));

  const postPeer = (type, payload) =>
    fetch(`${origin}/api/device-events/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, device: 'phone-1', type, payload }),
    });

  const reqRes = await postPeer('job.requested', {
    jobId: 'job-2',
    kind: 'book_translation',
    bookId: 'book-2',
  });
  assert.equal(reqRes.status, 200);
  await waitFor(() =>
    seen.some((event) => event.type === 'job.requested' && event.payload?.jobId === 'job-2'),
  );

  await postPeer('job.progress', { jobId: 'job-2', stage: 'translating', progress: 0.5 });
  await waitFor(() => seen.some((event) => event.type === 'job.progress'));
  assert.equal(getDeviceBusSnapshot().jobProgress['job-2'].stage, 'translating');

  // Local progress emissions also update this device's own snapshot for desktop tray UI.
  let notifications = 0;
  const unsubscribe = subscribeDeviceBus(() => { notifications += 1; });
  try {
    await emitDeviceEvent('job.progress', { jobId: 'job-local', stage: 'synthesizing', progress: 0.4, message: 'ch 2/5' });
    assert.equal(getDeviceBusSnapshot().jobProgress['job-local']?.stage, 'synthesizing');
    assert.equal(getDeviceBusSnapshot().jobProgress['job-local']?.message, 'ch 2/5');
    const afterFirst = notifications;
    assert.equal(afterFirst, 1);

    // Identical progress payload should refresh timestamp in place without notifying React subscribers.
    await emitDeviceEvent('job.progress', { jobId: 'job-local', stage: 'synthesizing', progress: 0.4, message: 'ch 2/5' });
    assert.equal(notifications, afterFirst);

    await emitDeviceEvent('job.completed', { jobId: 'job-local', kind: 'book_audiobook', bookId: 'book-1' });
    assert.equal(getDeviceBusSnapshot().jobProgress['job-local'], undefined);
    assert.equal(notifications, afterFirst + 1);
  } finally {
    unsubscribe();
  }
});
