import { translate } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import { isSupportedBookFile } from '../parsers';

export interface WebDavConfig {
  url: string;
  username: string;
  password: string;
}

export interface WebDavFile {
  name: string;
  size?: number;
}

const DAV = 'DAV:';
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const CONNECTION_KEY = 'plip-webdav-endpoint';
let session: WebDavConfig | null = null;

export function webDavSession(): WebDavConfig | null {
  return session;
}

export function savedWebDavEndpoint(): Pick<WebDavConfig, 'url' | 'username'> {
  try {
    const { url, username } = JSON.parse(localStorage.getItem(CONNECTION_KEY) ?? '{}');
    if (typeof url === 'string' && typeof username === 'string') return { url, username };
  } catch {
    // Connecting also works with local storage disabled.
  }
  return { url: '', username: '' };
}

export function setWebDavSession(config: WebDavConfig | null): void {
  session = config;
  if (config) {
    try {
      localStorage.setItem(CONNECTION_KEY, JSON.stringify({ url: config.url, username: config.username }));
    } catch {
      // The connection remains available for this session.
    }
  }
}

export function normalizeWebDavConfig(config: WebDavConfig): WebDavConfig {
  let url: URL;
  try {
    url = new URL(config.url.trim());
  } catch {
    throw new Error(translate("请输入完整的 WebDAV 目录地址。"));
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return { ...config, url: url.href, username: config.username.trim() };
}

function hrefSegments(pathname: string): string[] {
  return pathname.replace(/\/$/, '').split('/').map(decodeURIComponent);
}

export function parseWebDavFiles(xml: string, folderUrl: string): WebDavFile[] {
  const invalidList = translate("云盘返回的目录列表有误。");
  if (/<!DOCTYPE/i.test(xml)) throw new Error(invalidList);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.documentElement.namespaceURI !== DAV || doc.documentElement.localName !== 'multistatus') {
    throw new Error(invalidList);
  }

  const folder = new URL(folderUrl);
  const parent = hrefSegments(folder.pathname);
  const files = new Map<string, WebDavFile>();
  let validFolder = false;
  for (const item of Array.from(doc.getElementsByTagNameNS(DAV, 'response'))) {
    const href = item.getElementsByTagNameNS(DAV, 'href')[0]?.textContent;
    if (!href) continue;

    let path: string[];
    try {
      const url = new URL(href, folder);
      if (url.origin !== folder.origin || url.search || url.hash) continue;
      path = hrefSegments(url.pathname);
    } catch {
      continue;
    }
    if (!parent.every((segment, index) => path[index] === segment)) continue;

    const properties = Array.from(item.getElementsByTagNameNS(DAV, 'propstat'))
      .filter((prop) => /\s2\d\d(?:\s|$)/.test(prop.getElementsByTagNameNS(DAV, 'status')[0]?.textContent ?? ''));
    const resource = properties.map((prop) => prop.getElementsByTagNameNS(DAV, 'resourcetype')[0]).find(Boolean);
    if (!resource) continue;
    const isFolder = resource.getElementsByTagNameNS(DAV, 'collection').length > 0;
    if (path.length === parent.length && isFolder) validFolder = true;
    if (path.length !== parent.length + 1 || isFolder) continue;
    const name = path[parent.length];
    if (!name || /[/\\\u0000-\u001f\u007f]/.test(name)) continue;

    if (!isSupportedBookFile(name)) continue;
    const fileSize = properties.map((prop) => prop.getElementsByTagNameNS(DAV, 'getcontentlength')[0]?.textContent).find(Boolean);
    const size = fileSize && /^\d+$/.test(fileSize.trim()) ? Number(fileSize) : undefined;
    files.set(name, { name, size });
  }
  if (!validFolder) throw new Error(translate("请选择可访问的 WebDAV 目录地址。"));
  return [...files.values()];
}

export async function listWebDavFiles(config: WebDavConfig): Promise<WebDavFile[]> {
  const xml = await invoke<string>('webdav_list', { config });
  return parseWebDavFiles(xml, config.url);
}

export async function downloadWebDavFile(config: WebDavConfig, file: WebDavFile): Promise<File> {
  if (file.size !== undefined && file.size > MAX_FILE_BYTES) {
    throw new Error(translate("云盘响应超过大小限制。"));
  }
  const raw = await invoke<ArrayBuffer | number[]>('webdav_download', { config, name: file.name });
  return new File([new Uint8Array(raw)], file.name);
}
