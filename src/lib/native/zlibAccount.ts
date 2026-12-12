import { translate, type Message } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { isTauriApp } from './tauriBridge';
import type { ZlibBook } from './zlibSearch';

import { defaultZlibSite, zlibSites } from './zlibSites';

const messages: Partial<Record<string, Message>> = {
  invalid_site: '请选择列表中的书库站点。',
  session_store: '无法访问系统凭据库，请检查应用权限后重试。',
  saved_login_unavailable: '已保存的密码不可用，请重新输入密码。',
  login_rejected: '登录失败，请检查 z-library 邮箱和密码。',
  login_required: '登录已过期，请重新登录后下载。',
  quota: '今天的下载额度已用完，请在额度恢复后再试。',
  rate_limited: '书库请求过于频繁，请稍后再试。',
  file_unavailable: '这个版本暂时无法下载，可以选择其他版本。',
  invalid_response: '书库返回了无法识别的数据，请稍后重试。',
  too_large: '这本书超过了当前单次下载上限（256 MB）。',
  https_required: '请通过 HTTPS 或本机地址登录。',
  timeout: '书库响应超时，请重试。',
  network: '连接书库失败，请检查网络后重试。',
  unavailable: '书库暂时无法连接，请稍后重试。',
  busy: '另一本书正在下载，请稍候。',
  import_failed: '书籍文件未能导入，请尝试其他版本。',
  save_failed: '文件保存失败，请重试。',
};

export function accountError(reason: unknown) {
  const message = messages[String(reason)];
  return translate(typeof message === "string" ? message : "操作失败，请稍后重试。");
}

async function webRequest(action: string, body: Record<string, string>, site: string) {
  if (action === 'login' && !window.isSecureContext) throw 'https_required';
  let response: Response;
  try {
    response = await fetch('./api/zlib/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zlib-site': site },
      credentials: 'same-origin', cache: 'no-store', body: JSON.stringify(body),
      signal: AbortSignal.timeout(action === 'download' ? 275000 : 30000),
    });
  } catch (error) {
    throw error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network';
  }
  if (!response.ok) {
    const info = await response.json().catch(() => null);
    throw info?.error ?? 'unavailable';
  }
  return response;
}

export async function getZlibAccount(site = defaultZlibSite): Promise<string | null> {
  return isTauriApp() ? invoke('zlib_account', { site }) : (await webRequest('account', {}, site)).json();
}

export interface LoginResult {
  account: string;
  rememberFailed: boolean;
  sessionOnly: boolean;
  site: string;
}

export function getRememberedZlibEmail(site: string): Promise<string | null> {
  return invoke('zlib_remembered_email', { site });
}

export function forgetZlibLogin(site: string): Promise<void> {
  return invoke('zlib_forget_login', { site });
}

async function loginOnSite(email: string, password: string | null, site: string, remember: boolean): Promise<LoginResult> {
  if (isTauriApp()) {
    const result = await invoke<Omit<LoginResult, 'site'>>('zlib_login', { email, password, site, remember });
    return { ...result, site };
  }
  if (!password) throw 'login_rejected';
  const form = { email, password };
  return {
    account: await (await webRequest('login', form, site)).json(),
    rememberFailed: false,
    sessionOnly: false,
    site,
  };
}

export async function loginZlib(email: string, password: string | null, site: string, remember: boolean): Promise<LoginResult> {
  const candidates = password === null
    ? [site]
    : [site, ...zlibSites.filter((host) => host !== site).slice(0, 2)];
  for (const candidate of candidates) {
    try {
      return await loginOnSite(email, password, candidate, remember);
    } catch (error) {
      if (!['network', 'timeout', 'unavailable'].includes(String(error))) throw error;
      if (candidate === candidates[candidates.length - 1]) throw error;
    }
  }
  throw 'unavailable';
}

export async function logoutZlib(site = defaultZlibSite): Promise<void> {
  if (isTauriApp()) await invoke('zlib_logout', { site });
  else await webRequest('logout', {}, site);
}

export function editionId(book: ZlibBook) {
  return `${book.id}:${book.hash}`;
}

export function editionFilename(book: ZlibBook) {
  const stem = book.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim().slice(0, 110) || translate("电子书");
  const ext = book.extension?.toLowerCase().trim();
  return `${stem}.${ext && (ext === 'fb2.zip' || /^[a-z0-9]{1,12}$/.test(ext)) ? ext : 'bin'}`;
}

export type BookTransfer = { book: ZlibBook; mode: 'shelf' | 'file' };
let transferInProgress = false;

export type ImportZlibEdition = (book: ZlibBook, loadFile: () => Promise<File>) => Promise<void>;

async function downloadFile(book: ZlibBook, site: string): Promise<File> {
  if (!book.hash) throw 'file_unavailable';
  if (Number(book.filesize) > 256 * 1024 * 1024) throw 'too_large';
  const ref = { id: String(book.id), hash: book.hash };
  let bytes: ArrayBuffer | number[];
  if (isTauriApp()) {
    bytes = await invoke('zlib_download', { ...ref, site });
  } else {
    const response = await webRequest('download', ref, site);
    bytes = await response.arrayBuffer().catch((reason) => {
      throw reason?.name === 'TimeoutError' ? 'timeout' : 'network';
    });
  }
  const data = new Uint8Array(bytes);
  if (!data.length) throw 'file_unavailable';
  return new File([data], editionFilename(book));
}

export async function transferZlibBook(
  { book, mode }: BookTransfer,
  onImport: ImportZlibEdition | undefined,
  onImportStart: () => void,
  site = defaultZlibSite,
): Promise<boolean> {
  if (transferInProgress) throw 'busy';
  transferInProgress = true;
  try {
    if (mode === 'shelf') {
      if (!isTauriApp() || !onImport) throw 'import_failed';
      await onImport(book, async () => {
        const file = await downloadFile(book, site);
        onImportStart();
        return file;
      });
      return true;
    }
    const file = await downloadFile(book, site);
    if (isTauriApp()) {
      const path = await save({ defaultPath: file.name, title: translate("保存电子书") });
      if (!path) return false;
      await writeFile(path, new Uint8Array(await file.arrayBuffer())).catch(() => { throw 'save_failed'; });
    } else {
      const url = URL.createObjectURL(file);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    return true;
  } finally {
    transferInProgress = false;
  }
}
