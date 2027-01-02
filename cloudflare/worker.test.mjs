import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DeviceChannelCore } from './src/device-hub-core.mjs';
import { createWorkerHandler } from './src/worker-core.mjs';

const ORIGIN = 'https://plip.ycheung.cn';
const ADMIN_PASS = 'a-very-strong-test-admin-password-1234';
const ADMIN_AUTH = `Basic ${Buffer.from(`plip-admin:${ADMIN_PASS}`).toString('base64')}`;
const IDENTITY_KEY = 'k'.repeat(40);
const MIGRATION_SQL = readFileSync(new URL('./migrations/0001_init.sql', import.meta.url), 'utf8');

function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(MIGRATION_SQL);
  return {
    sqlite,
    prepare(query) {
      let params = [];
      const stmt = {
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          const row = sqlite.prepare(query).get(...params);
          return row ?? null;
        },
        async all() {
          const results = sqlite.prepare(query).all(...params);
          return { results };
        },
        async run() {
          const info = sqlite.prepare(query).run(...params);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return stmt;
    },
  };
}

function createMockWebSocketPair() {
  const makePeer = () => {
    const listeners = new Map();
    return {
      readyState: 1,
      sent: [],
      closed: false,
      __peer: null,
      __plipAttachment: null,
      accept() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      send(data) {
        this.sent.push(data);
        if (this.__peer) {
          for (const fn of this.__peer.__listeners.get('message') ?? []) {
            fn({ data });
          }
        }
      },
      close() {
        this.closed = true;
        this.readyState = 3;
      },
      serializeAttachment(val) {
        this.__plipAttachment = val;
      },
      deserializeAttachment() {
        return this.__plipAttachment;
      },
      __listeners: listeners,
    };
  };
  const client = makePeer();
  const server = makePeer();
  client.__peer = server;
  server.__peer = client;
  return { 0: client, 1: server };
}

function createMockDeviceHubNamespace() {
  const instances = new Map();
  return {
    instances,
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!instances.has(id)) {
        const sockets = [];
        const ctx = {
          storage: { sql: null },
          acceptWebSocket(ws, tags = []) {
            ws.__tags = tags;
            sockets.push(ws);
          },
          getWebSockets(tag) {
            return sockets.filter((ws) => !ws.closed && (!tag || (ws.__tags ?? []).includes(tag)));
          },
        };
        instances.set(id, new DeviceChannelCore(ctx, { PLIP_ORIGIN: ORIGIN }));
      }
      return instances.get(id);
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    PLIP_ORIGIN: ORIGIN,
    PLIP_ADMIN_PASSWORD: ADMIN_PASS,
    PLIP_IDENTITY_KEY: IDENTITY_KEY,
    PLIP_MODELSCOPE_MIRROR_REPO: 'demo/plip-offline-models',
    PLIP_MODELSCOPE_MIRROR_REVISION: 'master',
    DB: createMockD1(),
    DEVICE_HUB: createMockDeviceHubNamespace(),
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/plugins/registry.json') {
          return new Response(JSON.stringify({ name: 'Plip Plugins', plugins: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    },
    ...overrides,
  };
}

test('Worker serves healthz, landing page i18n, SEO, /yt-embed, and /api/model-mirrors.json', async () => {
  const worker = createWorkerHandler();
  const env = makeEnv();

  const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).runtime, 'cloudflare-workers');

  const landing = await worker.fetch(
    new Request(`${ORIGIN}/`, { headers: { 'accept-language': 'en-US,en;q=0.9' } }),
    env,
  );
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get('x-robots-tag'), null);
  const html = await landing.text();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /application\/ld\+json/);
  assert.match(html, /https:\/\/testflight\.apple\.com\/join\/ZxvZvK7W/);
  assert.match(html, /Apple Beta/);
  assert.match(html, /iOS · TestFlight/);

  const robots = await worker.fetch(new Request(`${ORIGIN}/robots.txt`), env);
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Sitemap: https:\/\/plip\.ycheung\.cn\/sitemap\.xml/);

  const yt = await worker.fetch(new Request(`${ORIGIN}/yt-embed?v=dQw4w9WgXcQ&bid=b1`), env);
  assert.equal(yt.status, 200);
  assert.match(await yt.text(), /dQw4w9WgXcQ/);

  const mirrors = await worker.fetch(new Request(`${ORIGIN}/api/model-mirrors.json`), env);
  assert.equal(mirrors.status, 200);
  const mirrorJson = await mirrors.json();
  assert.equal(mirrorJson.modelscopeRepo, 'demo/plip-offline-models');
  assert.ok(mirrorJson.bergamotBases.some((u) => u.includes('demo/plip-offline-models')));
});

