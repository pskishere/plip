import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef } from 'react';
import { canRunDesktopComputeJobs } from '../lib/media/desktopComputeJobs';
import {
  adjustLocalWorkloadCount,
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  getActiveDeviceBusSecret,
  getOrCreateDeviceId,
  setLocalWorkloadCount,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import {
  encodeEncryptedLiveTtsResponse,
  MAX_LIVE_TTS_RELAY_AUDIO_BASE64_CHARS,
  parseEncryptedLiveTtsRequest,
  type LiveTtsErrorCode,
  type LiveTtsRequestPayload,
  type LiveTtsResponsePayload,
} from '../lib/media/liveDesktopTts';
import { localModelCoordinator, normalizeLocalTtsVariant } from '../lib/native/localModelResourceGuard';

const MAX_QUEUED_REQUESTS = 6;
const MAX_REQUEST_AGE_MS = 20_000;
const MAX_SEEN_REQUEST_IDS = 120;

interface QueuedLiveTtsRequest {
  fromDevice: string;
  receivedAt: number;
  request: LiveTtsRequestPayload;
}

interface CompactTtsAudioResult {
  audioBase64: string;
  mime: string;
}

function classifyLiveTtsError(err: unknown): LiveTtsErrorCode {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('unsupported')) return 'unsupported';
  if (msg.includes('not_ready')) return 'model_not_ready';
  if (msg.includes('busy')) return 'busy';
  return 'engine';
}

/**
 * Answers real-time single-sentence TTS requests from mobile peers over the
 * end-to-end encrypted device event bus (used when mobile is outside LAN,
 * e.g. on cellular/remote Wi-Fi), synthesizing with desktop ZipVoice / Qwen3
 * and returning compact 32kbps MP3 audio.
 */
export function useDesktopLiveTtsResponder({
  cloudConnected,
}: {
  cloudConnected: boolean;
}) {
  const desktop = canRunDesktopComputeJobs();
  const queueRef = useRef<QueuedLiveTtsRequest[]>([]);
  const processingRef = useRef(false);
  const seenIdsRef = useRef<string[]>([]);

  useEffect(() => {
    if (!desktop || !cloudConnected) return;
    let disposed = false;

    const sendResponse = async (secret: string, payload: LiveTtsResponsePayload) => {
      const wire = await encodeEncryptedLiveTtsResponse(secret, payload);
      if (!wire || disposed) return;
      await emitDeviceEvent('tts.response', { ...wire });
    };

    const handleSingle = async (item: QueuedLiveTtsRequest) => {
      const secret = getActiveDeviceBusSecret();
      if (!secret || disposed) return;
      if (Date.now() - item.receivedAt > MAX_REQUEST_AGE_MS) {
        await sendResponse(secret, { reqId: item.request.reqId, ok: false, errorCode: 'timeout' });
        return;
      }

      const { reqId, text, voice, modelVariant, customPromptText, numSteps } = item.request;
      adjustLocalWorkloadCount('live_tts', 1);
      try {
        await localModelCoordinator.claim({
          kind: 'audiobook',
          variant: normalizeLocalTtsVariant(modelVariant),
        });
        if (disposed) return;

        const compact = await invoke<CompactTtsAudioResult>('local_tts_synthesize_compact', {
          text,
          voice,
          modelVariant: modelVariant ?? null,
          customPromptText: customPromptText ?? null,
          numSteps: numSteps ?? null,
        });
        if (disposed) return;

        if (!compact?.audioBase64) {
          await sendResponse(secret, { reqId, ok: false, errorCode: 'engine' });
          return;
        }
        if (compact.audioBase64.length > MAX_LIVE_TTS_RELAY_AUDIO_BASE64_CHARS) {
          await sendResponse(secret, { reqId, ok: false, errorCode: 'payload_too_large' });
          return;
        }

        await sendResponse(secret, {
          reqId,
          ok: true,
          audioBase64: compact.audioBase64,
          mime: compact.mime || 'audio/mpeg',
        });
      } catch (err) {
        if (disposed) return;
        await sendResponse(secret, {
          reqId,
          ok: false,
          errorCode: classifyLiveTtsError(err),
          errorMessage: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
        });
      } finally {
        adjustLocalWorkloadCount('live_tts', -1);
      }
    };

    const drain = async () => {
      if (processingRef.current || disposed) return;
      processingRef.current = true;
      try {
        while (!disposed && queueRef.current.length > 0) {
          const next = queueRef.current.shift()!;
          await handleSingle(next);
        }
      } finally {
        processingRef.current = false;
        if (!disposed && queueRef.current.length > 0) {
          void drain();
        }
      }
    };

    const onBusEvent = (raw: Event) => {
      if (disposed) return;
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail || detail.type !== 'tts.request') return;
      const targetDevice = typeof detail.payload?.targetDevice === 'string'
        ? detail.payload.targetDevice.trim()
        : '';
      if (targetDevice && targetDevice !== getOrCreateDeviceId()) return;
      const secret = getActiveDeviceBusSecret();
      if (!secret) return;
      void parseEncryptedLiveTtsRequest(secret, detail.payload).then((request) => {
        if (!request || disposed) return;
        if (seenIdsRef.current.includes(request.reqId)) return;
        seenIdsRef.current.push(request.reqId);
        if (seenIdsRef.current.length > MAX_SEEN_REQUEST_IDS) {
          seenIdsRef.current.splice(0, seenIdsRef.current.length - MAX_SEEN_REQUEST_IDS);
        }
        // Keep queue bounded so seeks/skips don't pile up stale sentences.
        while (queueRef.current.length >= MAX_QUEUED_REQUESTS) {
          queueRef.current.shift();
        }
        queueRef.current.push({
          fromDevice: detail.device,
          receivedAt: Date.now(),
          request,
        });
        void drain();
      });
    };

    window.addEventListener(DEVICE_BUS_EVENT, onBusEvent);
    return () => {
      disposed = true;
      setLocalWorkloadCount('live_tts', 0);
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
      queueRef.current = [];
    };
  }, [cloudConnected, desktop]);
}
