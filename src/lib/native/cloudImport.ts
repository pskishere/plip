import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';

export async function downloadCloudShare(link: string): Promise<File> {
  const result = await invoke<ArrayBuffer | number[]>('cloud_share_download', { link });
  const bytes = new Uint8Array(result);
  const nameLength = bytes[0] | (bytes[1] << 8);
  const offset = 2 + nameLength;
  if (nameLength === 0 || offset >= bytes.length) {
    throw new Error(translate('无法下载此共享文件，请检查链接和访问权限。'));
  }
  const name = new TextDecoder().decode(bytes.subarray(2, offset));
  return new File([bytes.subarray(offset)], name);
}
