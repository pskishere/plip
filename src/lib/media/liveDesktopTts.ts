import { invoke } from '@tauri-apps/api/core';
import type { LocalTtsModelVariant } from '../../types/book';
import { isTauriApp } from '../native/runtimeEnv';
import { decryptBusPayload, encryptBusPayload, type EncryptedBusEnvelope } from './deviceBusCrypto';
import { getPreferredDesktopDeviceId, rankDesktopPeers } from './desktopComputeRouting';
import {
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  ensureDeviceBusConnected,
  getActiveDeviceBusSecret,
  getDeviceBusSnapshot,
  isDeviceBusActive,
  type DeviceBusEvent,
} from './deviceEventBus';

export interface LiveTtsRequestPayload {
  reqId: string;
  text: string;
  voice: string;
  modelVariant?: LocalTtsModelVariant;
  customPromptText?: string;
  numSteps?: number;
}

export type LiveTtsErrorCode =
  | 'offline'
  | 'unsupported'
  | 'model_not_ready'
  | 'timeout'
  | 'busy'
  | 'payload_too_large'
  | 'engine';

export interface LiveTtsResponsePayload {
  reqId: string;
  ok: boolean;
  audioBase64?: string;
  mime?: string;
  errorCode?: LiveTtsErrorCode;
  errorMessage?: string;
}

interface LiveTtsWireEnvelope extends EncryptedBusEnvelope {
  reqId: string;
}

export class DesktopLiveTtsError extends Error {
  readonly code: LiveTtsErrorCode;

  constructor(code: LiveTtsErrorCode, message?: string) {
    super(message || code);
    this.name = 'DesktopLiveTtsError';
    this.code = code;
  }
}

const DEFAULT_LIVE_TTS_TIMEOUT_MS = 22_000;
const MAX_LIVE_TTS_TEXT_CHARS = 1500;
const MAX_FAILOVER_DESKTOPS = 3;
/** Keep encrypted JSON envelope safely below the 256 KiB bus relay cap. */
export const MAX_LIVE_TTS_RELAY_AUDIO_BASE64_CHARS = 175_000;

function isRetryableLiveTtsError(code: LiveTtsErrorCode): boolean {
  return (
    code === 'offline'
    || code === 'timeout'
    || code === 'busy'
    || code === 'model_not_ready'
    || code === 'unsupported'
    || code === 'engine'
  );
}

