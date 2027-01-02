// Pure testable implementation for Plip's per-channel device signaling Durable Object.
// Wrapped by `DeviceChannelDO extends DurableObject` in ./device-hub-do.mjs.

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
  'translate.request',
  'translate.response',
  'tts.request',
  'tts.response',
]);

const MAX_CLIENTS_PER_CHANNEL = 8;
const MAX_CONTROL_BODY_BYTES = 4096;
const MAX_BODY_BYTES = 60 * 1024;
const MAX_LIVE_TTS_BODY_BYTES = 256 * 1024;
const MAX_LAN_ENCRYPTED_FIELD_CHARS = 1024;
const DEFAULT_REPLAY_MAX_EVENTS = 48;
const DEFAULT_REPLAY_TTL_MS = 60_000;
const PRESENCE_TTL_MS = 95_000;
const EMIT_RATE_WINDOW_MS = 10_000;
const EMIT_RATE_MAX = 60;
const SSE_MAX_LIFETIME_MS = 4 * 60 * 1000;
const SSE_HEARTBEAT_MS = 20_000;

function parsePositiveEventId(raw) {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,15}$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function deviceCorsHeaders(request, origin = 'https://plip.ycheung.cn') {
  const reqOrigin = request.headers.get('origin');
  const allowed =
    typeof reqOrigin === 'string' &&
    (reqOrigin === 'tauri://localhost' ||
      reqOrigin === 'http://tauri.localhost' ||
      reqOrigin === 'https://tauri.localhost' ||
      reqOrigin === origin ||
      reqOrigin === 'https://plip.ycheung.cn' ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(reqOrigin));
  return {
    'Access-Control-Allow-Origin': allowed ? reqOrigin : origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Last-Event-ID',
    Vary: 'Origin',
  };
}

export function validateDeviceEventPayload(body, rawByteLength) {
  const { channel, device, type, payload } = body ?? {};
  if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) {
    return { error: 'invalid_channel', status: 400 };
  }
  if (typeof device !== 'string' || !DEVICE_PATTERN.test(device)) {
    return { error: 'invalid_device', status: 400 };
  }
  if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) {
    return { error: 'invalid_type', status: 400 };
  }
  const isTts = type === 'tts.request' || type === 'tts.response';
  const isTranslate = type === 'translate.request' || type === 'translate.response';
  const maxBytes = isTts ? MAX_LIVE_TTS_BODY_BYTES : isTranslate ? MAX_BODY_BYTES : MAX_CONTROL_BODY_BYTES;
  if (rawByteLength > maxBytes) {
    return { error: 'payload_too_large', status: 413 };
  }
  if (payload !== undefined && (typeof payload !== 'object' || payload === null || Array.isArray(payload))) {
    return { error: 'invalid_payload', status: 400 };
  }
  if (type === 'device.presence' && payload && Object.hasOwn(payload, 'lanEncrypted')) {
    const lan = payload.lanEncrypted;
    if (
      !lan ||
      typeof lan !== 'object' ||
      Array.isArray(lan) ||
      typeof lan.iv !== 'string' ||
      typeof lan.ct !== 'string' ||
      !lan.iv ||
      !lan.ct ||
      lan.iv.length > MAX_LAN_ENCRYPTED_FIELD_CHARS ||
      lan.ct.length > MAX_LAN_ENCRYPTED_FIELD_CHARS
    ) {
      return { error: 'invalid_payload', status: 400 };
    }
  }
  return {
    ok: true,
    channel,
    device,
    type,
    payload: payload ?? {},
  };
}

export function isValidChannel(channel) {
  return typeof channel === 'string' && CHANNEL_PATTERN.test(channel);
}

export function isValidDevice(device) {
  return typeof device === 'string' && DEVICE_PATTERN.test(device);
}

