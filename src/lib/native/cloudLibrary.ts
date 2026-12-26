import { invoke } from '@tauri-apps/api/core';

export type NativeCloudProvider = 'webdav';

export interface WebDavConnectParams {
  url: string;
  remotePath?: string;
  username: string;
  password: string;
}

/**
 * What the settings panel needs to know about the cloud sync.
 *
 * The native sync keeps the library in the configured WebDAV folder on every
 * platform, using the OS keyring to store the server credentials.
 */
export interface NativeCloudLibraryStatus {
  webdavSupported: boolean;
  provider: NativeCloudProvider | null;
  serverUrl: string | null;
  username: string | null;
  account: string | null;
  accountId: string | null;
  connected: boolean;
  lastSync: number | null;
  libraryChanged: boolean;
}

export async function nativeCloudLibraryStatus(): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_status');
}

export async function nativeCloudLibraryConnect(
  params: WebDavConnectParams,
): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_connect', {
    url: params.url,
    remotePath: params.remotePath?.trim() ? params.remotePath.trim() : null,
    username: params.username,
    password: params.password,
  });
}

export async function nativeCloudLibraryDisconnect(): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_disconnect');
}

export async function nativeCloudLibrarySync(manual = false): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_sync', { manual });
}

export async function nativeCloudLibraryDeviceSecret(): Promise<string> {
  return invoke<string>('cloud_library_device_secret');
}
