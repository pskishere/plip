import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDeviceEventBus } from '../../../server/device-events.mjs';
import {
  FakeWindow,
  NodeEventSource,
  deactivateDevice,
} from './taskFlowHarness.ts';
import {
  emitDeviceEvent,
  getDeviceBusSnapshot,
  startDeviceEventBus,
  stopDeviceEventBus,
} from './deviceEventBus.ts';

/**
 * The live half of the handoff.
 *
 * The queue tests cover what is stored; these cover what is said. The phone
 * announces a job on the bus, the desktop answers with progress, and both
 * directions run through the real client against the real server.
 *
 * The bus client keeps one connection per JavaScript realm, so the other
 * side of each conversation is a plain SSE reader here — the same wire
 * format the app speaks.
 */

async function startBus() {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    void bus.handle(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    async close() {
      bus.close();
      server.close();
    },
  };
}

/** A plain SSE reader, standing in for the other device. */
async function openPeer(origin, channel, device) {
  const controller = new AbortController();
  const response = await fetch(
    `${origin}/api/device-events/stream?channel=${encodeURIComponent(channel)}&device=${encodeURIComponent(device)}`,
    { signal: controller.signal },
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines = chunk
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());
          if (dataLines.length > 0) {
            try {
              events.push(JSON.parse(dataLines.join('\n')));
            } catch {
              // ignore malformed event
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // the reader was closed
    }
  })();
  return { events, close: () => controller.abort() };
}

function waitFor(predicate, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('timed out waiting for the condition'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('the app announces a job and a peer receives it on the live bus', async (t) => {
  const bus = await startBus();
  const originalEventSource = globalThis.EventSource;
  globalThis.EventSource = NodeEventSource;
  const fakeWindow = new FakeWindow();
  fakeWindow.install();

  t.after(() => {
    globalThis.EventSource = originalEventSource;
    stopDeviceEventBus();
    void bus.close();
    deactivateDevice();
  });

  startDeviceEventBus({
    provider: 'drive',
    accountId: 'acct-1',
    secret: 'bus-secret',
    role: 'desktop',
    platform: 'macOS',
    capabilities: ['youtube_transcript'],
    origin: bus.origin,
  });
  await waitFor(() => getDeviceBusSnapshot().connected);
  const channel = getDeviceBusSnapshot().channelId;
  assert.match(channel, /^[a-f0-9]{64}$/);

  const peer = await openPeer(bus.origin, channel, 'phone-1');

  // The desktop announces that it is online and able to work.
  await waitFor(() => peer.events.some((event) => event.type === 'device.presence'));

  // The worker announces a finished job the same way.
  const sent = await emitDeviceEvent('job.completed', {
    jobId: 'job-1',
    kind: 'book_translation',
    bookId: 'book-1',
  });
  assert.equal(sent, true, 'the event reaches the bus');

  await waitFor(() =>
    peer.events.some(
      (event) => event.type === 'job.completed' && event.payload?.jobId === 'job-1',
    ),
  );
  const received = peer.events.find((event) => event.type === 'job.completed');
  assert.equal(received.payload.kind, 'book_translation');
  assert.equal(received.payload.bookId, 'book-1');

  peer.close();
});

test('the app receives a job request from a peer and raises it as a DOM event', async (t) => {
  const bus = await startBus();
  const originalEventSource = globalThis.EventSource;
  globalThis.EventSource = NodeEventSource;
  const fakeWindow = new FakeWindow();
  fakeWindow.install();

  t.after(() => {
    globalThis.EventSource = originalEventSource;
    stopDeviceEventBus();
    void bus.close();
    deactivateDevice();
  });

  // The app is the desktop; it listens for what the phone asks for.
  startDeviceEventBus({
    provider: 'drive',
    accountId: 'acct-1',
    secret: 'bus-secret',
    role: 'desktop',
    platform: 'macOS',
    capabilities: ['youtube_transcript'],
    origin: bus.origin,
  });
  await waitFor(() => getDeviceBusSnapshot().connected);
  const channel = getDeviceBusSnapshot().channelId;

  const seen = [];
  fakeWindow.addEventListener('plip:device-event', (event) => {
    seen.push(event.detail);
  });

  // A phone announces a job over the wire.
  const response = await fetch(`${bus.origin}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'phone-1',
      type: 'job.requested',
      payload: { jobId: 'job-2', kind: 'book_translation', bookId: 'book-2' },
    }),
  });
  assert.equal(response.status, 200);

  await waitFor(() =>
    seen.some((event) => event.type === 'job.requested' && event.payload?.jobId === 'job-2'),
  );
  const request = seen.find((event) => event.type === 'job.requested');
  assert.equal(request.payload.kind, 'book_translation');

  // Progress from the peer also arrives, which is what the task list shows.
  await fetch(`${bus.origin}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'phone-1',
      type: 'job.progress',
      payload: { jobId: 'job-2', stage: 'translating', progress: 0.5 },
    }),
  });
  await waitFor(() => seen.some((event) => event.type === 'job.progress'));
  const progress = seen.find((event) => event.type === 'job.progress');
  assert.equal(progress.payload.progress, 0.5);
  assert.equal(getDeviceBusSnapshot().jobProgress['job-2'].stage, 'translating');
});
