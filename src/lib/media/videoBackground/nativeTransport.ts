import { invoke } from '@tauri-apps/api/core';
import { isAndroidRuntime } from '../../native/tauriBridge';
import { usesNativeVideoBackground } from './state';
import type { AndroidBridge, DetachedVideoSession, VideoHandoff } from './types';

export function androidBridge(): AndroidBridge | null {
  if (typeof window === 'undefined') return null;
  const native = (window as unknown as { __plipVideoBackground?: AndroidBridge }).__plipVideoBackground;
  return native ?? null;
}

export function commandBody(session: DetachedVideoSession, forceSeek = false) {
  return {
    session: session.session,
    position: Number.isFinite(session.position) && session.position >= 0 ? session.position : 0,
    rate: Number.isFinite(session.rate) && session.rate > 0 ? session.rate : 1,
    duration: Number.isFinite(session.duration) && session.duration > 0 ? session.duration : 0,
    playing: Boolean(session.playing),
    subtitle: String(session.subtitle || ''),
    title: String(session.title || ''),
    author: String(session.author || ''),
    ...(forceSeek ? { forceSeek: true } : {}),
  };
}

export async function sendNative(
  kind: 'sync' | 'detach' | 'disarm',
  session: DetachedVideoSession | { session: number },
  forceSeek = false,
) {
  if (!usesNativeVideoBackground()) return;
  try {
    if (isAndroidRuntime()) {
      const native = androidBridge();
      if (!native) return;
      if (kind === 'disarm') native.disarm(session.session);
      else native[kind](JSON.stringify(commandBody(session as DetachedVideoSession)));
      return;
    }
    if (kind === 'disarm') {
      await invoke('video_background_disarm', { session: session.session });
      return;
    }
    await invoke(kind === 'detach' ? 'video_background_detach' : 'video_background_sync', {
      request: commandBody(session as DetachedVideoSession, forceSeek),
    });
  } catch {
    // The bar keeps the last position it showed.
  }
}

export async function fetchNativeStatus(): Promise<VideoHandoff> {
  if (isAndroidRuntime()) {
    return JSON.parse(androidBridge()?.status() || '{"active":false}') as VideoHandoff;
  }
  return invoke<VideoHandoff>('video_background_status');
}

export async function takeoverNative(): Promise<VideoHandoff> {
  if (isAndroidRuntime()) {
    return JSON.parse(androidBridge()?.takeover() || '{"active":false}') as VideoHandoff;
  }
  return invoke<VideoHandoff>('video_background_takeover');
}
