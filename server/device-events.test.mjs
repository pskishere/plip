import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDeviceEventBus } from './device-events.mjs';

class MockReq extends EventEmitter {
  constructor(method, body = null, headers = {}) {
    super();
    this.method = method;
    this.headers = { origin: 'https://plip.ycheung.cn', ...headers };
    this._body = body;
  }
  setTimeout() {}
  async *[Symbol.asyncIterator]() {
    if (this._body != null) {
      yield Buffer.from(typeof this._body === 'string' ? this._body : JSON.stringify(this._body));
    }
  }
}

class MockRes {
  constructor() {
    this.status = 0;
    this.headers = {};
    this.chunks = [];
    this.writableEnded = false;
    this.destroyed = false;
    this.writableLength = 0;
  }
  setTimeout() {}
  writeHead(status, headers = {}) {
    this.status = status;
    this.headers = headers;
  }
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  end(chunk = '') {
    if (chunk) this.chunks.push(String(chunk));
    this.writableEnded = true;
  }
  destroy() {
    this.destroyed = true;
    this.writableEnded = true;
  }
  parseFrames() {
    const joined = this.chunks.join('');
    const out = [];
    for (const block of joined.split('\n\n')) {
      const lines = block.split('\n');
      const dataLine = lines.find((line) => line.startsWith('data: '));
      if (!dataLine) continue;
      const eventLine = lines.find((line) => line.startsWith('event: '));
      const idLine = lines.find((line) => line.startsWith('id: '));
      out.push({
        event: eventLine ? eventLine.slice(7) : undefined,
        id: idLine ? idLine.slice(4) : undefined,
        data: JSON.parse(dataLine.slice(6)),
      });
    }
    return out;
  }
  parseEvents() {
    return this.parseFrames().map((frame) => frame.data);
  }
}

