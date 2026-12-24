import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDeviceEventBus } from './device-events.mjs';

test('bidirectional device event bus delivers presence and job events between peers without echoing to sender', async t => {
  const bus = createDeviceEventBus({ heartbeatMs: 60_000 });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    void bus.handle(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    bus.close();
    server.close();
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const channel = 'a'.repeat(64);

  // Reject invalid channel
  const bad = await fetch(`${base}/api/device-events/stream?channel=short&device=dev1`);
  assert.equal(bad.status, 400);

  // Open SSE stream for desktop
  const desktopCtrl = new AbortController();
  const desktopRes = await fetch(`${base}/api/device-events/stream?channel=${channel}&device=mac-1`, {
    signal: desktopCtrl.signal,
  });
  assert.equal(desktopRes.status, 200);
  const desktopReader = desktopRes.body.getReader();
  const decoder = new TextDecoder();

  const readChunk = async (reader) => {
    const { value } = await reader.read();
    return decoder.decode(value ?? new Uint8Array());
  };

  // First chunk is ': connected'
  const first = await readChunk(desktopReader);
  assert.match(first, /connected/);

  // Desktop announces presence
  const pres = await fetch(`${base}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'mac-1',
      type: 'device.presence',
      payload: { role: 'desktop', online: true, capabilities: ['asr', 'yt-dlp'] },
    }),
  });
  assert.equal(pres.status, 200);

  // Phone connects later and immediately receives desktop's replayed presence
  const phoneCtrl = new AbortController();
  const phoneRes = await fetch(`${base}/api/device-events/stream?channel=${channel}&device=ios-1`, {
    signal: phoneCtrl.signal,
  });
  const phoneReader = phoneRes.body.getReader();
  let phoneBuf = '';
  for (let i = 0; i < 4 && !phoneBuf.includes('device.presence'); i++) {
    phoneBuf += await readChunk(phoneReader);
  }
  assert.match(phoneBuf, /"role":"desktop"/);

  // Phone emits job.requested -> Desktop receives it
  const reqRes = await fetch(`${base}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'ios-1',
      type: 'job.requested',
      payload: { jobId: 'youtube_transcript:b1', bookId: 'b1', videoId: 'ohiY5Eyo--8' },
    }),
  });
  const reqJson = await reqRes.json();
  assert.equal(reqJson.delivered, 1);
  const desktopEvent = await readChunk(desktopReader);
  assert.match(desktopEvent, /"type":"job\.requested"/);
  assert.match(desktopEvent, /ohiY5Eyo--8/);

  // Desktop emits job.progress -> Phone receives it
  await fetch(`${base}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'mac-1',
      type: 'job.progress',
      payload: { bookId: 'b1', percent: 65, message: '正在识别语音…' },
    }),
  });
  const phoneProgress = await readChunk(phoneReader);
  assert.match(phoneProgress, /"type":"job\.progress"/);
  assert.match(phoneProgress, /"percent":65/);

  // Library removal notice delivers bookIds to peer only (delivered === 1, no echo to sender)
  const removalRes = await fetch(`${base}/api/device-events/emit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel,
      device: 'mac-1',
      type: 'library.updated',
      payload: { bookIds: ['book_mxulz48s_kz4at_676mms_104'] },
    }),
  });
  assert.equal((await removalRes.json()).delivered, 1);
  const phoneRemoval = await readChunk(phoneReader);
  assert.match(phoneRemoval, /"type":"library\.updated"/);
  assert.match(phoneRemoval, /book_mxulz48s_kz4at_676mms_104/);

  desktopCtrl.abort();
  phoneCtrl.abort();
});