export class DeviceChannelCore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx?.storage?.sql ?? null;
    this.sseClients = new Map();
    this.memPresence = new Map();
    this.memEvents = [];
    this.memSeq = 0;
    this.rate = { windowStart: Date.now(), count: 0 };

    const initSchema = async () => {
      if (this.sql) {
        this.sql.exec(`
          CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS presence (
            device TEXT PRIMARY KEY,
            event_json TEXT NOT NULL,
            ts INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS recent_events (
            id INTEGER PRIMARY KEY,
            ts INTEGER NOT NULL,
            device TEXT NOT NULL,
            event_json TEXT NOT NULL
          );
        `);
      }
    };
    if (typeof this.ctx?.blockConcurrencyWhile === 'function') {
      this.ctx.blockConcurrencyWhile(initSchema);
    } else {
      void initSchema();
    }

    if (typeof this.ctx?.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair === 'function') {
      try {
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
      } catch {
        // Ignore in environments without WebSocketRequestResponsePair support.
      }
    }
  }

  _nextSeq() {
    if (!this.sql) {
      this.memSeq += 1;
      return this.memSeq;
    }
    const row = [...this.sql.exec("SELECT value FROM meta WHERE key = 'seq'")][0];
    const next = (row ? Number.parseInt(row.value, 10) : 0) + 1;
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('seq', ?)", String(next));
    return next;
  }

  _getWebSockets(tag) {
    if (typeof this.ctx?.getWebSockets !== 'function') return [];
    return tag ? this.ctx.getWebSockets(tag) : this.ctx.getWebSockets();
  }

  _connectedDevices() {
    const devices = new Set(this.sseClients.keys());
    for (const ws of this._getWebSockets()) {
      const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__plipAttachment;
      if (att?.device) devices.add(att.device);
    }
    return devices;
  }

  _prunePresence(now) {
    const active = this._connectedDevices();
    if (!this.sql) {
      for (const [device, info] of this.memPresence) {
        if (active.has(device)) continue;
        if (now - info.ts > PRESENCE_TTL_MS) this.memPresence.delete(device);
      }
      return;
    }
    const rows = [...this.sql.exec('SELECT device, ts FROM presence')];
    for (const row of rows) {
      if (active.has(row.device)) continue;
      if (now - Number(row.ts) > PRESENCE_TTL_MS) {
        this.sql.exec('DELETE FROM presence WHERE device = ?', row.device);
      }
    }
  }

  _listPresence(excludeDevice) {
    this._prunePresence(Date.now());
    if (!this.sql) {
      return [...this.memPresence.entries()]
        .filter(([device]) => device !== excludeDevice)
        .map(([, info]) => info.event);
    }
    return [...this.sql.exec('SELECT device, event_json FROM presence')]
      .filter((row) => row.device !== excludeDevice)
      .map((row) => JSON.parse(row.event_json));
  }

  _savePresence(device, event, ts) {
    if (!this.sql) {
      this.memPresence.set(device, { event, ts });
      return;
    }
    this.sql.exec(
      'INSERT OR REPLACE INTO presence (device, event_json, ts) VALUES (?, ?, ?)',
      device,
      JSON.stringify(event),
      ts,
    );
  }

  _deletePresence(device) {
    if (!this.sql) {
      this.memPresence.delete(device);
      return;
    }
    this.sql.exec('DELETE FROM presence WHERE device = ?', device);
  }

  _pruneRecentEvents(now) {
    if (!this.sql) {
      this.memEvents = this.memEvents.filter((ev) => now - ev.ts <= DEFAULT_REPLAY_TTL_MS);
      if (this.memEvents.length > DEFAULT_REPLAY_MAX_EVENTS) {
        this.memEvents.splice(0, this.memEvents.length - DEFAULT_REPLAY_MAX_EVENTS);
      }
      return;
    }
    const cutoff = now - DEFAULT_REPLAY_TTL_MS;
    this.sql.exec('DELETE FROM recent_events WHERE ts < ?', cutoff);
    const rows = [...this.sql.exec('SELECT id FROM recent_events ORDER BY id ASC')];
    if (rows.length > DEFAULT_REPLAY_MAX_EVENTS) {
      const dropUntil = Number(rows[rows.length - DEFAULT_REPLAY_MAX_EVENTS].id);
      this.sql.exec('DELETE FROM recent_events WHERE id < ?', dropUntil);
    }
  }

  _recordEvent(id, ts, device, eventJson) {
    this._pruneRecentEvents(ts);
    if (!this.sql) {
      this.memEvents.push({ id, ts, device, data: eventJson });
      if (this.memEvents.length > DEFAULT_REPLAY_MAX_EVENTS) {
        this.memEvents.splice(0, this.memEvents.length - DEFAULT_REPLAY_MAX_EVENTS);
      }
      return;
    }
    this.sql.exec(
      'INSERT INTO recent_events (id, ts, device, event_json) VALUES (?, ?, ?, ?)',
      id,
      ts,
      device,
      eventJson,
    );
  }

  _replayEventsAfter(lastEventId, excludeDevice) {
    if (!(lastEventId > 0)) return [];
    this._pruneRecentEvents(Date.now());
    if (!this.sql) {
      return this.memEvents
        .filter((ev) => ev.id > lastEventId && ev.device !== excludeDevice)
        .map((ev) => ({ id: ev.id, data: ev.data }));
    }
    return [
      ...this.sql.exec(
        'SELECT id, device, event_json FROM recent_events WHERE id > ? ORDER BY id ASC',
        lastEventId,
      ),
    ]
      .filter((row) => row.device !== excludeDevice)
      .map((row) => ({ id: Number(row.id), data: row.event_json }));
  }

  _checkEmitRate(now) {
    if (now - this.rate.windowStart > EMIT_RATE_WINDOW_MS) {
      this.rate.windowStart = now;
      this.rate.count = 0;
    }
    if (this.rate.count >= EMIT_RATE_MAX) return false;
    this.rate.count += 1;
    return true;
  }

  _broadcast(senderDevice, eventObj, eventId = null) {
    const serialized = JSON.stringify(eventObj);
    const wsEnvelope = JSON.stringify(
      eventId != null ? { id: eventId, event: eventObj } : { event: eventObj },
    );
    const sseFrame =
      eventId != null
        ? `event: plip\nid: ${eventId}\ndata: ${serialized}\n\n`
        : `event: plip\ndata: ${serialized}\n\n`;
    const sseBytes = new TextEncoder().encode(sseFrame);

    let delivered = 0;
    for (const ws of this._getWebSockets()) {
      const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__plipAttachment;
      if (att?.device === senderDevice) continue;
      try {
        ws.send(wsEnvelope);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'send_failed');
        } catch {
          // ignore
        }
      }
    }

    for (const [peerDevice, client] of [...this.sseClients]) {
      if (peerDevice === senderDevice) continue;
      try {
        client.controller.enqueue(sseBytes);
        delivered += 1;
      } catch {
        client.close();
      }
    }
    return delivered;
  }

  _processEvent(device, type, payload) {
    const now = Date.now();
    if (!this._checkEmitRate(now)) {
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const event = { type, device, ts: now, payload };
    let eventId = null;

    if (type === 'device.presence') {
      if (payload?.online === false) {
        this._deletePresence(device);
      } else {
        this._savePresence(device, event, now);
      }
    } else if (type !== 'tts.request' && type !== 'tts.response') {
      eventId = this._nextSeq();
      this._recordEvent(eventId, now, device, JSON.stringify(event));
    }

    const delivered = this._broadcast(device, event, eventId);
    return {
      status: 200,
      body: { ok: true, delivered, ...(eventId != null ? { eventId } : {}) },
    };
  }

  _notifyOffline(device, closedWs = null) {
    if (!device) return;
    const stillActive =
      this.sseClients.has(device) ||
      this._getWebSockets(device).some(
        (ws) => ws !== closedWs && (ws.readyState === 1 || ws.readyState === undefined),
      );
    if (stillActive) return;
    this._deletePresence(device);
    const offlineEvent = {
      type: 'device.presence',
      device,
      ts: Date.now(),
      payload: { online: false },
    };
    this._broadcast(device, offlineEvent, null);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = this.env?.PLIP_ORIGIN || 'https://plip.ycheung.cn';
    const cors = deviceCorsHeaders(request, origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === '/api/device-events/ws' && request.method === 'GET') {
      if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
        return new Response(JSON.stringify({ error: 'upgrade_required' }), {
          status: 426,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const device = url.searchParams.get('device') ?? '';
      if (!isValidDevice(device)) {
        return new Response(JSON.stringify({ error: 'invalid_device' }), {
          status: 400,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      for (const prev of this._getWebSockets(device)) {
        try {
          prev.close(1000, 'replaced');
        } catch {
          // ignore
        }
      }
      if (this._connectedDevices().size >= MAX_CLIENTS_PER_CHANNEL && !this._connectedDevices().has(device)) {
        return new Response(JSON.stringify({ error: 'too_many_clients' }), {
          status: 429,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [device]);
      if (typeof server.serializeAttachment === 'function') {
        server.serializeAttachment({ device });
      } else {
        server.__plipAttachment = { device };
      }

      const lastEventId = parsePositiveEventId(url.searchParams.get('lastEventId') ?? '');
      for (const peerEvent of this._listPresence(device)) {
        try {
          server.send(JSON.stringify({ event: peerEvent }));
        } catch {
          break;
        }
      }
      for (const missed of this._replayEventsAfter(lastEventId, device)) {
        try {
          server.send(JSON.stringify({ id: missed.id, event: JSON.parse(missed.data) }));
        } catch {
          break;
        }
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/api/device-events/emit' && request.method === 'POST') {
      const rawText = await request.text();
      const rawBytes = new TextEncoder().encode(rawText).byteLength;
      if (rawBytes > MAX_LIVE_TTS_BODY_BYTES) {
        return new Response(JSON.stringify({ error: 'payload_too_large' }), {
          status: 413,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        return new Response(JSON.stringify({ error: 'invalid_json' }), {
          status: 400,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const checked = validateDeviceEventPayload(body, rawBytes);
      if (!checked.ok) {
        return new Response(JSON.stringify({ error: checked.error }), {
          status: checked.status,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const result = this._processEvent(checked.device, checked.type, checked.payload);
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: {
          ...cors,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (url.pathname === '/api/device-events/stream' && request.method === 'GET') {
      const device = url.searchParams.get('device') ?? '';
      if (!isValidDevice(device)) {
        return new Response(JSON.stringify({ error: 'invalid_device' }), {
          status: 400,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const prevSse = this.sseClients.get(device);
      if (prevSse) prevSse.close();
      if (this._connectedDevices().size >= MAX_CLIENTS_PER_CHANNEL && !this._connectedDevices().has(device)) {
        return new Response(JSON.stringify({ error: 'too_many_clients' }), {
          status: 429,
          headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const lastEventId =
        parsePositiveEventId(request.headers.get('last-event-id') ?? '') ||
        parsePositiveEventId(url.searchParams.get('lastEventId') ?? '');
      const encoder = new TextEncoder();
      let heartbeatTimer = null;
      let maxLifeTimer = null;
      let closed = false;

      const stream = new ReadableStream({
        start: (controller) => {
          const close = () => {
            if (closed) return;
            closed = true;
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            if (maxLifeTimer) clearTimeout(maxLifeTimer);
            if (this.sseClients.get(device)?.controller === controller) {
              this.sseClients.delete(device);
              this._notifyOffline(device);
            }
            try {
              controller.close();
            } catch {
              // ignore
            }
          };
          this.sseClients.set(device, { controller, close });
          controller.enqueue(encoder.encode('retry: 3000\n: connected\n\n'));
          for (const peerEvent of this._listPresence(device)) {
            controller.enqueue(encoder.encode(`event: plip\ndata: ${JSON.stringify(peerEvent)}\n\n`));
          }
          for (const missed of this._replayEventsAfter(lastEventId, device)) {
            controller.enqueue(
              encoder.encode(`event: plip\nid: ${missed.id}\ndata: ${missed.data}\n\n`),
            );
          }
          heartbeatTimer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(': hb\n\n'));
            } catch {
              close();
            }
          }, SSE_HEARTBEAT_MS);
          maxLifeTimer = setTimeout(() => {
            close();
          }, SSE_MAX_LIFETIME_MS);
        },
        cancel: () => {
          const client = this.sseClients.get(device);
          if (client) client.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          ...cors,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  async webSocketMessage(ws, message) {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
      return;
    }
    if (typeof message !== 'string') return;
    const rawBytes = new TextEncoder().encode(message).byteLength;
    if (rawBytes > MAX_LIVE_TTS_BODY_BYTES) return;
    let body;
    try {
      body = JSON.parse(message);
    } catch {
      return;
    }
    const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__plipAttachment;
    const device = att?.device;
    if (!device || !ALLOWED_TYPES.has(body?.type)) return;
    const validated = validateDeviceEventPayload(
      {
        channel: '0'.repeat(64),
        device,
        type: body.type,
        payload: body.payload,
      },
      rawBytes,
    );
    if (!validated.ok) return;
    this._processEvent(device, validated.type, validated.payload);
  }

  async webSocketClose(ws) {
    const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__plipAttachment;
    this._notifyOffline(att?.device, ws);
  }

  async webSocketError(ws) {
    const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__plipAttachment;
    try {
      ws.close(1011, 'error');
    } catch {
      // ignore
    }
    this._notifyOffline(att?.device, ws);
  }
}
