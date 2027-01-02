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
  engine: 'local_zipvoice' | 'edge';
  voice: string;
  voiceLabel: string;
  language: string | null;
  quality?: string;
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
  quality?: string;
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
  engine: 'local_zipvoice' | 'edge';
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

function notifyOfflineAudiobookChanged() {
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

/**
 * Compactly encode sorted unique chapter indices into ranges (e.g. `"0-14,20-25"`)
 * so live SSE progress stays tiny even for multi-thousand-chapter books.
 */
export function encodeChapterRanges(indices: Iterable<number>, maxChars = 360): string {
  const unique = Array.from(
    new Set(
      Array.from(indices).filter((n) => Number.isInteger(n) && n >= 0),
    ),
  ).sort((a, b) => a - b);
  if (unique.length === 0) return '';
  const parts: string[] = [];
  let start = unique[0];
  let end = unique[0];
  const pushRange = (s: number, e: number) => {
    const token = s === e ? String(s) : `${s}-${e}`;
    const currentLen = parts.length === 0 ? 0 : parts.reduce((sum, p) => sum + p.length, parts.length - 1);
    if (currentLen + (parts.length > 0 ? 1 : 0) + token.length <= maxChars) {
      parts.push(token);
    }
  };
  for (let i = 1; i < unique.length; i += 1) {
    const val = unique[i];
    if (val === end + 1) {
      end = val;
    } else {
      pushRange(start, end);
      start = val;
      end = val;
    }
  }
  pushRange(start, end);
  return parts.join(',');
}

export function chapterRangesContain(encoded: string | undefined, chapterIndex: number): boolean {
  if (!encoded || !Number.isInteger(chapterIndex) || chapterIndex < 0) return false;
  for (const part of encoded.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash === -1) {
      const n = Number(trimmed);
      if (Number.isInteger(n) && n === chapterIndex) return true;
    } else {
      const start = Number(trimmed.slice(0, dash));
      const end = Number(trimmed.slice(dash + 1));
      if (Number.isInteger(start) && Number.isInteger(end) && chapterIndex >= start && chapterIndex <= end) {
        return true;
      }
    }
  }
  return false;
}

export function countChaptersInRanges(encoded: string | undefined): number {
  if (!encoded) return 0;
  let total = 0;
  for (const part of encoded.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash === -1) {
      const n = Number(trimmed);
      if (Number.isInteger(n) && n >= 0) total += 1;
    } else {
      const start = Number(trimmed.slice(0, dash));
      const end = Number(trimmed.slice(dash + 1));
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start) {
        total += end - start + 1;
      }
    }
  }
  return total;
}

export async function buildAndUploadOfflineAudiobookChapter(
  request: BuildOfflineAudiobookChapterRequest,
): Promise<OfflineAudiobookChapterInfo> {
  if (!isTauriApp()) throw new Error('离线语音只能在电脑版制作');
  const info = await invoke<OfflineAudiobookChapterInfo>(
    'offline_audiobook_build_and_upload_chapter',
    { request },
  );
  notifyOfflineAudiobookChanged();
  return info;
}

export async function uploadLocalOfflineAudiobookChapter(
  packId: string,
  bookId: string,
  chapterIndex: number,
): Promise<void> {
  if (!isTauriApp()) return;
  await invoke<void>('offline_audiobook_upload_local_chapter', {
    packId,
    bookId,
    chapterIndex,
  });
}

export async function saveOfflineAudiobookManifest(
  manifest: OfflineAudiobookManifest,
  uploadToCloud = true,
): Promise<LocalAudiobookPackSummary> {
  if (!isTauriApp()) throw new Error('离线语音只能在应用里保存');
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
  if (!isTauriApp()) throw new Error('离线语音只能在应用里下载');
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
  quality?: string;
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
  preferredEngine?: string;
  preferredQuality?: string;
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
        preferredEngine: request.preferredEngine ?? null,
        preferredQuality: request.preferredQuality ?? null,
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