test('Worker admin publishes releases to D1 and serves /api/updates with route selection', async () => {
  const worker = createWorkerHandler();
  const env = makeEnv();

  assert.equal((await worker.fetch(new Request(`${ORIGIN}/admin`), env)).status, 401);

  const manifest = {
    version: '1.1.0',
    notes: 'CF test release',
    downloads: {
      macos: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-mac-arm64.dmg',
      android_eink: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-android-eink.apk',
    },
    downloads_cn: {
      macos: 'https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip-1.1.0-mac-arm64.dmg',
      android_eink: 'https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip-1.1.0-android-eink.apk',
    },
    android_eink: {
      url: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-android-eink.apk',
      mirrors: ['https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip-1.1.0-android-eink.apk'],
      build: 1000200,
      sha256: 'b4'.repeat(32),
    },
    platforms: {
      'darwin-aarch64': {
        url: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip.app.tar.gz',
        mirrors: ['https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip.app.tar.gz'],
        signature: Buffer.from('fake-sig').toString('base64'),
        build: 200,
      },
    },
  };

  const pubRes = await worker.fetch(
    new Request(`${ORIGIN}/admin/release`, {
      method: 'POST',
      headers: {
        authorization: ADMIN_AUTH,
        origin: ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ manifest: JSON.stringify(manifest) }),
    }),
    env,
  );
  assert.equal(pubRes.status, 303);

  const latestRes = await worker.fetch(new Request(`${ORIGIN}/api/releases/latest`), env);
  assert.equal(latestRes.status, 200);
  assert.equal(latestRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal((await latestRes.json()).version, '1.1.0');

  const cnUpdate = await worker.fetch(
    new Request(`${ORIGIN}/api/updates/darwin/aarch64/1.0.2?route=cn`),
    env,
  );
  assert.equal(cnUpdate.status, 200);
  const cnPayload = await cnUpdate.json();
  assert.match(cnPayload.url, /modelscope\.cn/);
  assert.equal(cnPayload.version, '1.1.0+build.200');

  // Legacy /downloads/:file redirects to GitHub Releases globally and ModelScope for CN visitors
  const globalDl = await worker.fetch(new Request(`${ORIGIN}/downloads/Plip-1.1.0-mac-arm64.dmg`), env);
  assert.equal(globalDl.status, 302);
  assert.equal(
    globalDl.headers.get('location'),
    'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-mac-arm64.dmg',
  );
  const cnReq = new Request(`${ORIGIN}/downloads/Plip-1.1.0-mac-arm64.dmg`);
  Object.defineProperty(cnReq, 'cf', { value: { country: 'CN' } });
  const cnDl = await worker.fetch(cnReq, env);
  assert.equal(cnDl.status, 302);
  assert.equal(
    cnDl.headers.get('location'),
    'https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip-1.1.0-mac-arm64.dmg',
  );

  const einkLandingZh = await worker.fetch(new Request(`${ORIGIN}/?lang=zh-CN`), env);
  assert.equal(einkLandingZh.status, 200);
  assert.match(await einkLandingZh.text(), /Android 墨水屏/);

  const einkLandingEn = await worker.fetch(new Request(`${ORIGIN}/?lang=en`), env);
  assert.equal(einkLandingEn.status, 200);
  assert.match(await einkLandingEn.text(), /Android E-Ink/);

  const einkCnReq = new Request(`${ORIGIN}/downloads/Plip-1.1.0-android-eink.apk`);
  Object.defineProperty(einkCnReq, 'cf', { value: { country: 'CN' } });
  const einkCnDl = await worker.fetch(einkCnReq, env);
  assert.equal(einkCnDl.status, 302);
  assert.equal(
    einkCnDl.headers.get('location'),
    'https://www.modelscope.cn/models/demo/plip-releases/resolve/master/Plip-1.1.0-android-eink.apk',
  );
});

