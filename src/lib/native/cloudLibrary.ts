import { invoke } from '@tauri-apps/api/core';

export type NativeCloudProvider = 'drive' | 'dropbox';

/**
 * What the settings panel needs to know about the cloud sync.
 *
 * The native sync keeps the library in Google Drive or Dropbox on every
 * platform, so it does not wait for a browser that can do the same.
 */
export interface NativeCloudLibraryStatus {
  driveSupported: boolean;
  dropboxSupported: boolean;
  provider: NativeCloudProvider | null;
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
  provider: NativeCloudProvider,
): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_connect', { provider });
}

export async function nativeCloudLibraryCancelConnect(): Promise<void> {
  await invoke('cloud_library_cancel_connect');
}

export async function nativeCloudLibraryDisconnect(): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_disconnect');
}

export async function nativeCloudLibrarySync(): Promise<NativeCloudLibraryStatus> {
  return invoke<NativeCloudLibraryStatus>('cloud_library_sync');
}
