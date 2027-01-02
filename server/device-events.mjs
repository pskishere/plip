/**
 * In-memory bidirectional device event bus for Plip.
 *
 * Control plane only: carries tiny signaling events (device presence, compute
 * job requests, live ASR progress, completion notices, library update pings)
 * between a user's signed-in desktop and mobile devices. A library ping may
 * name the ids of books just removed from the shelf; it never carries chapter
 * text, pictures, notes, or credentials. The durable copy stays in the user's cloud library.
 *
 * Devices sharing the same cloud account derive a 64-hex SHA-256 channel token
 * locally, so the server never learns the user's email or account identifier.
 */

import { readJsonBody, sendJson } from './http-guard.mjs';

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

const MAX_CHANNELS = 4000;
const MAX_CLIENTS_PER_CHANNEL = 8;
const MAX_PRESENCE_PER_CHANNEL = MAX_CLIENTS_PER_CHANNEL * 2;
const MAX_SSE_BUFFER_BYTES = 512 * 1024;
const MAX_CONTROL_BODY_BYTES = 4096;
const MAX_BODY_BYTES = 60 * 1024;
const MAX_LIVE_TTS_BODY_BYTES = 256 * 1024;
const MAX_LAN_ENCRYPTED_FIELD_CHARS = 1024;
const DEFAULT_REPLAY_MAX_EVENTS = 48;
const DEFAULT_REPLAY_TTL_MS = 60_000;
const HEARTBEAT_MS = 20_000;
const PRESENCE_TTL_MS = 95_000;
const PRESENCE_REFRESH_MS = 45_000;
const EMIT_RATE_WINDOW_MS = 10_000;
const EMIT_RATE_MAX = 60;

function readHeader(req, lowerName) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if (headers[lowerName] !== undefined) return headers[lowerName];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

function parsePositiveEventId(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!/^[1-9]\d{0,15}$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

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
    'Access-Control-Allow-Headers': 'Content-Type, Last-Event-ID',
    Vary: 'Origin',
  };
}

