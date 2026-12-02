import { localizeNativeError } from './localizedErrors';
import { translate } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import { isTauriApp } from './tauriBridge';
import { bookConversionTool, bookFileType } from '../parsers/bookFormats';

export interface BookConversionSupport {
  desktop: boolean;
  calibre: boolean;
  word: boolean;
}

export const NO_DESKTOP_BOOK_CONVERSION: BookConversionSupport = { desktop: false, calibre: false, word: false };

export function readBookConversionSupport(): Promise<BookConversionSupport> {
  return invoke<BookConversionSupport>('book_conversion_support');
}

export function bookImportProblem(name: string, support: BookConversionSupport | undefined): string | undefined {
  const kind = bookFileType(name);
  if (!kind) return translate('暂不支持此文件格式');
  const tool = bookConversionTool(kind.format);
  if (!tool) return;
  if (!support) return translate('暂时无法确认本机转换工具是否可用。');
  if (!support.desktop) {
    return translate('{value1} 需要使用桌面客户端本地转换', { value1: kind.extension.toUpperCase() });
  }
  if (tool === 'calibre' && !support.calibre) {
    return translate('导入 {format} 需要安装桌面版 Calibre。', { format: kind.extension.toUpperCase() });
  }
  if (tool === 'word' && !support.word) {
    return translate('导入旧版 Word（DOC）需要安装 LibreOffice。');
  }
}

export async function convertBookLocally(file: File, extension: string): Promise<File> {
  if (!isTauriApp()) {
    throw new Error(translate("{value1} 需要使用桌面客户端本地转换", { value1: extension.toUpperCase() }));
  }
  const outputExtension = extension === 'doc' ? 'html' : 'epub';
  const stem = file.name.slice(0, -extension.length - 1);
  let bytes: ArrayBuffer;
  try {
    bytes = await invoke<ArrayBuffer>('convert_book_file', await file.arrayBuffer(), {
      headers: { 'x-book-extension': extension, 'x-book-stem': encodeURIComponent(stem) },
    });
  } catch (error) {
    throw new Error(typeof error === 'string' ? localizeNativeError(error) : translate("电子书本地转换失败"), { cause: error });
  }
  return new File([bytes], `${stem}.${outputExtension}`);
}
