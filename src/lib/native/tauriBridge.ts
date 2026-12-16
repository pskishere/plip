import { getLocale, translate, type Locale } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import type { EdgeTtsStatus, LocalMtProgress, LocalMtStatus, LocalTtsProgress, LocalTtsStatus } from '../../types/book';
import { SUPPORTED_EXTENSIONS } from '../parsers/bookFormats';

/**
 * Test seam for the runtime identity.
 *
 * The desktop task queue behaves differently on a phone and on a desktop:
 * a phone delegates work instead of running it, and the origin recorded on a
 * job decides which device announces its outcome. A test of that handoff
 * therefore has to be able to pretend it is running on either platform, and
 * the user agent is the only thing that distinguishes them in production.
 */
export type RuntimePlatform = 'desktop' | 'ios' | 'android' | 'web';

let runtimePlatformOverride: RuntimePlatform | null = null;

export function setRuntimePlatformOverride(platform: RuntimePlatform | null): void {
  runtimePlatformOverride = platform;
}

export function getRuntimePlatformOverride(): RuntimePlatform | null {
  return runtimePlatformOverride;
}

export function isTauriApp(): boolean {
  if (runtimePlatformOverride) return runtimePlatformOverride !== 'web';
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function hasMacOverlayTitlebar(): boolean {
  return isTauriApp() && typeof navigator !== 'undefined' && !isIosRuntime() && /Macintosh/i.test(navigator.userAgent);
}

/**
 * Whether the app runs on Android.
 *
 * The Android build ships none of the external binaries the desktop build
 * bundles, so the features that need them have to be handled apart.
 */
export function isAndroidRuntime(): boolean {
  if (runtimePlatformOverride) return runtimePlatformOverride === 'android';
  return isTauriApp() && typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent);
}

/**
 * Whether the app runs on iOS.
 *
 * The iPhone build cannot lift a session out of a browser: Safari keeps its
 * cookies to itself and the app has no way of reading them. The session
 * comes from an exported cookies.txt instead.
 */
export function isIosRuntime(): boolean {
  if (runtimePlatformOverride) return runtimePlatformOverride === 'ios';
  if (!isTauriApp() || typeof navigator === 'undefined') return false;
  if (/\b(iPhone|iPad|iPod)\b/i.test(navigator.userAgent)) return true;
  // The iPad asks for the desktop site, so it answers as a Mac. The touch
  // points tell the two apart.
  return /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
}

let readerSelectionUpdate = Promise.resolve();

export function setIosReaderSelection(active: boolean): void {
  readerSelectionUpdate = readerSelectionUpdate
    .then(() => invoke<void>('set_ios_reader_selection', { active }))
    .catch(error => console.error('Could not update the iOS reader selection menu', error));
}

let nativeLanguageUpdate = Promise.resolve();

export function syncNativeLanguage(locale: Locale): void {
  if (!isTauriApp()) return;
  nativeLanguageUpdate = nativeLanguageUpdate.then(async () => {
    if (locale !== getLocale()) return;
    await getCurrentWindow().setTitle('Plip');
    if (!isIosRuntime() && navigator.userAgent.includes('Macintosh')) {
      await invoke('sync_macos_menu', { locale });
    }
  }).catch((error) => console.error('Could not update the native app language', error));
}

export interface NativeBookSource {
  name: string;
  nativePath?: string;
  importInboxId?: string;
  openAfterImport?: boolean;
  read: () => Promise<File>;
}

export async function pickNativeBookSources(
  onlyExtensions?: string[],
  multiple = true,
  stageForIos = false,
): Promise<NativeBookSource[]> {
  // The native picker filters on the last suffix. The importer checks the full name.
  const extensions = onlyExtensions ?? [...new Set(SUPPORTED_EXTENSIONS.map((extension) => extension.split('.').at(-1)!))];
  const selected = await open({
    title: translate("导入本地电子书"),
    multiple,
    filters: [{ name: translate("电子书文档"), extensions }],
  });
  if (!selected) return [];
  const paths = Array.isArray(selected) ? selected : [selected];
  const sources = nativeBookSources(paths);
  if (!stageForIos) return sources;
  const staged = await invoke<(DocumentImportEntry | null)[]>('ios_import_stage_selected', { paths });
  return sources.map((source, index) => {
    const file = staged[index];
    return file ? documentImportSource(file) : source;
  });
}

export function nativeBookSources(paths: string[]): NativeBookSource[] {
  return paths.map((path) => {
    const fileUrl = path.startsWith('file:');
    const separator = fileUrl || path.startsWith('/') ? '/' : /[/\\]/;
    const leaf = path.split(separator).at(-1) ?? path;
    let name = leaf || path;
    if (fileUrl) {
      try { name = decodeURIComponent(name); } catch { /* Keep the name for the import report. */ }
    }
    return {
      name,
      nativePath: path,
      read: async () => {
        const bytes = await invoke<ArrayBuffer | number[]>('read_book_file', { path });
        return new File([new Uint8Array(bytes)], name);
      },
    };
  });
}

type DocumentImportEntry = { id: string; name: string; imported: boolean; openAfterImport: boolean };