function createLiveTtsRequestId(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `ltts_${Date.now().toString(36)}_${hex}`;
  }
  return `ltts_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function encodeEncryptedLiveTtsRequest(
  secret: string,
  payload: LiveTtsRequestPayload,
): Promise<LiveTtsWireEnvelope | null> {
  const box = await encryptBusPayload(secret, payload);
  if (!box) return null;
  return { reqId: payload.reqId, iv: box.iv, ct: box.ct };
}

export async function parseEncryptedLiveTtsRequest(
  secret: string,
  wire: Record<string, unknown> | undefined,
): Promise<LiveTtsRequestPayload | null> {
  if (!wire || typeof wire.reqId !== 'string' || !wire.reqId) return null;
  const decoded = await decryptBusPayload<LiveTtsRequestPayload>(secret, {
    iv: wire.iv,
    ct: wire.ct,
  });
  if (!decoded || decoded.reqId !== wire.reqId) return null;
  if (
    typeof decoded.text !== 'string'
    || !decoded.text.trim()
    || decoded.text.length > MAX_LIVE_TTS_TEXT_CHARS
    || typeof decoded.voice !== 'string'
    || !decoded.voice.trim()
    || decoded.voice.length > 80
  ) {
    return null;
  }
  return {
    reqId: decoded.reqId,
    text: decoded.text.trim(),
    voice: decoded.voice.trim(),
    ...(decoded.modelVariant === 'qwen3' || decoded.modelVariant === 'fp32' || decoded.modelVariant === 'compact'
      ? { modelVariant: decoded.modelVariant }
      : {}),
    ...(typeof decoded.customPromptText === 'string' && decoded.customPromptText.trim()
      ? { customPromptText: decoded.customPromptText.trim().slice(0, 400) }
      : {}),
    ...(typeof decoded.numSteps === 'number' && Number.isFinite(decoded.numSteps)
      ? { numSteps: Math.max(2, Math.min(16, Math.round(decoded.numSteps))) }
      : {}),
  };
}

export async function encodeEncryptedLiveTtsResponse(
  secret: string,
  payload: LiveTtsResponsePayload,
): Promise<LiveTtsWireEnvelope | null> {
  const box = await encryptBusPayload(secret, payload);
  if (!box) return null;
  return { reqId: payload.reqId, iv: box.iv, ct: box.ct };
}

export async function parseEncryptedLiveTtsResponse(
  secret: string,
  wire: Record<string, unknown> | undefined,
): Promise<LiveTtsResponsePayload | null> {
  if (!wire || typeof wire.reqId !== 'string' || !wire.reqId) return null;
  const decoded = await decryptBusPayload<LiveTtsResponsePayload>(secret, {
    iv: wire.iv,
    ct: wire.ct,
  });
  if (!decoded || decoded.reqId !== wire.reqId || typeof decoded.ok !== 'boolean') return null;
  return decoded;
}

export function canRequestDesktopLiveTts(): boolean {
  const bus = getDeviceBusSnapshot();
  return Boolean(
    getActiveDeviceBusSecret()
    && bus.hasLiveTtsDesktop
    && (bus.connected || isDeviceBusActive()),
  );
}

export interface RequestDesktopLiveTtsParams {
  text: string;
  voice: string;
  modelVariant?: LocalTtsModelVariant;
  customPromptText?: string;
  numSteps?: number;
  /** Skip LAN direct attempt (for callers that already tried LAN in Rust, e.g. iOS native bridge). */
  skipLan?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DesktopLiveTtsResult {
  audioBase64: string;
  mime: string;
  dataUrl: string;
  transport: 'lan' | 'bus';
}

interface NativeLanLiveTtsResponse {
  audioBase64: string;
  mime: string;
}

/**
 * Request real-time single-sentence TTS from an online desktop peer running
 * ZipVoice / Qwen3. Tries authenticated LAN direct HTTP first (same Wi-Fi,
 * zero relay latency, no frame size ceiling) and falls back to the end-to-end
 * encrypted device event bus (works across cellular / remote networks).
 */
export async function requestDesktopLiveTts(
  params: RequestDesktopLiveTtsParams,
): Promise<DesktopLiveTtsResult> {
  const { signal, timeoutMs = DEFAULT_LIVE_TTS_TIMEOUT_MS } = params;
  signal?.throwIfAborted();

  const trimmed = params.text.trim();
  const voice = params.voice.trim();
  if (!trimmed || trimmed.length > MAX_LIVE_TTS_TEXT_CHARS || !voice) {
    throw new DesktopLiveTtsError('payload_too_large');
  }

  // 1. Prefer authenticated LAN direct HTTP when running in native Tauri app.
  if (!params.skipLan && isTauriApp()) {
    try {
      const lanHit = await invoke<NativeLanLiveTtsResponse | null>('lan_peer_live_tts', {
        request: {
          text: trimmed,
          voice,
          ...(params.modelVariant ? { modelVariant: params.modelVariant } : {}),
          ...(params.customPromptText ? { customPromptText: params.customPromptText } : {}),
          ...(params.numSteps !== undefined ? { numSteps: params.numSteps } : {}),
        },
      });
      signal?.throwIfAborted();
      if (lanHit?.audioBase64) {
        const mime = lanHit.mime === 'audio/wav' ? 'audio/wav' : 'audio/mpeg';
        return {
          audioBase64: lanHit.audioBase64,
          mime,
          dataUrl: `data:${mime};base64,${lanHit.audioBase64}`,
          transport: 'lan',
        };
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // Fall through to encrypted device event bus relay.
    }
  }

  const tryNativeBusRelay = async (): Promise<DesktopLiveTtsResult | null> => {
    if (params.skipLan || !isTauriApp()) return null;
    try {
      const nativeHit = await invoke<NativeLanLiveTtsResponse | null>('device_bus_live_tts', {
        request: {
          text: trimmed,
          voice,
          ...(params.modelVariant ? { modelVariant: params.modelVariant } : {}),
          ...(params.customPromptText ? { customPromptText: params.customPromptText } : {}),
          ...(params.numSteps !== undefined ? { numSteps: params.numSteps } : {}),
        },
      });
      signal?.throwIfAborted();
      if (nativeHit?.audioBase64) {
        const mime = nativeHit.mime === 'audio/wav' ? 'audio/wav' : 'audio/mpeg';
        return {
          audioBase64: nativeHit.audioBase64,
          mime,
          dataUrl: `data:${mime};base64,${nativeHit.audioBase64}`,
          transport: 'bus',
        };
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
    }
    return null;
  };

  // 2. Cross-network fallback over end-to-end encrypted device event bus.
  let bus = getDeviceBusSnapshot();
  if (!bus.connected) {
    await ensureDeviceBusConnected(3_500, signal);
    signal?.throwIfAborted();
    bus = getDeviceBusSnapshot();
  }
  const secret = getActiveDeviceBusSecret();
  if (!bus.connected || !bus.hasLiveTtsDesktop || !secret || typeof window === 'undefined') {
    const nativeFallback = await tryNativeBusRelay();
    if (nativeFallback) return nativeFallback;
    throw new DesktopLiveTtsError('offline');
  }

  const ranked = rankDesktopPeers(
    bus.peers,
    { kind: 'live_tts', ttsVariant: params.modelVariant ?? null },
    getPreferredDesktopDeviceId(),
  ).slice(0, MAX_FAILOVER_DESKTOPS);
  if (ranked.length === 0) {
    const nativeFallback = await tryNativeBusRelay();
    if (nativeFallback) return nativeFallback;
    throw new DesktopLiveTtsError('offline');
  }

  const deadline = Date.now() + Math.max(100, timeoutMs);
  let lastError: unknown = new DesktopLiveTtsError('offline');

  try {
    for (let i = 0; i < ranked.length; i += 1) {
      signal?.throwIfAborted();
      const targetPeer = ranked[i].peer;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        lastError = new DesktopLiveTtsError('timeout');
        break;
      }
      const attemptTimeoutMs =
        i < ranked.length - 1
          ? Math.min(remainingMs, Math.max(150, Math.floor(timeoutMs * 0.6)))
          : remainingMs;

      const reqId = createLiveTtsRequestId();
      const wire = await encodeEncryptedLiveTtsRequest(secret, {
        reqId,
        text: trimmed,
        voice,
        ...(params.modelVariant ? { modelVariant: params.modelVariant } : {}),
        ...(params.customPromptText ? { customPromptText: params.customPromptText.slice(0, 400) } : {}),
        ...(params.numSteps !== undefined ? { numSteps: params.numSteps } : {}),
      });
      if (!wire) {
        throw new DesktopLiveTtsError('offline');
      }

      try {
        return await new Promise<DesktopLiveTtsResult>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            window.clearTimeout(timer);
            window.removeEventListener(DEVICE_BUS_EVENT, onEvent);
            signal?.removeEventListener('abort', onAbort);
          };
          const finishResolve = (value: DesktopLiveTtsResult) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
          };
          const finishReject = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };
          const onAbort = () => {
            finishReject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          };
          const onEvent = (raw: Event) => {
            const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
            if (!detail || detail.type !== 'tts.response') return;
            if (detail.payload?.reqId !== reqId) return;
            const fromTarget = detail.device === targetPeer.device;
            void parseEncryptedLiveTtsResponse(secret, detail.payload).then((res) => {
              if (!res || settled) return;
              if (res.ok && typeof res.audioBase64 === 'string' && res.audioBase64) {
                const mime = res.mime === 'audio/wav' ? 'audio/wav' : 'audio/mpeg';
                finishResolve({
                  audioBase64: res.audioBase64,
                  mime,
                  dataUrl: `data:${mime};base64,${res.audioBase64}`,
                  transport: 'bus',
                });
                return;
              }
              // Ignore error responses from non-targeted legacy peers so the
              // targeted desktop still has a chance to succeed.
              if (!fromTarget) return;
              finishReject(new DesktopLiveTtsError(res.errorCode ?? 'engine', res.errorMessage));
            });
          };

          const timer = window.setTimeout(() => {
            finishReject(new DesktopLiveTtsError('timeout'));
          }, attemptTimeoutMs);

          window.addEventListener(DEVICE_BUS_EVENT, onEvent);
          signal?.addEventListener('abort', onAbort, { once: true });

          const outbound = { ...wire, targetDevice: targetPeer.device };
          void emitDeviceEvent('tts.request', outbound).then(async (sent) => {
            if (sent || settled) return;
            const recovered = await ensureDeviceBusConnected(2_000, signal);
            if (settled) return;
            if (recovered && await emitDeviceEvent('tts.request', outbound)) return;
            if (!settled) {
              finishReject(new DesktopLiveTtsError('offline'));
            }
          });
        });
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        lastError = err;
        const canFailover =
          i < ranked.length - 1
          && err instanceof DesktopLiveTtsError
          && isRetryableLiveTtsError(err.code);
        if (!canFailover) throw err;
      }
    }
    throw lastError;
  } catch (err) {
    if (
      err instanceof DesktopLiveTtsError
      && (err.code === 'offline' || err.code === 'timeout')
    ) {
      const nativeFallback = await tryNativeBusRelay();
      if (nativeFallback) return nativeFallback;
    }
    throw err;
  }
}