test('device-events keeps SSE-connected desktop online past TTL and refreshes peers, then evicts on close', async () => {
  const bus = createDeviceEventBus({
    heartbeatMs: 30,
    presenceTtlMs: 70,
    presenceRefreshMs: 50,
  });
  const channel = 'a'.repeat(64);

  try {
    // 1. Desktop opens SSE stream and sends initial presence once.
    const desktopReq = new MockReq('GET');
    const desktopRes = new MockRes();
    await bus.handle(
      desktopReq,
      desktopRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_desktop`),
    );
    assert.equal(desktopRes.status, 200);

    const emitRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'device.presence',
        payload: { online: true, role: 'desktop', platform: 'macos', name: 'Mac', capabilities: [] },
      }),
      emitRes,
      new URL('https://plip.ycheung.cn/api/device-events/emit'),
    );
    assert.equal(emitRes.status, 200);

    // 2. Phone connects and immediately gets desktop's presence.
    const phoneReq = new MockReq('GET');
    const phoneRes = new MockRes();
    await bus.handle(
      phoneReq,
      phoneRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone`),
    );
    assert.equal(phoneRes.status, 200);
    const initialEvents = phoneRes.parseEvents();
    assert.equal(initialEvents.length, 1);
    assert.equal(initialEvents[0].device, 'dev_desktop');
    assert.equal(initialEvents[0].payload.online, true);

    // 3. Desktop stops sending JS presence (e.g. macOS background timer throttling).
    // Wait longer than presenceTtlMs (70ms) and presenceRefreshMs (50ms).
    await new Promise((r) => setTimeout(r, 120));

    // Server heartbeat must have refreshed desktop's presence to the connected phone.
    const refreshedEvents = phoneRes.parseEvents().filter(
      (ev) => ev.device === 'dev_desktop' && ev.type === 'device.presence' && ev.payload.online === true,
    );
    assert.ok(
      refreshedEvents.length >= 2,
      `expected server to re-broadcast live SSE desktop presence, got ${refreshedEvents.length}`,
    );

    // A second phone connecting after TTL must still immediately see the desktop online.
    const phone2Req = new MockReq('GET');
    const phone2Res = new MockRes();
    await bus.handle(
      phone2Req,
      phone2Res,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone2`),
    );
    const phone2Events = phone2Res.parseEvents();
    assert.ok(phone2Events.length >= 1);
    assert.equal(phone2Events[0].device, 'dev_desktop');
    assert.equal(phone2Events[0].payload.online, true);

    // 4. Desktop actually closes its SSE socket -> peers immediately get online: false.
    desktopReq.emit('close');
    const finalPhoneEvents = phoneRes.parseEvents();
    const last = finalPhoneEvents[finalPhoneEvents.length - 1];
    assert.equal(last.device, 'dev_desktop');
    assert.equal(last.payload.online, false);
  } finally {
    bus.close();
  }
});

test('device-events relays encrypted live translate.request / translate.response up to 60 KiB while keeping 4 KiB cap on control events', async () => {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const channel = 'b'.repeat(64);

  try {
    const desktopReq = new MockReq('GET');
    const desktopRes = new MockRes();
    await bus.handle(
      desktopReq,
      desktopRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_desktop`),
    );
    const phoneReq = new MockReq('GET');
    const phoneRes = new MockRes();
    await bus.handle(
      phoneReq,
      phoneRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone`),
    );

    // 12 KiB encrypted translate.request passes and reaches desktop.
    const bigCiphertext = 'x'.repeat(12 * 1024);
    const reqEmitRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_phone',
        type: 'translate.request',
        payload: { reqId: 'lt_1', iv: 'AAAAAAAAAAAAAAAA', ct: bigCiphertext },
      }),
      reqEmitRes,
      new URL('https://plip.ycheung.cn/api/device-events/emit'),
    );
    assert.equal(reqEmitRes.status, 200);
    const desktopEvents = desktopRes.parseEvents();
    assert.equal(desktopEvents.length, 1);
    assert.equal(desktopEvents[0].type, 'translate.request');
    assert.equal(desktopEvents[0].payload.ct.length, 12 * 1024);

    // 12 KiB encrypted translate.response passes and reaches phone.
    const resEmitRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'translate.response',
        payload: { reqId: 'lt_1', iv: 'AAAAAAAAAAAAAAAA', ct: bigCiphertext },
      }),
      resEmitRes,
      new URL('https://plip.ycheung.cn/api/device-events/emit'),
    );
    assert.equal(resEmitRes.status, 200);
    const phoneEvents = phoneRes.parseEvents();
    assert.equal(phoneEvents.length, 1);
    assert.equal(phoneEvents[0].type, 'translate.response');

    // Control event > 4 KiB is still rejected with 413.
    const hugeControlRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_phone',
        type: 'library.updated',
        payload: { padding: 'z'.repeat(5000) },
      }),
      hugeControlRes,
      new URL('https://plip.ycheung.cn/api/device-events/emit'),
    );
    assert.equal(hugeControlRes.status, 413);

    // 120 KiB encrypted live tts.response passes (within 256 KiB cap) and is NOT stored in replay buffer.
    const ttsCiphertext = 'a'.repeat(120 * 1024);
    const ttsResEmit = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'tts.response',
        payload: { reqId: 'ltts_1', iv: 'AAAAAAAAAAAAAAAA', ct: ttsCiphertext },
      }),
      ttsResEmit,
      new URL('https://plip.ycheung.cn/api/device-events/emit'),
    );
    assert.equal(ttsResEmit.status, 200);
    const ttsBody = JSON.parse(ttsResEmit.chunks.join(''));
    assert.equal(ttsBody.id, undefined);
    const updatedPhoneEvents = phoneRes.parseEvents();
    assert.equal(updatedPhoneEvents.at(-1)?.type, 'tts.response');
    assert.equal(updatedPhoneEvents.at(-1)?.payload.ct.length, 120 * 1024);
  } finally {
    bus.close();
  }
});

test('device-events assigns monotonic SSE ids and replays missed non-presence events via query or Last-Event-ID header', async () => {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const channel = 'c'.repeat(64);
  const emitUrl = new URL('https://plip.ycheung.cn/api/device-events/emit');

  try {
    // Preflight CORS allows Last-Event-ID for EventSource auto-reconnects.
    const optRes = new MockRes();
    await bus.handle(new MockReq('OPTIONS'), optRes, new URL(`https://plip.ycheung.cn/api/device-events/stream`));
    assert.equal(optRes.status, 204);
    assert.ok(String(optRes.headers['Access-Control-Allow-Headers'] ?? '').includes('Last-Event-ID'));

    // Connect desktop and phone.
    const desktopReq = new MockReq('GET');
    const desktopRes = new MockRes();
    await bus.handle(
      desktopReq,
      desktopRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_desktop`),
    );
    const phoneReq = new MockReq('GET');
    const phoneRes = new MockRes();
    await bus.handle(
      phoneReq,
      phoneRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone`),
    );

    // Presence is NOT given an id and is NOT stored in the replay ring.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'device.presence',
        payload: { online: true, role: 'desktop', platform: 'macos', name: 'Mac', capabilities: [] },
      }),
      new MockRes(),
      emitUrl,
    );

    // Event #1: live delivery to phone carries `id: 1`.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'job.progress',
        payload: { jobId: 'job_1', stage: 'running', progress: 0.5 },
      }),
      new MockRes(),
      emitUrl,
    );

    const liveFrames = phoneRes.parseFrames();
    assert.equal(liveFrames.length, 2);
    assert.equal(liveFrames[0].data.type, 'device.presence');
    assert.equal(liveFrames[0].id, undefined);
    assert.equal(liveFrames[1].event, 'plip');
    assert.equal(liveFrames[1].id, '1');
    assert.equal(liveFrames[1].data.type, 'job.progress');

    // Phone disconnects briefly.
    phoneReq.emit('close');

    // While phone is offline:
    // Event #2 from desktop -> should be replayed.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'job.completed',
        payload: { jobId: 'job_1' },
      }),
      new MockRes(),
      emitUrl,
    );
    // Event #3 from phone itself -> must be skipped when phone reconnects.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_phone',
        type: 'library.updated',
        payload: { bookIds: ['book_self'] },
      }),
      new MockRes(),
      emitUrl,
    );
    // Event #4 from desktop -> should be replayed after #2.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'library.updated',
        payload: { bookIds: ['book_remote'] },
      }),
      new MockRes(),
      emitUrl,
    );

    // Reconnect via `?lastEventId=1`: gets presence snapshot, then #2 and #4 in order (skipping #1 and self #3).
    const phoneRecon1Req = new MockReq('GET');
    const phoneRecon1Res = new MockRes();
    await bus.handle(
      phoneRecon1Req,
      phoneRecon1Res,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone&lastEventId=1`),
    );
    const recon1Frames = phoneRecon1Res.parseFrames();
    assert.equal(recon1Frames.length, 3);
    assert.equal(recon1Frames[0].data.type, 'device.presence');
    assert.equal(recon1Frames[0].id, undefined);
    assert.equal(recon1Frames[1].id, '2');
    assert.equal(recon1Frames[1].data.type, 'job.completed');
    assert.equal(recon1Frames[2].id, '4');
    assert.equal(recon1Frames[2].data.type, 'library.updated');
    assert.deepEqual(recon1Frames[2].data.payload, { bookIds: ['book_remote'] });

    // Reconnect with `Last-Event-ID` header taking precedence over stale query param.
    const phoneRecon2Req = new MockReq('GET', null, { 'Last-Event-ID': '2' });
    const phoneRecon2Res = new MockRes();
    await bus.handle(
      phoneRecon2Req,
      phoneRecon2Res,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone&lastEventId=1`),
    );
    const recon2Numbered = phoneRecon2Res.parseFrames().filter((f) => f.id !== undefined);
    assert.deepEqual(recon2Numbered.map((f) => f.id), ['4']);

    // Invalid `Last-Event-ID` header falls back to valid `?lastEventId=` query param.
    const phoneRecon3Req = new MockReq('GET', null, { 'last-event-id': 'not-a-number' });
    const phoneRecon3Res = new MockRes();
    await bus.handle(
      phoneRecon3Req,
      phoneRecon3Res,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone&lastEventId=2`),
    );
    const recon3Numbered = phoneRecon3Res.parseFrames().filter((f) => f.id !== undefined);
    assert.deepEqual(recon3Numbered.map((f) => f.id), ['4']);

    // Fresh connection without lastEventId receives only presence snapshot, no replay.
    const freshReq = new MockReq('GET');
    const freshRes = new MockRes();
    await bus.handle(
      freshReq,
      freshRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_tablet`),
    );
    const freshFrames = freshRes.parseFrames();
    assert.equal(freshFrames.length, 1);
    assert.equal(freshFrames[0].data.type, 'device.presence');
  } finally {
    bus.close();
  }
});

