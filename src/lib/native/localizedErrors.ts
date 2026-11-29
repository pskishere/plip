import { getLocale, localizeLabel, translate } from '../i18n';

export function localizeNativeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (getLocale() === 'zh-CN') return message;

  const exact = localizeLabel(message);
  if (exact !== message) return exact;

  const webDav = /^云盘请求失败（HTTP (\d+)）。$/.exec(message);
  if (webDav) return translate('云盘请求失败（HTTP {status}）。', { status: webDav[1] });

  const readFile = /^读取文件失败 (.*?): (.*)$/s.exec(message);
  if (readFile) return translate('读取文件失败 {filename}: {detail}', { filename: readFile[1], detail: readFile[2] });

  const calibre = /^导入 ([A-Z0-9]+) 需要安装桌面版 Calibre。$/.exec(message);
  if (calibre) return translate('导入 {format} 需要安装桌面版 Calibre。', { format: calibre[1] });

  const conversion = /^([A-Z0-9]+) 本地转换失败。(.*)$/s.exec(message);
  if (conversion) return translate('{format} 本地转换失败。{detail}', { format: conversion[1], detail: conversion[2].trim() }).trim();

  const separator = message.search(/[:：]/);
  if (separator > 0) {
    const prefix = message.slice(0, separator);
    const localized = localizeLabel(prefix);
    if (prefix !== localized) return `${localized}: ${message.slice(separator + 1).trimStart()}`;
  }
  return message;
}
