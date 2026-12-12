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

  const memory = /^设备内存不足：离线语音约需 (\d+) MB，当前可用 (\d+) MB，请改用轻量版离线语音$/.exec(message);
  if (memory) {
    return translate('设备内存不足：离线语音约需 {required} MB，当前可用 {available} MB，请改用轻量版离线语音', {
      required: memory[1],
      available: memory[2],
    });
  }

  const deviceRam = /^设备内存不足：高清版离线语音需要 (\d+) MB 内存的设备，本机只有 (\d+) MB，请改用轻量版离线语音$/.exec(message);
  if (deviceRam) {
    return translate('设备内存不足：高清版离线语音需要 {required} MB 内存的设备，本机只有 {available} MB，请改用轻量版离线语音', {
      required: deviceRam[1],
      available: deviceRam[2],
    });
  }

  const separator = message.search(/[:：]/);
  if (separator > 0) {
    const prefix = message.slice(0, separator);
    const localized = localizeLabel(prefix);
    if (prefix !== localized) return `${localized}: ${message.slice(separator + 1).trimStart()}`;
  }
  return message;
}