test('Worker Apple OAuth persists attempts and identities in D1', async () => {
  const { privateKey: appleEcKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { privateKey: rsaPriv, publicKey: rsaPub } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientId = 'org.example.plip';
  let capturedNonce = '';

  const worker = createWorkerHandler({
    fetchImpl: async (url) => {
      if (url === 'https://appleid.apple.com/auth/keys') {
        return Response.json({ keys: [{ ...rsaPub.export({ format: 'jwk' }), kid: 'k1' }] });
      }
      assert.equal(url, 'https://appleid.apple.com/auth/token');
      const tokenBody = [
        { alg: 'RS256', kid: 'k1' },
        {
          iss: 'https://appleid.apple.com',
          sub: 'apple-user-42',
          aud: clientId,
          nonce: capturedNonce,
          exp: Math.floor(Date.now() / 1000) + 60,
        },
      ]
        .map((p) => Buffer.from(JSON.stringify(p)).toString('base64url'))
        .join('.');
      const sig = sign('RSA-SHA256', Buffer.from(tokenBody), rsaPriv).toString('base64url');
      return Response.json({ id_token: `${tokenBody}.${sig}` });
    },
  });

  const env = makeEnv({
    APPLE_CLIENT_ID: clientId,
    APPLE_TEAM_ID: 'TEAM123456',
    APPLE_KEY_ID: 'KEY1234567',
    APPLE_PRIVATE_KEY: appleEcKey.export({ format: 'pem', type: 'pkcs8' }),
  });

  const providers = await (await worker.fetch(new Request(`${ORIGIN}/api/auth/providers`), env)).json();
  assert.deepEqual(providers, { apple: true });

  const startRes = await worker.fetch(new Request(`${ORIGIN}/api/apple/start`, { method: 'POST' }), env);
  assert.equal(startRes.status, 200);
  const { authorizationUrl, pollToken } = await startRes.json();
  const authUrl = new URL(authorizationUrl);
  capturedNonce = authUrl.searchParams.get('nonce');
  const state = authUrl.searchParams.get('state');

  const cbRes = await worker.fetch(
    new Request(`${ORIGIN}/api/apple/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state, code: 'ok-code' }),
    }),
    env,
  );
  assert.equal(cbRes.status, 200);

  const statusRes = await worker.fetch(
    new Request(`${ORIGIN}/api/apple/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pollToken}` },
    }),
    env,
  );
  const done = await statusRes.json();
  assert.equal(done.status, 'complete');
  assert.match(done.accountId, /^[\w-]{43}$/);

  const adminHtml = await (
    await worker.fetch(new Request(`${ORIGIN}/admin`, { headers: { authorization: ADMIN_AUTH } }), env)
  ).text();
  assert.match(adminHtml, /已配置 · 1 个账号/);
});

test('Worker device-events returns zero-DO-cost plip-upgrade hint for accept=ws and relays over DO WebSocket', async () => {
  const prevPair = globalThis.WebSocketPair;
  const NativeResponse = globalThis.Response;
  globalThis.WebSocketPair = function MockWebSocketPair() {
    return createMockWebSocketPair();
  };
  globalThis.Response = class WorkerdResponse extends NativeResponse {
    constructor(body, init) {
      if (init?.status === 101 && init?.webSocket) {
        return {
          status: 101,
          webSocket: init.webSocket,
          headers: new Headers(init.headers ?? {}),
        };
      }
      super(body, init);
    }
  };
  try {
    const worker = createWorkerHandler();
    const env = makeEnv();
    const channel = 'a'.repeat(64);

    // 1. Stateless upgrade hint does NOT instantiate any Durable Object
    const hintRes = await worker.fetch(
      new Request(`${ORIGIN}/api/device-events/stream?channel=${channel}&device=dev_web1&accept=ws`),
      env,
    );
    assert.equal(hintRes.status, 200);
    assert.match(await hintRes.text(), /event: plip-upgrade/);
    assert.equal(env.DEVICE_HUB.instances.size, 0);

    // 2. Connect two devices over WebSocket Hibernation to DO
    const wsRes1 = await worker.fetch(
      new Request(`${ORIGIN}/api/device-events/ws?channel=${channel}&device=dev_desktop`, {
        headers: { upgrade: 'websocket' },
      }),
      env,
    );
    assert.equal(wsRes1.status, 101);
    assert.ok(wsRes1.webSocket);
    const wsRes2 = await worker.fetch(
      new Request(`${ORIGIN}/api/device-events/ws?channel=${channel}&device=dev_phone`, {
        headers: { upgrade: 'websocket' },
      }),
      env,
    );
    assert.equal(wsRes2.status, 101);
    assert.ok(wsRes2.webSocket);

    const doInstance = env.DEVICE_HUB.instances.get(channel);
    const phoneSocket = doInstance._getWebSockets('dev_phone')[0];

    // 3. Emit an event from desktop -> delivered to phone socket with monotonic eventId
    const emitRes = await worker.fetch(
      new Request(`${ORIGIN}/api/device-events/emit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channel,
          device: 'dev_desktop',
          type: 'library.updated',
          payload: { bookIds: ['book_1'] },
        }),
      }),
      env,
    );
    assert.equal(emitRes.status, 200);
    const emitJson = await emitRes.json();
    assert.equal(emitJson.delivered, 1);
    assert.equal(emitJson.eventId, 1);
    assert.equal(phoneSocket.sent.length, 1);
    const frame = JSON.parse(phoneSocket.sent[0]);
    assert.equal(frame.id, 1);
    assert.equal(frame.event.type, 'library.updated');

    // 4. Closing desktop socket broadcasts offline presence to phone
    const desktopSocket = doInstance._getWebSockets('dev_desktop')[0];
    await doInstance.webSocketClose(desktopSocket);
    const offlineFrame = JSON.parse(phoneSocket.sent.at(-1));
    assert.equal(offlineFrame.event.type, 'device.presence');
    assert.equal(offlineFrame.event.device, 'dev_desktop');
    assert.equal(offlineFrame.event.payload.online, false);
  } finally {
    globalThis.WebSocketPair = prevPair;
    globalThis.Response = NativeResponse;
  }
});