function documentImportSource({ id, name, imported, openAfterImport }: DocumentImportEntry): NativeBookSource & DocumentImportEntry {
  return {
    id,
    name,
    imported,
    importInboxId: id,
    openAfterImport,
    read: async () => {
      const bytes = await invoke<ArrayBuffer | number[]>('document_import_read', { id });
      return new File([new Uint8Array(bytes)], name);
    },
  };
}

export async function readDocumentImportInbox(): Promise<(NativeBookSource & DocumentImportEntry)[]> {
  return (await invoke<DocumentImportEntry[]>('document_import_list')).map(documentImportSource);
}

export function finishDocumentImportInbox(ids: string[]): Promise<void> {
  return invoke('document_import_finish', { ids });
}

export function subscribeDocumentImportInbox(onChange: (failed: boolean) => void): Promise<UnlistenFn> {
  return listen<boolean>('document-import', event => onChange(event.payload));
}

export async function subscribeNativeDragDrop(
  onDropPaths: (paths: string[]) => void,
  onHoverChange?: (hovering: boolean) => void
): Promise<UnlistenFn | null> {
  if (!isTauriApp()) return null;
  try {
    const webview = getCurrentWebview();
    return await webview.onDragDropEvent((event) => {
      if (event.payload.type === 'enter' || event.payload.type === 'over') {
        onHoverChange?.(true);
      } else if (event.payload.type === 'leave') {
        onHoverChange?.(false);
      } else if (event.payload.type === 'drop') {
        onHoverChange?.(false);
        if (event.payload.paths.length > 0) {
          onDropPaths(event.payload.paths);
        }
      }
    });
  } catch {
    return null;
  }
}

export async function saveNativeTextFile(
  defaultName: string,
  content: string,
  extensions: string[] = ['md', 'txt']
): Promise<'saved' | 'cancelled' | 'unavailable'> {
  if (!isTauriApp()) return 'unavailable';
  const targetPath = await save({
    title: translate("保存文件"),
    defaultPath: defaultName,
    filters: [{ name: translate("文档"), extensions }],
  });
  if (!targetPath) return 'cancelled';
  if (targetPath.startsWith('content://') || targetPath.startsWith('file://')) {
    await writeFile(targetPath, new TextEncoder().encode(content));
  } else {
    await invoke('write_text_path', { path: targetPath, content });
  }
  return 'saved';
}

export async function saveNativePngDataUrl(
  defaultName: string,
  dataUrl: string
): Promise<boolean> {
  if (!isTauriApp()) return false;
  const targetPath = await save({
    title: translate("保存图片"),
    defaultPath: defaultName,
    filters: [{ name: translate("PNG 图片"), extensions: ['png'] }],
  });
  if (!targetPath) return true;
  if (targetPath.startsWith('content://') || targetPath.startsWith('file://')) {
    const clean = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
    const raw = atob(clean);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    await writeFile(targetPath, bytes);
  } else {
    await invoke('write_base64_path', { path: targetPath, base64Data: dataUrl });
  }
  return true;
}

