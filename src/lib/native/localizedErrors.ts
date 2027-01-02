import { getLocale, localizeLabel, translate } from '../i18n';

const NATIVE_ERROR_CODES: Record<string, () => string> = {
  plugin_missing: () =>
    import.meta.env?.MODE === 'app-store'
      ? translate('暂不支持直接导入该链接，请改用本地视频或字幕文件。')
      : translate('缺少对应插件，请先在设置中安装对应的媒体源插件。'),
  signed_in_cookies_missing: () => translate('登录窗口已关闭，尚未检测到登录状态。'),
  webview_login_desktop_only: () => translate('桌面端才支持应用内 WebView 登录窗口。'),
  browser_cookie_import_desktop_only: () => translate('桌面端才支持从本地浏览器导入登录。'),
  browser_cookie_import_disallowed: () => translate('该插件未允许导入浏览器或 cookies.txt 登录态。'),
  browser_permission_denied: () => translate('系统未允许读取浏览器数据。请先在系统设置中开启完全磁盘访问权限，或直接使用应用内登录。'),
  browser_running: () => translate('请先关闭浏览器窗口后再重试，或直接使用应用内登录。'),
  browser_locked: () => translate('无法读取浏览器登录信息，请先在系统弹窗中允许访问，或直接使用应用内登录。'),
  browser_session_not_found: () => translate('未在本地浏览器中检测到已登录账号，请先在浏览器中登录。'),
};

export function localizeNativeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const byCode = NATIVE_ERROR_CODES[message];
  if (byCode) return byCode();
  if (getLocale() === 'zh-CN') return message;

  const exact = localizeLabel(message);
  if (exact !== message) return exact;

  const readFile = /^读取文件失败 (.*?): (.*)$/s.exec(message);
  if (readFile) return translate('读取文件失败 {filename}: {detail}', { filename: readFile[1], detail: readFile[2] });

  const calibre = /^导入 ([A-Z0-9]+) 需要安装桌面版 Calibre。$/.exec(message);
  if (calibre) return translate('导入 {format} 需要安装桌面版 Calibre。', { format: calibre[1] });

  const conversion = /^([A-Z0-9]+) 本地转换失败。(.*)$/s.exec(message);
  if (conversion) return translate('{format} 本地转换失败。{detail}', { format: conversion[1], detail: conversion[2].trim() }).trim();

  const memory = /^设备内存不足：离线语音约需 (\d+) MB，当前可用 (\d+) MB，请改用(?:微软在线语音|轻量版离线语音)$/.exec(message);
  if (memory) {
    return translate('设备内存不足：离线语音约需 {required} MB，当前可用 {available} MB，请改用微软在线语音', {
      required: memory[1],
      available: memory[2],
    });
  }

  const deviceRam = /^设备内存不足：(?:高清版)?离线语音需要 (\d+) MB 内存的设备，本机只有 (\d+) MB，请改用(?:微软在线语音|轻量版离线语音)$/.exec(message);
  if (deviceRam) {
    return translate('设备内存不足：离线语音需要 {required} MB 内存的设备，本机只有 {available} MB，请改用微软在线语音', {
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