test('Worker model-relay persists encrypted accounts & pending sign-ins in D1', async () => {
  const worker = createWorkerHandler({
    fetchImpl: async (url) => {
      if (url === 'https://auth.kimi.com/api/oauth/device_authorization') {
        return Response.json({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://auth.kimi.com/verify',
          interval: 2,
        });
      }
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        return Response.json({
          access_token: 'kimi-secret-access-token',
          refresh_token: 'kimi-refresh',
          expires_in: 3600,
        });
      }
      if (url === 'https://api.kimi.com/coding/v1/models') {
        return Response.json({ data: [{ id: 'kimi-k2' }] });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  const env = makeEnv();

  const startRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/start`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
    env,
  );
  assert.equal(startRes.status, 200);
  const { state, userCode } = await startRes.json();
  assert.equal(userCode, 'ABCD-1234');

  const pollRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/poll`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ state }),
    }),
    env,
  );
  assert.equal(pollRes.status, 200);
  const setCookie = pollRes.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^plip_model_kimi_[a-f0-9]{64}=[a-f0-9]{64};/);
  const cookiePair = setCookie.split(';')[0];

  // Verify raw D1 row does not contain plaintext token
  const rawRow = env.DB.sqlite.prepare('SELECT sealed_b64 FROM model_accounts WHERE kind = ?').get('kimi');
  assert.ok(rawRow?.sealed_b64);
  assert.ok(!rawRow.sealed_b64.includes('kimi-secret-access-token'));

  const statusRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/status`, { headers: { cookie: cookiePair } }),
    env,
  );
  assert.deepEqual(await statusRes.json(), { connected: true, provider: 'kimi' });

  const modelsRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/models`, { headers: { cookie: cookiePair } }),
    env,
  );
  assert.deepEqual(await modelsRes.json(), ['kimi-k2']);

  const logoutRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: cookiePair },
    }),
    env,
  );
  assert.equal(logoutRes.status, 200);
  const afterLogout = await worker.fetch(
    new Request(`${ORIGIN}/app/api/model/kimi/status`, { headers: { cookie: cookiePair } }),
    env,
  );
  assert.deepEqual(await afterLogout.json(), { connected: false, provider: 'kimi' });
});

