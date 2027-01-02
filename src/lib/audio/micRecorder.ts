import { invoke } from '@tauri-apps/api/core';
import { uint8ToBase64 } from '../bytes';
import { isIosDevice } from '../iosKeyboard';
import { isTauriApp } from '../native/runtimeEnv';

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

  return {
    wavBase64: uint8ToBase64(new Uint8Array(buffer)),
    durationSec: sampleRate > 0 ? totalSamples / sampleRate : 0,
  };
}

/**
 * Decode any browser-supported audio file (m4a, mp3, wav, aac, flac, ogg) into
 * a clean 24 kHz mono 16-bit PCM WAV payload using Web Audio API.
 *
 * Used on Android (where the Rust backend has no `afconvert` / AVAudioConverter)
 * so users can clone a voice from any audio format, not only pre-formatted mono WAV.
 */
export async function decodeAudioFileTo24kMonoWav(
  file: File,
): Promise<{ wavBase64: string; durationSec: number }> {
  const MAX_INPUT_BYTES = 25 * 1024 * 1024;
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('参考音频文件过大（建议 3～10 秒，不超过 20 秒）');
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('当前环境不支持音频解码，请使用 16 位单声道 PCM WAV 文件');
  }
  const arrayBuffer = await file.arrayBuffer();
  const ctx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch {
    throw new Error('无法解码所选音频文件，请使用常见的 wav/m4a/mp3 格式');
  } finally {
    void ctx.close().catch(() => {});
  }
  if (decoded.duration < 0.1) {
    throw new Error('参考音频过短，请提供 3～10 秒清晰人声');
  }
  if (decoded.duration > 20.0) {
    throw new Error('参考音频过长（建议 3～10 秒，不超过 20 秒）');
  }

  const TARGET_RATE = 24000;
  const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_RATE));
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;

  let monoSamples: Float32Array;
  let outputRate = TARGET_RATE;
  if (OfflineCtx) {
    const offline = new OfflineCtx(1, targetLength, TARGET_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    monoSamples = rendered.getChannelData(0);
  } else {
    // Fallback: downmix channels at original sample rate when OfflineAudioContext is unavailable.
    outputRate = decoded.sampleRate;
    monoSamples = new Float32Array(decoded.length);
    for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < decoded.length; i += 1) {
        monoSamples[i] += data[i] / decoded.numberOfChannels;
      }
    }
  }
  return encodeMonoWavBase64([monoSamples], outputRate);
}

export function pickAudioFileViaWebView(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,.wav,.m4a,.mp3,.aac,.flac,.ogg';
    input.style.display = 'none';
    let settled = false;
    const done = (file: File | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onFocus);
      input.remove();
      resolve(file);
    };
    const onFocus = () => {
      // Android WebView does not always emit `cancel` when the picker closes without selection.
      window.setTimeout(() => {
        if (!settled) done(input.files?.[0] ?? null);
      }, 400);
    };
    input.addEventListener('change', () => done(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => done(null), { once: true });
    window.addEventListener('focus', onFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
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
  let ctx: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode;
  let processor: ScriptProcessorNode;
  let sink: GainNode;
  try {
    ctx = new AudioCtx();
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(4096, 1, 1);
    sink = ctx.createGain();
    sink.gain.value = 0;
  } catch (err) {
    stream.getTracks().forEach((track) => track.stop());
    void ctx?.close().catch(() => {});
    throw err;
  }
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
