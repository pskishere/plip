import { invoke } from '@tauri-apps/api/core';
import { isIosDevice } from '../iosKeyboard';
import { isTauriApp } from '../native/tauriBridge';

export interface ActiveMicRecording {
  stop: () => Promise<{ wavBase64: string; durationSec: number }>;
  cancel: () => void;
}

function encodeMonoWavBase64(chunks: Float32Array[], sampleRate: number): { wavBase64: string; durationSec: number } {
  const totalSamples = chunks.reduce((sum, arr) => sum + arr.length, 0);
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const clamped = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
      offset += 2;
    }
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return {
    wavBase64: btoa(binary),
    durationSec: sampleRate > 0 ? totalSamples / sampleRate : 0,
  };
}

export async function startMicWavRecording(onElapsed?: (seconds: number) => void): Promise<ActiveMicRecording> {
  // On macOS and iOS Tauri apps, record natively via AVFoundation so the OS displays
  // the native Microphone permission prompt and avoids WKWebView getUserMedia issues.
  const useNativeAppleMic =
    isTauriApp() &&
    (isIosDevice() ||
      (!/Android/i.test(navigator.userAgent) && /Mac/i.test(navigator.platform || navigator.userAgent)));

  if (useNativeAppleMic) {
    await invoke<void>('local_tts_mic_start');
    const startedAt = performance.now();
    let stopped = false;
    const timer = onElapsed
      ? window.setInterval(() => {
          if (!stopped) onElapsed((performance.now() - startedAt) / 1000);
        }, 100)
      : 0;
    const stopTimer = () => {
      stopped = true;
      if (timer) window.clearInterval(timer);
    };
    return {
      async stop() {
        stopTimer();
        return invoke<{ wavBase64: string; durationSec: number }>('local_tts_mic_stop');
      },
      cancel() {
        stopTimer();
        void invoke<void>('local_tts_mic_cancel').catch(() => {});
      },
    };
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风录音');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  const chunks: Float32Array[] = [];
  const startedAt = performance.now();
  let stopped = false;

  processor.onaudioprocess = (event) => {
    if (stopped) return;
    const input = event.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(input));
  };

  source.connect(processor);
  processor.connect(sink);
  sink.connect(ctx.destination);

  const timer = onElapsed
    ? window.setInterval(() => {
        if (!stopped) onElapsed((performance.now() - startedAt) / 1000);
      }, 100)
    : 0;

  const cleanup = () => {
    stopped = true;
    if (timer) window.clearInterval(timer);
    try { processor.disconnect(); } catch { /* ignore */ }
    try { source.disconnect(); } catch { /* ignore */ }
    try { sink.disconnect(); } catch { /* ignore */ }
    for (const track of stream.getTracks()) track.stop();
    void ctx.close().catch(() => {});
  };

  return {
    async stop() {
      const sr = ctx.sampleRate || 48000;
      cleanup();
      return encodeMonoWavBase64(chunks, sr);
    },
    cancel() {
      cleanup();
    },
  };
}