test('device-events replay ring buffer enforces max capacity and TTL expiry', async () => {
  const bus = createDeviceEventBus({
    heartbeatMs: 60_000,
    replayMaxEvents: 3,
    replayTtlMs: 70,
  });
  const channel = 'd'.repeat(64);
  const emitUrl = new URL('https://plip.ycheung.cn/api/device-events/emit');

  try {
    const desktopReq = new MockReq('GET');
    const desktopRes = new MockRes();
    await bus.handle(
      desktopReq,
      desktopRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_desktop`),
    );

    // Emit 5 events -> ring buffer retains only the latest 3 (ids 3, 4, 5).
    for (let i = 1; i <= 5; i += 1) {
      await bus.handle(
        new MockReq('POST', {
          channel,
          device: 'dev_desktop',
          type: 'job.progress',
          payload: { jobId: `job_${i}`, progress: i / 5 },
        }),
        new MockRes(),
        emitUrl,
      );
    }

    // Even if desktop disconnects before phone returns, unexpired replay buffer survives.
    desktopReq.emit('close');

    const phoneReq = new MockReq('GET');
    const phoneRes = new MockRes();
    await bus.handle(
      phoneReq,
      phoneRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone&lastEventId=1`),
    );
    const replayed = phoneRes.parseFrames().filter((f) => f.id !== undefined);
    assert.deepEqual(replayed.map((f) => f.id), ['3', '4', '5']);
    assert.deepEqual(replayed.map((f) => f.data.payload.jobId), ['job_3', 'job_4', 'job_5']);

    // Wait past replayTtlMs (70ms) -> old buffered events expire and are NOT replayed.
    await new Promise((r) => setTimeout(r, 95));

    const phoneAfterTtlReq = new MockReq('GET', null, { 'Last-Event-ID': '1' });
    const phoneAfterTtlRes = new MockRes();
    await bus.handle(
      phoneAfterTtlReq,
      phoneAfterTtlRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone`),
    );
    assert.equal(phoneAfterTtlRes.parseFrames().length, 0);

    // A fresh event #6 after expiry IS replayed.
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'job.completed',
        payload: { jobId: 'job_6' },
      }),
      new MockRes(),
      emitUrl,
    );
    const phoneFreshReq = new MockReq('GET', null, { 'Last-Event-ID': '1' });
    const phoneFreshRes = new MockRes();
    await bus.handle(
      phoneFreshReq,
      phoneFreshRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone2`),
    );
    const freshReplayed = phoneFreshRes.parseFrames().filter((f) => f.id !== undefined);
    assert.deepEqual(freshReplayed.map((f) => f.id), ['6']);
    assert.equal(freshReplayed[0].data.payload.jobId, 'job_6');
  } finally {
    bus.close();
  }
});

