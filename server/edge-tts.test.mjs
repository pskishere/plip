import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  edgeTtsApi, escapeSsmlText, formatRatePercent, generateSecMsGecFromTicks, normalizeVoice,
} from './edge-tts.mjs';

test('normalizes voices, formats rates, escapes SSML, and computes Sec-MS-GEC v2 tokens', () => {
  assert.equal(
    normalizeVoice('en-US-AvaMultilingualNeural'),
    'Microsoft Server Speech Text to Speech Voice (en-US, AvaMultilingualNeural)',
  );
  assert.equal(
    normalizeVoice('zh-CN-liaoning-XiaobeiNeural'),
    'Microsoft Server Speech Text to Speech Voice (zh-CN-liaoning, XiaobeiNeural)',
  );
  assert.throws(() => normalizeVoice('bad voice<script>'));
  assert.equal(formatRatePercent(1.0), '+0%');
  assert.equal(formatRatePercent(1.25), '+25%');
  assert.equal(formatRatePercent(0.8), '-20%');
  assert.equal(escapeSsmlText('a < b & c &amp; d'), 'a &lt; b &amp; c &amp; d');
  const token = generateSecMsGecFromTicks(134_000_000_000_000_000n);
  assert.match(token, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
});

test('edgeTtsApi serves status and synthesized audio while rejecting cross-origin requests', async () => {
  let received;
  const fakeAudio = Buffer.from([0xff, 0xf3, 0x44, 0xc4, 0x00, 0x01]);
  const server = createServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    edgeTtsApi(req, res, () => {
      res.writeHead(404);
      res.end();
    }, {
      basePath: '/app',
      origin,
      synthesize: async (text, voice, rate) => {
        received = { text, voice, rate };
        return fakeAudio;
      },
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const statusRes = await fetch(`${base}/app/api/tts/status`);
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), { ready: true, message: '微软在线语音' });

    const crossRes = await fetch(`${base}/app/api/tts/synthesize`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', voice: 'en-US-AvaMultilingualNeural', rate: 1 }),
    });
    assert.equal(crossRes.status, 403);

    const synthRes = await fetch(`${base}/app/api/tts/synthesize`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好世界', voice: 'zh-CN-XiaoxiaoNeural', rate: 1.0 }),
    });
    assert.equal(synthRes.status, 200);
    assert.equal(synthRes.headers.get('content-type'), 'audio/mpeg');
    const bytes = Buffer.from(await synthRes.arrayBuffer());
    assert.deepEqual(bytes, fakeAudio);
    assert.deepEqual(received, { text: '你好世界', voice: 'zh-CN-XiaoxiaoNeural', rate: 1.0 });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
