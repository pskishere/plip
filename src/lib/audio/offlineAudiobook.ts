import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriApp } from '../native/tauriBridge';

export const OFFLINE_AUDIOBOOK_CHANGED_EVENT = 'plip:offline-audiobook-changed';

export interface OfflineAudiobookChapterInfo {
  chapterIndex: number;
  title: string;
  sentenceCount: number;
  bytes: number;
  assetName: string;
  updatedAt: number;
}

export interface OfflineAudiobookManifest {
  version: number;
  packId: string;
  bookId: string;
  bookTitle: string;
  engine: 'local_zipvoice' | 'edge' | 'omnivoice';
  voice: string;
  voiceLabel: string;
  language: string | null;
  mime: string;
  totalChapters: number;
  totalBytes: number;
  updatedAt: number;
  finalized?: boolean;
  chapters: OfflineAudiobookChapterInfo[];
}

export interface LocalAudiobookPackSummary {
  packId: string;
  bookId: string;
  bookTitle: string;
  engine: string;
  voice: string;
  voiceLabel: string;
  language: string | null;
  mime: string;
  downloadedChapters: number[];
  availableChapters: number[];
  totalChapters: number;
  localBytes: number;
  totalBytes: number;
  complete: boolean;
  updatedAt: number;
}

export interface BuildOfflineAudiobookChapterRequest {
  packId: string;
  bookId: string;
  chapterIndex: number;
  chapterTitle: string;
  engine: 'local_zipvoice' | 'edge' | 'omnivoice';
  voice: string;
  fallbackEdgeVoice?: string;
  customPromptText?: string;
  numSteps?: number;
  uploadToCloud?: boolean;
  sentences: Array<{
    index: number;
    blockIndex: number;
    text: string;
  }>;
}

export interface OfflineAudiobookDownloadProgress {
  packId: string;
  bookId: string;
  completed: number;
  total: number;
  downloadedBytes: number;
  totalBytes: number;
}

export interface OfflineAudiobookBuildProgress {
  packId: string;
  bookId: string;
  chapterIndex: number;
  completedSentences: number;
  totalSentences: number;
}

export interface OfflineSentenceAudioResult {
  dataUrl: string;
  mime: string;
  packId: string;
}

export function notifyOfflineAudiobookChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(OFFLINE_AUDIOBOOK_CHANGED_EVENT));
  }
}

export function formatPackBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

export async function buildAndUploadOfflineAudiobookChapter(
  request: BuildOfflineAudiobookChapterRequest,
): Promise<OfflineAudiobookChapterInfo> {
  if (!isTauriApp()) throw new Error('离线语音包生成仅支持桌面应用');
  const info = await invoke<OfflineAudiobookChapterInfo>(
    'offline_audiobook_build_and_upload_chapter',
    { request },
  );
  notifyOfflineAudiobookChanged();
  return info;
}

export async function saveOfflineAudiobookManifest(
  manifest: OfflineAudiobookManifest,
  uploadToCloud = true,
): Promise<LocalAudiobookPackSummary> {
  if (!isTauriApp()) throw new Error('离线语音包保存仅支持原生应用');
  const summary = await invoke<LocalAudiobookPackSummary>('offline_audiobook_save_manifest', {
    manifest,
    uploadToCloud,
  });
  notifyOfflineAudiobookChanged();
  return summary;
}

export async function downloadOfflineAudiobookPack(
  packId: string,
  chapterIndices?: number[],
): Promise<LocalAudiobookPackSummary> {
  if (!isTauriApp()) throw new Error('离线语音包下载仅支持原生应用');
  const summary = await invoke<LocalAudiobookPackSummary>('offline_audiobook_download_pack', {
    packId,
    chapterIndices: chapterIndices?.length ? chapterIndices : undefined,
  });
  notifyOfflineAudiobookChanged();
  return summary;
}

export interface CloudAudiobookPackSummary {
  packId: string;
  bookId: string;
  bookTitle: string;
  engine: string;
  voice: string;
  voiceLabel: string;
  language: string | null;
  mime: string;
  totalChapters: number;
  totalBytes: number;
  finalized: boolean;
  updatedAt: number;
  downloadedChapters: number[];
  missingChapters: number[];
  localBytes: number;
  complete: boolean;
}

export async function listLocalOfflineAudiobookPacks(
  bookId?: string,
): Promise<LocalAudiobookPackSummary[]> {
  if (!isTauriApp()) return [];
  try {
    return await invoke<LocalAudiobookPackSummary[]>('offline_audiobook_list_local', {
      bookId: bookId ?? undefined,
    });
  } catch {
    return [];
  }
}

export async function listCloudOfflineAudiobookPacks(
  bookId?: string,
): Promise<CloudAudiobookPackSummary[]> {
  if (!isTauriApp()) return [];
  try {
    return await invoke<CloudAudiobookPackSummary[]>('offline_audiobook_list_cloud', {
      bookId: bookId ?? undefined,
    });
  } catch {
    return [];
  }
}

export async function getLocalOfflineAudiobookManifest(
  packId: string,
): Promise<OfflineAudiobookManifest | null> {
  if (!isTauriApp()) return null;
  try {
    return await invoke<OfflineAudiobookManifest | null>('offline_audiobook_get_manifest', {
      packId,
    });
  } catch {
    return null;
  }
}

export async function deleteOfflineAudiobookPack(
  packId: string,
  deleteCloud = false,
): Promise<void> {
  if (!isTauriApp()) return;
  await invoke<void>('offline_audiobook_delete_pack', { packId, deleteCloud });
  notifyOfflineAudiobookChanged();
}

export async function readOfflineAudiobookSentence(request: {
  bookId: string;
  chapterIndex: number;
  text: string;
  language?: string | null;
  preferredVoice?: string;
  preferredPackId?: string;
  sentenceIndex?: number;
}): Promise<OfflineSentenceAudioResult | null> {
  if (!isTauriApp()) return null;
  try {
    return await invoke<OfflineSentenceAudioResult | null>('offline_audiobook_read_sentence', {
      request: {
        bookId: request.bookId,
        chapterIndex: request.chapterIndex,
        text: request.text,
        language: request.language ?? null,
        preferredVoice: request.preferredVoice ?? null,
        preferredPackId: request.preferredPackId ?? null,
        sentenceIndex: request.sentenceIndex ?? null,
      },
    });
  } catch {
    return null;
  }
}

export async function cancelOfflineAudiobookBuild(packId: string): Promise<void> {
  if (!isTauriApp() || !packId) return;
  try {
    await invoke<void>('offline_audiobook_cancel_build', { packId });
  } catch {
    // Ignore if no active build matches packId.
  }
}

export async function listenOfflineAudiobookDownloadProgress(
  handler: (progress: OfflineAudiobookDownloadProgress) => void,
): Promise<() => void> {
  if (!isTauriApp()) return () => {};
  return listen<OfflineAudiobookDownloadProgress>(
    'offline-audiobook-download-progress',
    (event) => handler(event.payload),
  );
}

export async function listenOfflineAudiobookBuildProgress(
  handler: (progress: OfflineAudiobookBuildProgress) => void,
): Promise<() => void> {
  if (!isTauriApp()) return () => {};
  return listen<OfflineAudiobookBuildProgress>(
    'offline-audiobook-build-progress',
    (event) => handler(event.payload),
  );
}
