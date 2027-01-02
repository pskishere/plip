import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from './tauriBridge';

/** One recognised sentence with its position in the recording. */
export interface AsrCue {
  start: number;
  end: number;
  text: string;
}

export interface AsrTranscript {
  cues: AsrCue[];
}

export interface AsrProgress {
  bookId: string;
  stage: string;
  progress: number;
  message: string;
}

/**
 * Transcribe a downloaded video locally.
 *
 * Some videos have no captions on YouTube at all. The local speech
 * recogniser fills that gap: the audio track is extracted and recognised
 * on the machine, so no transcript ever leaves the device.
 */
export async function transcribeMediaLocally(bookId: string): Promise<AsrCue[]> {
  if (!isTauriApp()) {
    throw new Error(translate('在本机生成字幕目前需要在电脑版应用中使用。'));
  }
  // The mobile build ships no ffmpeg and no downloader, so there is no local
  // copy of the video to recognise in the first place.
  if (isAndroidRuntime() || isIosRuntime()) {
    throw new Error(translate('当前平台不支持从 YouTube 视频提取音轨，请改用字幕导入。'));
  }
  const result = await invoke<AsrTranscript>('asr_transcribe_media', { bookId });
  return result.cues ?? [];
}

export async function cancelLocalAsr(bookId: string): Promise<void> {
  if (!isTauriApp() || isAndroidRuntime() || isIosRuntime()) return;
  await invoke('asr_cancel_transcribe', { bookId }).catch(() => {});
}

/** Whether the recognition model is already installed. */
export async function asrModelReady(): Promise<boolean> {
  if (!isTauriApp()) return false;
  try {
    return await invoke<boolean>('asr_model_ready');
  } catch {
    return false;
  }
}

/** Download the recognition model, so a video without captions can still be
 *  transcribed on the device. */
export async function installAsrModel(): Promise<void> {
  if (!isTauriApp()) {
    throw new Error(translate('在本机生成字幕目前需要在电脑版应用中使用。'));
  }
  if (isAndroidRuntime() || isIosRuntime()) {
    throw new Error(translate('当前平台不支持从 YouTube 视频提取音轨，请改用字幕导入。'));
  }
  await invoke<boolean>('asr_install_model');
}

/** Subscribe to the transcription progress; returns an unsubscribe function. */
export function onAsrProgress(handler: (progress: AsrProgress) => void): () => void {
  if (!('__TAURI_INTERNALS__' in window)) return () => undefined;
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import('@tauri-apps/api/event').then(({ listen }) =>
    listen<AsrProgress>('asr-progress', (event) => {
      if (!cancelled) handler(event.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}