export function createDeviceEventBus({
  heartbeatMs = HEARTBEAT_MS,
  presenceTtlMs = PRESENCE_TTL_MS,
  presenceRefreshMs = PRESENCE_REFRESH_MS,
  replayMaxEvents = DEFAULT_REPLAY_MAX_EVENTS,
  replayTtlMs = DEFAULT_REPLAY_TTL_MS,
} = {}) {
  const maxReplayEvents = Math.max(0, Math.floor(replayMaxEvents));
  const maxReplayTtlMs = Math.max(0, replayTtlMs);

  /**
   * @type {Map<string, {
   *   clients: Map<string, import('node:http').ServerResponse>,
   *   presence: Map<string, { event: object, ts: number }>,
   *   rate: { windowStart: number, count: number },
   *   nextSeq: number,
   *   recentEvents: Array<{ id: number, ts: number, device: string, data: string }>
   * }>}
   */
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
        nextSeq: 0,
        recentEvents: [],
      };
      channels.set(channelId, entry);
    }
    return entry;
  }

  function prunePresence(entry, now) {
    for (const [deviceId, info] of entry.presence) {
      // Keep presence alive as long as the device's SSE stream is still open
      // and passing heartbeats — backgrounded desktop WebViews throttle JS timers.
      if (entry.clients.has(deviceId)) continue;
      if (now - info.ts > presenceTtlMs) entry.presence.delete(deviceId);
    }
  }

  function pruneRecentEvents(entry, now) {
    if (entry.recentEvents.length === 0) return;
    if (maxReplayEvents <= 0) {
      entry.recentEvents.length = 0;
      return;
    }
    let writeIdx = 0;
    for (let i = 0; i < entry.recentEvents.length; i += 1) {
      const ev = entry.recentEvents[i];
      if (now - ev.ts <= maxReplayTtlMs) {
        entry.recentEvents[writeIdx++] = ev;
      }
    }
    entry.recentEvents.length = writeIdx;
    if (entry.recentEvents.length > maxReplayEvents) {
      entry.recentEvents.splice(0, entry.recentEvents.length - maxReplayEvents);
    }
  }

  function cleanupChannel(channelId) {
    const entry = channels.get(channelId);
    if (!entry) return;
    const now = Date.now();
    prunePresence(entry, now);
    pruneRecentEvents(entry, now);
    if (entry.clients.size === 0 && entry.presence.size === 0 && entry.recentEvents.length === 0) {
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

  function writeSseRaw(channelId, entry, deviceId, res, data, eventId = null) {
    if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BUFFER_BYTES) {
      evictClient(channelId, entry, deviceId, res);
      return false;
    }
    const frame = eventId != null
      ? `event: plip\nid: ${eventId}\ndata: ${data}\n\n`
      : `event: plip\ndata: ${data}\n\n`;
    try {
      res.write(frame);
      return true;
    } catch {
      evictClient(channelId, entry, deviceId, res);
      return false;
    }
  }

  function writeSse(channelId, entry, deviceId, res, event, eventId = null) {
    return writeSseRaw(channelId, entry, deviceId, res, JSON.stringify(event), eventId);
  }

  function refreshLivePresence(channelId, entry, now) {
    for (const [presenceDevice, info] of [...entry.presence]) {
      if (!entry.clients.has(presenceDevice)) continue;
      if (now - info.ts < presenceRefreshMs) continue;
      // Re-broadcast presence on behalf of a live SSE-connected peer whose
      // backgrounded WebView throttled its periodic JS presence POST.
      const refreshed = { ...info.event, ts: now };
      info.event = refreshed;
      info.ts = now;
      const serialized = JSON.stringify(refreshed);
      for (const [peerDevice, peerRes] of [...entry.clients]) {
        if (peerDevice === presenceDevice) continue;
        writeSseRaw(channelId, entry, peerDevice, peerRes, serialized);
      }
    }
  }

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [channelId, entry] of [...channels]) {
      for (const [deviceId, res] of [...entry.clients]) {
        if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BUFFER_BYTES) {
          evictClient(channelId, entry, deviceId, res);
          continue;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          evictClient(channelId, entry, deviceId, res);
        }
      }
      refreshLivePresence(channelId, entry, now);
      prunePresence(entry, now);
      pruneRecentEvents(entry, now);
      if (entry.clients.size === 0 && entry.presence.size === 0 && entry.recentEvents.length === 0) {
        channels.delete(channelId);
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
        return sendJson(res, 400, { error: 'invalid_channel_or_device' }, headers);
      }
      const entry = getOrCreateChannel(channelId);
      if (!entry) {
        return sendJson(res, 503, { error: 'bus_capacity' }, headers);
      }
      // Replace any stale socket from the same deviceId before enforcing per-channel cap.
      const prev = entry.clients.get(deviceId);
      if (prev) {
        try { prev.end(); } catch { /* ignore */ }
        entry.clients.delete(deviceId);
      }
      if (entry.clients.size >= MAX_CLIENTS_PER_CHANNEL) {
        return sendJson(res, 429, { error: 'too_many_devices' }, headers);
      }

      const headerLastEventId = parsePositiveEventId(readHeader(req, 'last-event-id'));
      const queryLastEventId = parsePositiveEventId(url.searchParams.get('lastEventId'));
      const lastEventId = headerLastEventId > 0 ? headerLastEventId : queryLastEventId;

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
      refreshLivePresence(channelId, entry, now);
      prunePresence(entry, now);
      for (const [peerDevice, info] of entry.presence) {
        if (peerDevice !== deviceId) {
          if (!writeSse(channelId, entry, deviceId, res, info.event)) break;
        }
      }

      // Replay missed non-presence events after a short disconnect.
      pruneRecentEvents(entry, now);
      if (lastEventId > 0 && entry.clients.get(deviceId) === res) {
        for (const ev of entry.recentEvents) {
          if (ev.id <= lastEventId) continue;
          if (now - ev.ts > maxReplayTtlMs) continue;
          if (ev.device === deviceId) continue;
          if (!writeSseRaw(channelId, entry, deviceId, res, ev.data, ev.id)) {
            break;
          }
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
        body = await readJsonBody(req, MAX_LIVE_TTS_BODY_BYTES);
      } catch (err) {
        const status = err?.status || 400;
        return sendJson(res, status, { error: status === 413 ? 'payload_too_large' : 'invalid_json' }, headers);
      }
      const channelId = typeof body?.channel === 'string' ? body.channel : '';
      const deviceId = typeof body?.device === 'string' ? body.device : '';
      const type = typeof body?.type === 'string' ? body.type : '';
      const payload = body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? body.payload
        : {};
      if (!CHANNEL_PATTERN.test(channelId) || !DEVICE_PATTERN.test(deviceId) || !ALLOWED_TYPES.has(type)) {
        return sendJson(res, 400, { error: 'invalid_event' }, headers);
      }
      const isEncryptedLiveTranslate = type === 'translate.request' || type === 'translate.response';
      const isEncryptedLiveTts = type === 'tts.request' || type === 'tts.response';
      const maxAllowedBytes = isEncryptedLiveTts
        ? MAX_LIVE_TTS_BODY_BYTES
        : isEncryptedLiveTranslate
          ? MAX_BODY_BYTES
          : MAX_CONTROL_BODY_BYTES;
      if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxAllowedBytes) {
        return sendJson(res, 413, { error: 'payload_too_large' }, headers);
      }
      if (type === 'device.presence' && payload.lanEncrypted !== undefined && payload.lanEncrypted !== null) {
        const lan = payload.lanEncrypted;
        if (
          typeof lan !== 'object' ||
          Array.isArray(lan) ||
          typeof lan.iv !== 'string' ||
          typeof lan.ct !== 'string' ||
          lan.iv.length === 0 ||
          lan.ct.length === 0
        ) {
          return sendJson(res, 400, { error: 'invalid_event' }, headers);
        }
        if (lan.iv.length > MAX_LAN_ENCRYPTED_FIELD_CHARS || lan.ct.length > MAX_LAN_ENCRYPTED_FIELD_CHARS) {
          return sendJson(res, 413, { error: 'payload_too_large' }, headers);
        }
        payload.lanEncrypted = { iv: lan.iv, ct: lan.ct };
      }
      const entry = getOrCreateChannel(channelId);
      if (!entry) {
        return sendJson(res, 503, { error: 'bus_capacity' }, headers);
      }
      const now = Date.now();
      if (now - entry.rate.windowStart > EMIT_RATE_WINDOW_MS) {
        entry.rate.windowStart = now;
        entry.rate.count = 0;
      }
      entry.rate.count += 1;
      if (entry.rate.count > EMIT_RATE_MAX) {
        return sendJson(res, 429, { error: 'rate_limited' }, headers);
      }

      const event = { type, device: deviceId, ts: now, payload };
      const serialized = JSON.stringify(event);
      let eventId = null;
      if (type === 'device.presence') {
        refreshLivePresence(channelId, entry, now);
        prunePresence(entry, now);
        if (payload.online === false) {
          entry.presence.delete(deviceId);
        } else {
          entry.presence.delete(deviceId);
          while (entry.presence.size >= MAX_PRESENCE_PER_CHANNEL) {
            const oldest = entry.presence.keys().next().value;
            if (oldest === undefined) break;
            entry.presence.delete(oldest);
          }
          entry.presence.set(deviceId, { event, ts: now });
        }
      } else if (!isEncryptedLiveTts) {
        eventId = ++entry.nextSeq;
        if (maxReplayEvents > 0) {
          entry.recentEvents.push({ id: eventId, ts: now, device: deviceId, data: serialized });
          pruneRecentEvents(entry, now);
        }
      }

      let delivered = 0;
      for (const [peerDevice, peerRes] of [...entry.clients]) {
        if (peerDevice === deviceId) continue;
        if (writeSseRaw(channelId, entry, peerDevice, peerRes, serialized, eventId)) {
          delivered += 1;
        }
      }

      return sendJson(
        res,
        200,
        eventId != null ? { ok: true, delivered, id: eventId } : { ok: true, delivered },
        headers,
      );
    }

    return sendJson(res, 404, { error: 'not_found' }, headers);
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