test('device-events validates lanEncrypted metadata on device.presence', async () => {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const channel = 'e'.repeat(64);
  const emitUrl = new URL('https://plip.ycheung.cn/api/device-events/emit');

  try {
    const phoneReq = new MockReq('GET');
    const phoneRes = new MockRes();
    await bus.handle(
      phoneReq,
      phoneRes,
      new URL(`https://plip.ycheung.cn/api/device-events/stream?channel=${channel}&device=dev_phone`),
    );

    // Valid lanEncrypted is forwarded (sanitized to { iv, ct }).
    const validRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'device.presence',
        payload: {
          online: true,
          role: 'desktop',
          platform: 'macos',
          lanEncrypted: { iv: 'aXYxMjM0NTY3ODkw', ct: 'Y2lwaGVydGV4dA==', extra: 'ignore-me' },
        },
      }),
      validRes,
      emitUrl,
    );
    assert.equal(validRes.status, 200);
    const events = phoneRes.parseEvents();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].payload.lanEncrypted, { iv: 'aXYxMjM0NTY3ODkw', ct: 'Y2lwaGVydGV4dA==' });

    // Oversized lanEncrypted (> 1024 chars per field, even under 4 KiB total) is rejected with 413.
    const oversizedRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'device.presence',
        payload: {
          online: true,
          role: 'desktop',
          lanEncrypted: { iv: 'aXY=', ct: 'x'.repeat(1025) },
        },
      }),
      oversizedRes,
      emitUrl,
    );
    assert.equal(oversizedRes.status, 413);

    // Malformed lanEncrypted is rejected with 400.
    const badRes = new MockRes();
    await bus.handle(
      new MockReq('POST', {
        channel,
        device: 'dev_desktop',
        type: 'device.presence',
        payload: {
          online: true,
          role: 'desktop',
          lanEncrypted: { iv: '', ct: 'abc' },
        },
      }),
      badRes,
      emitUrl,
    );
    assert.equal(badRes.status, 400);
  } finally {
    bus.close();
  }
});
