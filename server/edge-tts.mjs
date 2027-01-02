// Zero-dependency Microsoft Edge Neural TTS relay for the web reader.
// Mirrors src-tauri/src/edge_tts.rs (edge-tts-rust 0.1.7 Sec-MS-GEC v2 protocol).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import tls from 'node:tls';
import {
  ApiError,
  assertSameOrigin,
  createRequestAbort,
  readJsonBody,
  sendJson,
} from './http-guard.mjs';

const EDGE_HOST = 'speech.platform.bing.com';
const EDGE_WS_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_MAJOR_VERSION = '143';
const SEC_MS_GEC_VERSION = '2-143.0.3650.75';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const DEFAULT_VOICE = 'en-US-AvaMultilingualNeural';
const WINDOWS_EPOCH_OFFSET_SECONDS = 11_644_473_600n;
const MAX_TEXT_CHARS = 4000;
const MAX_CHUNK_BYTES = 2800;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`;
const COPYRIGHT_PREFIX = Buffer.from('Copyright (C) Microsoft Corporation. All rights reserved.', 'utf8');

const CS64_COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0],
  [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5],
  [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6],
  [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3],
  [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1],
  [0xCB49E3C6, 0xC5626167],
];

const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xF2F90B1A;
const CS64_ADJUSTMENT1 = 0x0B1A0000;

const rol16 = v => (((v << 16) | (v >>> 16)) >>> 0);
const add32 = (a, b) => ((a + b) >>> 0);
const mul32 = (a, b) => (Math.imul(a, b) >>> 0);

function wordsLe4Even(data) {
  if (!data.length) return [];
  const fullLen = data.length - (data.length % 4);
  const words = [];
  for (let i = 0; i < fullLen; i += 4) {
    words.push(data.readUInt32LE(i));
  }
  if (fullLen < data.length) {
    const tail = Buffer.alloc(4);
    data.copy(tail, 0, fullLen);
    words.push(tail.readUInt32LE(0));
  }
  if (words.length % 2 !== 0) words.push(0);
  return words;
}

function cs64Digest(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors = [mul32(keyA, CS64_FACTOR), mul32(keyB, CS64_FACTOR)];
  const terms = [];
  const offsets = [];

  for (let i = 0; i < CS64_COEFFICIENTS.length; i++) {
    const [coeff, offset] = CS64_COEFFICIENTS[i];
    terms.push(mul32(coeff, factors[i % 2]));
    offsets.push(offset >>> 0);
  }

  const prepended = Buffer.alloc(1 + data.length);
  data.copy(prepended, 1);
  const words = wordsLe4Even(prepended);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const key = i % 2 === 0 ? keyA : keyB;
    let term = mul32(word, key);
    const mult = i % 2 === 0 ? 0xEF0569FB : 0xC31713DB;
    let offset = mul32(rol16(word), mult);
    if (i === 0) {
      term = add32(term, mul32(CS64_ADJUSTMENT0, factors[0]));
      offset = add32(offset, CS64_ADJUSTMENT1);
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];

    let t = rol16(add32(offsets[i], x));
    let q = mul32(t, 0x76F50F34);
    swapAcc = add32(swapAcc, add32(mul32(rol16(q), 0xC3EFEA97), q));

    t = rol16(add32(offsets[i + 1], y));
    q = mul32(t, 0x1881CE3C);
    swapLast = add32(mul32(rol16(q), 0x35BD1EC9), q);
    swapAcc = add32(swapAcc, swapLast);

    state = add32(mul32(state, keyA), x);
    state = mul32(rol16(state), 0xCF98B111);
    state = mul32(rol16(state), 0x87085B9F);
    state = mul32(rol16(state), 0x12CEB96D);
    state = mul32(rol16(state), 0x257E1D83);
    acc = add32(acc, state);

    t = add32(mul32(state, keyB), y);
    t = mul32(rol16(t), 0xA27416F5);
    t = mul32(rol16(t), 0xD38396FF);
    state = mul32(rol16(mul32(rol16(t), 0x7C932B89)), 0xBFA49F69);
    acc = add32(acc, state);
  }

  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

function generateSecMsGecFromTicks(windowsTicks, token = TRUSTED_CLIENT_TOKEN) {
  const strToHash = `${windowsTicks}${token}`;
  const data = Buffer.from(strToHash, 'utf8');
  const digest = createHash('sha256').update(COPYRIGHT_PREFIX).update(data).digest();
  const [w0, w1] = cs64Digest(data, digest);
  const cs64Bytes = Buffer.alloc(8);
  cs64Bytes.writeUInt32LE(w0, 0);
  cs64Bytes.writeUInt32LE(w1, 4);
  return `${cs64Bytes.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

function generateSecMsGec(nowMs = Date.now()) {
  const unixSeconds = BigInt(Math.floor(nowMs / 1000));
  const rounded = ((unixSeconds + WINDOWS_EPOCH_OFFSET_SECONDS) / 300n) * 300n;
  return generateSecMsGecFromTicks(rounded * 10_000_000n, TRUSTED_CLIENT_TOKEN);
}

function formatRatePercent(rate) {
  const num = Number.isFinite(Number(rate)) ? Number(rate) : 1.0;
  const clamped = Math.min(2.2, Math.max(0.5, num));
  const pct = Math.round((clamped - 1.0) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function normalizeVoice(input) {
  const raw = typeof input === 'string' && input.trim() ? input.trim() : DEFAULT_VOICE;
  if (raw.startsWith('Microsoft Server Speech Text to Speech Voice (')) {
    if (!raw.endsWith(')') || !raw.includes(', ') || /[<>&'"]/.test(raw)) {
      throw new ApiError('invalid_request', 400);
    }
    return raw;
  }
  const match = /^([a-z]{2,3})-([A-Z]{2})-([A-Za-z0-9-]+Neural)$/.exec(raw);
  if (!match) throw new ApiError('invalid_request', 400);
  let [, language, region, name] = match;
  const dash = name.indexOf('-');
  if (dash !== -1) {
    region = `${region}-${name.slice(0, dash)}`;
    name = name.slice(dash + 1);
  }
  if (!name.endsWith('Neural')) throw new ApiError('invalid_request', 400);
  return `Microsoft Server Speech Text to Speech Voice (${language}-${region}, ${name})`;
}

function escapeSsmlText(text) {
  return String(text)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ' ')
    .replace(/&(?!(?:amp|lt|gt|quot|apos);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function splitChunks(text, maxBytes = MAX_CHUNK_BYTES) {
  const chunks = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    if (Buffer.byteLength(remaining, 'utf8') <= maxBytes) {
      chunks.push(remaining);
      break;
    }
    let cut = Math.min(remaining.length, maxBytes);
    while (cut > 1 && Buffer.byteLength(remaining.slice(0, cut), 'utf8') > maxBytes) {
      cut = Math.floor(cut * 0.85);
    }
    const window = remaining.slice(0, cut);
    const boundary = Math.max(
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('\n'),
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf(' '),
    );
    if (boundary > cut * 0.4) cut = boundary + 1;
    const part = remaining.slice(0, cut).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(cut).trimStart();
  }
  return chunks;
}

function jsTimestamp() {
  return `${new Date().toUTCString().replace('GMT', 'GMT+0000')} (Coordinated Universal Time)`;
}

function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer, 'utf8');
  const mask = randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function synthesizeChunk(text, normalizedVoice, rateStr, timeoutMs = 20000, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError('aborted', 499));
      return;
    }
    const connectionId = randomUUID().replaceAll('-', '');
    const muid = randomBytes(16).toString('hex').toUpperCase();
    const secMsGec = generateSecMsGec();
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    const path = `${EDGE_WS_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${connectionId}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;

    let settled = false;
    let handshakeDone = false;
    let buffer = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragParts = [];
    let fragBytes = 0;
    const audioChunks = [];
    let audioBytes = 0;

    const socket = tls.connect({
      host: EDGE_HOST,
      port: 443,
      servername: EDGE_HOST,
    });

    const timer = setTimeout(() => {
      fail(new ApiError('timeout', 504));
    }, timeoutMs);

    const onAbort = () => fail(new ApiError('aborted', 499));
    signal?.addEventListener('abort', onAbort, { once: true });

    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
    }

    function finish(audio) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(audio);
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    function handleMessage(opcode, payload) {
      if (opcode === 0x8) {
        if (audioBytes > 0) finish(Buffer.concat(audioChunks, audioBytes));
        else fail(new ApiError('unavailable', 502));
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xA, payload));
        return;
      }
      if (opcode === 0xA) return;

      if (opcode === 0x1) {
        const textFrame = payload.toString('utf8');
        const sep = textFrame.indexOf('\r\n\r\n');
        const headerStr = sep >= 0 ? textFrame.slice(0, sep) : textFrame;
        if (/^Path:\s*turn\.end\s*$/im.test(headerStr)) {
          if (audioBytes === 0) {
            fail(new ApiError('unavailable', 502));
          } else {
            finish(Buffer.concat(audioChunks, audioBytes));
          }
        }
        return;
      }

      if (opcode === 0x2) {
        if (payload.length < 2) return;
        const headerLen = payload.readUInt16BE(0);
        const headerEnd = 2 + headerLen;
        if (headerEnd > payload.length) return;
        const headerStr = payload.subarray(2, headerEnd).toString('utf8');
        if (!/^Path:\s*audio\s*$/im.test(headerStr)) return;
        let bodyStart = headerEnd;
        if (payload[bodyStart] === 0x0d && payload[bodyStart + 1] === 0x0a) bodyStart += 2;
        const audio = payload.subarray(bodyStart);
        if (audio.length === 0) return;
        audioBytes += audio.length;
        if (audioBytes > MAX_AUDIO_BYTES) {
          fail(new ApiError('unavailable', 502));
          return;
        }
        audioChunks.push(Buffer.from(audio));
      }
    }

    function drainFrames() {
      while (!settled && buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_AUDIO_BYTES)) {
            fail(new ApiError('unavailable', 502));
            return;
          }
          len = Number(bigLen);
          offset = 10;
        }
        if (masked) offset += 4;
        if (buffer.length < offset + len) return;

        let payload = buffer.subarray(offset, offset + len);
        if (masked) {
          const mask = buffer.subarray(offset - 4, offset);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        buffer = buffer.subarray(offset + len);

        if (opcode >= 0x8) {
          handleMessage(opcode, payload);
          continue;
        }
        if (opcode !== 0) {
          fragOpcode = opcode;
          fragParts = [payload];
          fragBytes = payload.length;
        } else if (fragOpcode !== 0) {
          fragBytes += payload.length;
          if (fragBytes > MAX_AUDIO_BYTES) {
            fail(new ApiError('unavailable', 502));
            return;
          }
          fragParts.push(payload);
        }
        if (fin && fragOpcode !== 0) {
          const full = fragParts.length === 1 ? fragParts[0] : Buffer.concat(fragParts, fragBytes);
          const finalOpcode = fragOpcode;
          fragOpcode = 0;
          fragParts = [];
          fragBytes = 0;
          handleMessage(finalOpcode, full);
        }
      }
    }

    socket.on('secureConnect', () => {
      const request = [
        `GET ${path} HTTP/1.1`,
        `Host: ${EDGE_HOST}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Pragma: no-cache',
        'Cache-Control: no-cache',
        'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        `User-Agent: ${USER_AGENT}`,
        'Accept-Language: en-US,en;q=0.9',
        `Cookie: muid=${muid};`,
        '',
        '',
      ].join('\r\n');
      socket.write(request);
    });

    socket.on('data', chunk => {
      if (settled) return;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (!handshakeDone) {
        const endIdx = buffer.indexOf('\r\n\r\n');
        if (endIdx === -1) {
          if (buffer.length > 16384) fail(new ApiError('unavailable', 502));
          return;
        }
        const headerText = buffer.subarray(0, endIdx).toString('utf8');
        buffer = buffer.subarray(endIdx + 4);
        const statusLine = headerText.split('\r\n')[0] ?? '';
        if (!statusLine.includes(' 101 ')) {
          fail(new ApiError('unavailable', 502));
          return;
        }
        const acceptMatch = /^Sec-WebSocket-Accept:\s*(.+)$/im.exec(headerText);
        if (!acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
          fail(new ApiError('unavailable', 502));
          return;
        }
        handshakeDone = true;

        const configPayload = JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: {
                  sentenceBoundaryEnabled: false,
                  wordBoundaryEnabled: false,
                },
                outputFormat: OUTPUT_FORMAT,
              },
            },
          },
        });
        const configMsg = `X-Timestamp:${jsTimestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${configPayload}\r\n`;
        const requestId = randomUUID().replaceAll('-', '');
        const localeMatch = /\(([a-z]{2,3}-[A-Z]{2}(?:-[A-Za-z]+)?),\s/.exec(normalizedVoice);
        const voiceLocale = localeMatch?.[1] || 'en-US';
        const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${voiceLocale}'><voice name='${normalizedVoice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>${escapeSsmlText(text)}</prosody></voice></speak>`;
        const ssmlMsg = `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${jsTimestamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`;

        socket.write(encodeWsFrame(0x1, configMsg));
        socket.write(encodeWsFrame(0x1, ssmlMsg));
      }
      drainFrames();
    });

    socket.on('error', () => fail(new ApiError('unavailable', 502)));
    socket.on('close', () => {
      if (!settled) {
        if (audioBytes > 0) finish(Buffer.concat(audioChunks, audioBytes));
        else fail(new ApiError('unavailable', 502));
      }
    });
  });
}

const AUDIO_CACHE_MAX_ENTRIES = 128;
const AUDIO_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const audioCache = new Map();
let audioCacheBytes = 0;

function rememberAudio(key, buffer) {
  if (buffer.length > 4 * 1024 * 1024) return;
  const prev = audioCache.get(key);
  if (prev) {
    audioCacheBytes -= prev.length;
    audioCache.delete(key);
  }
  audioCache.set(key, buffer);
  audioCacheBytes += buffer.length;
  while (audioCache.size > AUDIO_CACHE_MAX_ENTRIES || audioCacheBytes > AUDIO_CACHE_MAX_BYTES) {
    const oldest = audioCache.keys().next().value;
    if (oldest === undefined) break;
    audioCacheBytes -= audioCache.get(oldest).length;
    audioCache.delete(oldest);
  }
}

async function synthesizeEdgeTts(text, voice = DEFAULT_VOICE, rate = 1.0, signal) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean || clean.length > MAX_TEXT_CHARS) throw new ApiError('invalid_request', 400);
  const normalizedVoice = normalizeVoice(voice);
  const rateStr = formatRatePercent(rate);
  const cacheKey = `${normalizedVoice}|${rateStr}|${clean}`;
  const cached = audioCache.get(cacheKey);
  if (cached) {
    audioCache.delete(cacheKey);
    audioCache.set(cacheKey, cached);
    return cached;
  }
  const chunks = splitChunks(clean, MAX_CHUNK_BYTES);
  const buffers = [];
  for (const chunk of chunks) {
    if (signal?.aborted) throw new ApiError('aborted', 499);
    buffers.push(await synthesizeChunk(chunk, normalizedVoice, rateStr, 20000, signal));
  }
  const combined = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
  if (!combined.length) throw new ApiError('unavailable', 502);
  rememberAudio(cacheKey, combined);
  return combined;
}

export {
  EDGE_HOST,
  EDGE_WS_PATH,
  TRUSTED_CLIENT_TOKEN,
  SEC_MS_GEC_VERSION,
  OUTPUT_FORMAT,
  DEFAULT_VOICE,
  USER_AGENT,
  MAX_TEXT_CHARS,
  MAX_CHUNK_BYTES,
  MAX_AUDIO_BYTES,
  generateSecMsGec,
  formatRatePercent,
  normalizeVoice,
  escapeSsmlText,
  splitChunks,
  jsTimestamp,
};

export function edgeTtsApi(req, res, next, { basePath = '/app', origin, synthesize = synthesizeEdgeTts } = {}) {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  const relative = basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname;
  const route = relative.match(/^\/api\/tts\/(status|synthesize)$/);
  if (!route) return next();
  const action = route[1];

  (async () => {
    const read = action === 'status';
    if (req.method !== (read ? 'GET' : 'POST')) throw new ApiError('invalid_request', 405);
    assertSameOrigin(req, {
      origin: origin || '',
      allowMissingOrigin: read,
      checkHost: Boolean(origin),
      errorCode: 'invalid_request',
    });

    if (action === 'status') {
      return sendJson(res, 200, { ready: true, message: '微软在线语音' });
    }

    const body = await readJsonBody(req, 32 * 1024, {
      tooLargeCode: 'invalid_request',
      invalidJsonCode: 'invalid_request',
    });
    const { signal, cleanup } = createRequestAbort(res);
    let audio;
    try {
      audio = await synthesize(body?.text, body?.voice, body?.rate, signal);
    } finally {
      cleanup();
    }
    if (signal.aborted || res.destroyed) return;
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': String(audio.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(audio);
  })().catch(error => {
    if (res.headersSent || res.destroyed || error?.message === 'aborted') return res.destroy();
    const code = error instanceof ApiError ? error.message : 'unavailable';
    console.error(`[edge-tts] ${action} failed:`, code, error?.message ?? '');
    sendJson(res, error?.status ?? 502, { error: code });
  });
}
