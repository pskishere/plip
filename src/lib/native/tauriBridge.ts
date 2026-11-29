import { getLocale, translate, type Locale } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save } from '@tauri-apps/plugin-dialog';
import type { EdgeTtsStatus } from '../../types/book';
import { SUPPORTED_EXTENSIONS } from '../parsers/bookFormats';

export function isTauriApp(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

let nativeLanguageUpdate = Promise.resolve();

export function syncNativeLanguage(locale: Locale): void {
  if (!isTauriApp()) return;
  nativeLanguageUpdate = nativeLanguageUpdate.then(async () => {
    if (locale !== getLocale()) return;
    await getCurrentWindow().setTitle('Plip');
    if (navigator.userAgent.includes('Macintosh')) {
      await invoke('sync_macos_menu', { locale });
    }
  }).catch((error) => console.error('Could not update the native app language', error));
}

export interface NativeBookSource {
  name: string;
  read: () => Promise<File>;
}

export async function pickNativeBookSources(onlyExtensions?: string[], multiple = true): Promise<NativeBookSource[]> {
  // The native picker filters on the last suffix. The importer checks the full name.
  const extensions = onlyExtensions ?? [...new Set(SUPPORTED_EXTENSIONS.map((extension) => extension.split('.').at(-1)!))];
  const selected = await open({
    title: translate("导入本地电子书"),
    multiple,
    filters: [{ name: translate("电子书文档"), extensions }],
  });
  if (!selected) return [];
  return nativeBookSources(Array.isArray(selected) ? selected : [selected]);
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
      read: async () => {
        const bytes = await invoke<ArrayBuffer | number[]>('read_book_file', { path });
        return new File([new Uint8Array(bytes)], name);
      },
    };
  });
}

export async function readIosImportInbox(): Promise<(NativeBookSource & { id: string })[]> {
  const files = await invoke<{ id: string; name: string }[]>('ios_import_list');
  return files.map(({ id, name }) => ({
    id,
    name,
    read: async () => {
      const bytes = await invoke<ArrayBuffer | number[]>('ios_import_read', { id });
      return new File([new Uint8Array(bytes)], name);
    },
  }));
}

export function finishIosImportInbox(ids: string[]): Promise<void> {
  return invoke('ios_import_finish', { ids });
}

export function subscribeIosImportInbox(onChange: (failed: boolean) => void): Promise<UnlistenFn> {
  return listen<boolean>('ios-book-import', event => onChange(event.payload));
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
  await invoke('write_text_path', { path: targetPath, content });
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
  await invoke('write_base64_path', { path: targetPath, base64Data: dataUrl });
  return true;
}

export async function getEdgeTtsStatus(): Promise<EdgeTtsStatus> {
  if (!isTauriApp()) {
    return { ready: false, message: "请在原生客户端中使用微软神经语音" };
  }
  return invoke<EdgeTtsStatus>('edge_tts_status');
}

export async function synthesizeEdgeAudio(
  text: string,
  voice: string,
  rate: number,
): Promise<string> {
  if (!isTauriApp()) throw new Error(translate("请在原生客户端中使用微软神经语音"));
  return invoke<string>('edge_tts_synthesize', { text, voice, rate });
}
