/**
 * In-memory bidirectional device event bus for Plip.
 *
 * Control plane only: carries tiny signaling events (device presence, compute
 * job requests, live ASR progress, completion notices, library update pings)
 * between a user's signed-in desktop and mobile devices. A library ping may
 * name the ids of books just removed from the shelf; it never carries chapter
 * text, pictures, notes, or credentials. The durable copy stays on Dropbox.
 *
 * Devices sharing the same cloud account derive a 64-hex SHA-256 channel token
 * locally, so the server never learns the user's email or account identifier.
 */

const CHANNEL_PATTERN = /^[a-f0-9]{64}$/;
const DEVICE_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const ALLOWED_TYPES = new Set([
  'device.presence',
  'job.requested',
  'job.progress',
  'job.completed',
  'job.failed',
  'job.cancelled',
  'library.updated',
]);

const MAX_CHANNELS = 4000;
const MAX_CLIENTS_PER_CHANNEL = 8;
const MAX_BODY_BYTES = 4096;
const HEARTBEAT_MS = 20_000;
const PRESENCE_TTL_MS = 95_000;
const EMIT_RATE_WINDOW_MS = 10_000;
const EMIT_RATE_MAX = 60;

function corsHeaders(req) {
  const origin = req.headers.origin;
  const allowed =
    typeof origin === 'string' &&
    (origin === 'tauri://localhost' ||
      origin === 'http://tauri.localhost' ||
      origin === 'https://tauri.localhost' ||
      origin === 'https://plip.ycheung.cn' ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    'Access-Control-Allow-Origin': allowed ? origin : 'https://plip.ycheung.cn',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createDeviceEventBus({ heartbeatMs = HEARTBEAT_MS } = {}) {
  /** @type {Map<string, { clients: Map<string, import('node:http').ServerResponse>, presence: Map<string, { event: object, ts: number }>, rate: { windowStart: number, count: number } }>} */
  const channels = new Map();

  function getOrCreateChannel(channelId) {
    let entry = channels.get(channelId);
    if (!entry) {
      if (channels.size >= MAX_CHANNELS) {
        // Evict the oldest idle channel.
        for (const [key, value] of channels) {
          if (value.clients.size === 0) {
            channels.delete(key);
            break;
          }
        }
        if (channels.size >= MAX_CHANNELS) return null;
      }
      entry = {
        clients: new Map(),
        presence: new Map(),
        rate: { windowStart: Date.now(), count: 0 },
      };
      channels.set(channelId, entry);
    }
    return entry;
  }

  function prunePresence(entry, now) {
    for (const [deviceId, info] of entry.presence) {
      if (now - info.ts > PRESENCE_TTL_MS) entry.presence.delete(deviceId);
    }
  }

  function cleanupChannel(channelId) {
    const entry = channels.get(channelId);
    if (!entry) return;
    prunePresence(entry, Date.now());
    if (entry.clients.size === 0 && entry.presence.size === 0) {
      channels.delete(channelId);
    }
  }

  function evictClient(channelId, entry, deviceId, res) {
    if (entry.clients.get(deviceId) !== res) return;
    entry.clients.delete(deviceId);
    entry.presence.delete(deviceId);
    try { res.destroy?.(); } catch { /* ignore */ }
    const offlineEvent = {
      type: 'device.presence',
      device: deviceId,
      ts: Date.now(),
      payload: { online: false },
    };
    for (const [peerDevice, peerRes] of [...entry.clients]) {
      if (peerRes.writableEnded || peerRes.destroyed) {
        entry.clients.delete(peerDevice);
        entry.presence.delete(peerDevice);
        continue;
      }
      try {
        peerRes.write(`event: plip\ndata: ${JSON.stringify(offlineEvent)}\n\n`);
      } catch {
        entry.clients.delete(peerDevice);
        entry.presence.delete(peerDevice);
        try { peerRes.destroy?.(); } catch { /* ignore */ }
      }
    }
    cleanupChannel(channelId);
  }

  function writeSse(channelId, entry, deviceId, res, event) {
    if (res.writableEnded || res.destroyed) {
      evictClient(channelId, entry, deviceId, res);
      return false;
    }
    try {
      res.write(`event: plip\ndata: ${JSON.stringify(event)}\n\n`);
      return true;
    } catch {
      evictClient(channelId, entry, deviceId, res);
      return false;
    }
  }

  const heartbeat = setInterval(() => {
    for (const [channelId, entry] of [...channels]) {
      for (const [deviceId, res] of [...entry.clients]) {
        if (res.writableEnded || res.destroyed) {
          evictClient(channelId, entry, deviceId, res);
          continue;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          evictClient(channelId, entry, deviceId, res);
        }
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  async function handle(req, res, url) {
    const headers = corsHeaders(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers);
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/api/device-events/stream') {
      const channelId = url.searchParams.get('channel') ?? '';
      const deviceId = url.searchParams.get('device') ?? '';
      if (!CHANNEL_PATTERN.test(channelId) || !DEVICE_PATTERN.test(deviceId)) {
        res.writeHead(400, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid_channel_or_device' }));
      }
      const entry = getOrCreateChannel(channelId);
      if (!entry) {
        res.writeHead(503, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'bus_capacity' }));
      }
      // Replace any stale socket from the same deviceId before enforcing per-channel cap.
      const prev = entry.clients.get(deviceId);
      if (prev) {
        try { prev.end(); } catch { /* ignore */ }
        entry.clients.delete(deviceId);
      }
      if (entry.clients.size >= MAX_CLIENTS_PER_CHANNEL) {
        res.writeHead(429, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'too_many_devices' }));
      }

      req.setTimeout?.(0);
      res.setTimeout?.(0);
      res.writeHead(200, {
        ...headers,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      entry.clients.set(deviceId, res);

      // Immediately replay fresh presence snapshots of other online devices.
      const now = Date.now();
      prunePresence(entry, now);
      for (const [peerDevice, info] of entry.presence) {
        if (peerDevice !== deviceId) {
          writeSse(channelId, entry, deviceId, res, info.event);
        }
      }

      req.on('close', () => {
        evictClient(channelId, entry, deviceId, res);
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/device-events/emit') {
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (err) {
        const status = err?.status || 400;
        res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: status === 413 ? 'payload_too_large' : 'invalid_json' }));
      }
      const channelId = typeof body?.channel === 'string' ? body.channel : '';
      const deviceId = typeof body?.device === 'string' ? body.device : '';
      const type = typeof body?.type === 'string' ? body.type : '';
      const payload = body?.payload && typeof body.payload === 'object' ? body.payload : {};
      if (!CHANNEL_PATTERN.test(channelId) || !DEVICE_PATTERN.test(deviceId) || !ALLOWED_TYPES.has(type)) {
        res.writeHead(400, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid_event' }));
      }
      const entry = getOrCreateChannel(channelId);
      if (!entry) {
        res.writeHead(503, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'bus_capacity' }));
      }
      const now = Date.now();
      if (now - entry.rate.windowStart > EMIT_RATE_WINDOW_MS) {
        entry.rate.windowStart = now;
        entry.rate.count = 0;
      }
      entry.rate.count += 1;
      if (entry.rate.count > EMIT_RATE_MAX) {
        res.writeHead(429, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'rate_limited' }));
      }

      const event = { type, device: deviceId, ts: now, payload };
      if (type === 'device.presence') {
        if (payload.online === false) {
          entry.presence.delete(deviceId);
        } else {
          entry.presence.set(deviceId, { event, ts: now });
        }
      }

      let delivered = 0;
      for (const [peerDevice, peerRes] of [...entry.clients]) {
        if (peerDevice === deviceId) continue;
        if (writeSse(channelId, entry, peerDevice, peerRes, event)) {
          delivered += 1;
        }
      }

      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, delivered }));
    }

    res.writeHead(404, { ...headers, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not_found' }));
  }

  function close() {
    clearInterval(heartbeat);
    for (const entry of channels.values()) {
      for (const res of entry.clients.values()) {
        try { res.end(); } catch { /* ignore */ }
      }
    }
    channels.clear();
  }

  return { handle, close };
}