test('Worker proxies enforce guards for WebDAV, plugin ASSETS short-circuit, web-page, and Edge TTS', async () => {
  const worker = createWorkerHandler({
    fetchImpl: async (url, init) => {
      if (String(url).startsWith('https://dav.example.com/')) {
        assert.equal(init.method, 'PROPFIND');
        return new Response('<multistatus/>', {
          status: 207,
          headers: { 'content-type': 'application/xml', etag: '"e1"', 'set-cookie': 'secret=1' },
        });
      }
      if (String(url).startsWith('https://speech.platform.bing.com/')) {
        const pair = createMockWebSocketPair();
        const server = pair[1];
        const client = pair[0];
        // When worker sends SSML, emit one audio frame + turn.end
        let count = 0;
        server.addEventListener('message', () => {
          count += 1;
          if (count === 2) {
            const header = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg', 'utf8');
            const bin = Buffer.alloc(2 + header.length + 2 + 4);
            bin.writeUInt16BE(header.length, 0);
            header.copy(bin, 2);
            bin[2 + header.length] = 0x0d;
            bin[2 + header.length + 1] = 0x0a;
            Buffer.from('MP3!').copy(bin, 2 + header.length + 2);
            // Send as Blob (matching real Cloudflare workerd outbound WebSocket binary frames)
            server.send(new Blob([bin]));
            server.send('Path:turn.end\r\n\r\n');
          }
        });
        return { status: 101, webSocket: client };
      }
      return new Response('<html><title>Hi</title><body>Hello</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });
  const env = makeEnv();

  // WebDAV proxy blocks private host and proxies public host cleanly without Set-Cookie
  const badDav = await worker.fetch(
    new Request(`${ORIGIN}/app/api/webdav`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-plip-webdav': '1',
        'x-plip-webdav-url': 'http://127.0.0.1:8080/dav',
        'x-plip-webdav-method': 'PROPFIND',
      },
    }),
    env,
  );
  assert.equal(badDav.status, 400);
  assert.equal(badDav.headers.get('x-plip-webdav-error'), 'webdav_private_host');

  const okDav = await worker.fetch(
    new Request(`${ORIGIN}/app/api/webdav`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-plip-webdav': '1',
        'x-plip-webdav-url': 'https://dav.example.com/plip/',
        'x-plip-webdav-method': 'PROPFIND',
        depth: '1',
      },
    }),
    env,
  );
  assert.equal(okDav.status, 207);
  assert.equal(okDav.headers.get('x-plip-webdav-proxy'), '1');
  assert.equal(okDav.headers.get('set-cookie'), null);
  assert.equal(okDav.headers.get('etag'), '"e1"');

  // EdgeOne back-to-origin Host allowlist permits Origin=plip.ycheung.cn with Host=plip-control.pskishere.workers.dev
  const edgeOneEnv = makeEnv({ PLIP_ALLOWED_HOSTS: 'plip-control.pskishere.workers.dev' });
  const edgeOneDav = await worker.fetch(
    new Request('https://plip-control.pskishere.workers.dev/app/api/webdav', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-plip-webdav': '1',
        'x-plip-webdav-url': 'https://dav.example.com/plip/',
        'x-plip-webdav-method': 'PROPFIND',
        depth: '1',
      },
    }),
    edgeOneEnv,
  );
  assert.equal(edgeOneDav.status, 207);

  // Plugin registry same-origin served directly from env.ASSETS
  const pluginReg = await worker.fetch(
    new Request(`${ORIGIN}/app/api/plugin/registry?url=${encodeURIComponent(`${ORIGIN}/plugins/registry.json`)}`),
    env,
  );
  assert.equal(pluginReg.status, 200);
  assert.equal((await pluginReg.json()).name, 'Plip Plugins');

  // Web page requires X-Plip-Fetch: 1 and returns sandboxed text/plain
  assert.equal(
    (await worker.fetch(new Request(`${ORIGIN}/app/api/web-page?url=https://example.com/`), env)).status,
    403,
  );
  const pageRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/web-page?url=https://example.com/`, {
      headers: { 'x-plip-fetch': '1' },
    }),
    env,
  );
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(pageRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // Edge TTS synthesizes MP3 via outbound WS & admin probe works
  const ttsRes = await worker.fetch(
    new Request(`${ORIGIN}/app/api/tts/synthesize`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', voice: 'en-US-AvaMultilingualNeural', rate: 1.0 }),
    }),
    env,
  );
  assert.equal(ttsRes.status, 200);
  assert.equal(ttsRes.headers.get('content-type'), 'audio/mpeg');
  assert.equal(await ttsRes.text(), 'MP3!');

  const probe = await worker.fetch(
    new Request(`${ORIGIN}/admin/healthz/edge-tts`, { headers: { authorization: ADMIN_AUTH } }),
    env,
  );
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).ok, true);
});