function webTtsEndpoint(action: 'status' | 'synthesize') {
  const base = import.meta.env.BASE_URL || '/';
  return `${base.endsWith('/') ? base : `${base}/`}api/tts/${action}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read audio response'));
    reader.readAsDataURL(blob);
  });
}

export async function getEdgeTtsStatus(): Promise<EdgeTtsStatus> {
  if (!isTauriApp()) {
    try {
      const response = await fetch(webTtsEndpoint('status'), {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) return { ready: false, message: "微软在线语音未就绪" };
      const body = await response.json() as Partial<EdgeTtsStatus>;
      return {
        ready: Boolean(body?.ready),
        message: typeof body?.message === 'string' && body.message ? body.message : "微软在线语音",
      };
    } catch {
      return { ready: false, message: "微软在线语音未就绪" };
    }
  }
  return invoke<EdgeTtsStatus>('edge_tts_status');
}

export async function synthesizeEdgeAudio(
  text: string,
  voice: string,
  rate: number,
): Promise<string> {
  if (!isTauriApp()) {
    const response = await fetch(webTtsEndpoint('synthesize'), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice, rate }),
    });
    if (!response.ok) {
      throw new Error(translate("微软在线语音合成失败"));
    }
    const audioBlob = await response.blob();
    if (!audioBlob.size) {
      throw new Error(translate("微软在线语音合成失败"));
    }
    const mpegBlob = audioBlob.type ? audioBlob : new Blob([audioBlob], { type: 'audio/mpeg' });
    return blobToDataUrl(mpegBlob);
  }
  return invoke<string>('edge_tts_synthesize', { text, voice, rate });
}

export async function getLocalTtsStatus(): Promise<LocalTtsStatus> {
  if (!isTauriApp()) {
    return {
      supported: false,
      ready: false,
      installing: false,
      runtimeReady: false,
      modelReady: false,
      customPromptReady: false,
      message: "请在支持 ZipVoice 的 Plip 客户端中使用离线语音",
    };
  }
  return invoke<LocalTtsStatus>('local_tts_status');
}

export async function installLocalTts(): Promise<LocalTtsStatus> {
  if (!isTauriApp()) throw new Error(translate("请在支持 ZipVoice 的 Plip 客户端中使用离线语音"));
  return invoke<LocalTtsStatus>('local_tts_install');
}

export async function setLocalTtsModelVariant(variant: 'compact' | 'fp32'): Promise<LocalTtsStatus> {
  if (!isTauriApp()) throw new Error(translate("请在支持 ZipVoice 的 Plip 客户端中使用离线语音"));
  return invoke<LocalTtsStatus>('local_tts_set_model_variant', { variant });
}

export function removeLocalTts(): Promise<LocalTtsStatus> {
  return invoke<LocalTtsStatus>('local_tts_remove');
}

export function subscribeLocalTtsProgress(
  onProgress: (progress: LocalTtsProgress) => void
): Promise<UnlistenFn> {
  if (!isTauriApp()) return Promise.resolve(() => {});
  return listen<LocalTtsProgress>('local-tts-download-progress', (event) => onProgress(event.payload));
}

export async function pickAndImportLocalVoicePrompt(voiceId?: string): Promise<string | null> {
  if (!isTauriApp()) return null;
  // On Android the Rust backend has no system audio converter, so pick via WebView
  // and transcode m4a/mp3/wav/aac/flac into 24 kHz mono 16-bit PCM WAV via Web Audio.
  if (isAndroidRuntime()) {
    const { decodeAudioFileTo24kMonoWav, pickAudioFileViaWebView } = await import('../audio/micRecorder');
    const file = await pickAudioFileViaWebView();
    if (!file) return null;
    const { wavBase64 } = await decodeAudioFileTo24kMonoWav(file);
    await saveRecordedLocalVoicePrompt(voiceId ?? 'custom', wavBase64);
    return file.name || 'custom.wav';
  }
  const selected = await open({
    title: translate("选择参考人声音频"),
    multiple: false,
    filters: [{ name: translate("音频文件"), extensions: ['wav', 'm4a', 'mp3', 'aac', 'flac', 'aiff'] }],
  });
  if (!selected || Array.isArray(selected)) return null;
  return invoke<string>('local_tts_import_prompt', {
    sourcePath: selected,
    voiceId: voiceId ?? null,
  });
}

export async function saveRecordedLocalVoicePrompt(
  voiceId: string,
  wavBase64: string,
): Promise<string> {
  if (!isTauriApp()) throw new Error(translate("请在支持 ZipVoice 的 Plip 客户端中使用离线语音"));
  return invoke<string>('local_tts_save_recorded_prompt', { voiceId, wavBase64 });
}

export async function deleteLocalVoicePrompt(voiceId: string): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('local_tts_delete_prompt', { voiceId });
}

export async function synthesizeLocalAudio(
  text: string,
  voice: string,
  rate: number,
  customPromptText?: string,
  numSteps?: number,
): Promise<string> {
  if (!isTauriApp()) throw new Error(translate("请在支持 ZipVoice 的 Plip 客户端中使用离线语音"));
  return invoke<string>('local_tts_synthesize', {
    text,
    voice,
    rate,
    customPromptText: customPromptText?.trim() || null,
    numSteps: numSteps ?? null,
  });
}

export async function getLocalMtStatus(): Promise<LocalMtStatus> {
  if (!isTauriApp()) {
    return {
      supported: false,
      ready: false,
      installing: false,
      runtimeReady: false,
      modelReady: false,
      modelName: 'Hy-MT3-1.8B',
      message: translate("当前设备暂不支持混元本地翻译。可切换到「本地离线」。"),
    };
  }
  return invoke<LocalMtStatus>('local_mt_status');
}

export async function installLocalMt(): Promise<LocalMtStatus> {
  if (!isTauriApp()) throw new Error(translate("当前设备暂不支持混元本地翻译。可切换到「本地离线」。"));
  return invoke<LocalMtStatus>('local_mt_install');
}

export function removeLocalMt(): Promise<LocalMtStatus> {
  return invoke<LocalMtStatus>('local_mt_remove');
}

export function subscribeLocalMtProgress(
  onProgress: (progress: LocalMtProgress) => void
): Promise<UnlistenFn> {
  if (!isTauriApp()) return Promise.resolve(() => {});
  return listen<LocalMtProgress>('local-mt-download-progress', (event) => onProgress(event.payload));
}

export async function translateWithLocalMt(
  texts: string[],
  targetLanguage: string,
): Promise<string[]> {
  if (!isTauriApp()) throw new Error(translate("当前设备暂不支持混元本地翻译。可切换到「本地离线」。"));
  return invoke<string[]>('local_mt_translate', { texts, targetLanguage });
}

export async function beginNativeBackgroundActivity(reason: string): Promise<number | null> {
  if (!isTauriApp()) return null;
  try {
    return await invoke<number>('begin_background_activity', { reason });
  } catch {
    return null;
  }
}

export async function endNativeBackgroundActivity(token: number | null | undefined): Promise<void> {
  if (!isTauriApp() || token == null) return;
  await invoke('end_background_activity', { token }).catch(() => {});
}
