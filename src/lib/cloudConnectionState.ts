import { useSyncExternalStore } from 'react';
import type { CloudProvider } from './cloudProviders';

let currentProvider: CloudProvider | null = null;
const listeners = new Set<() => void>();

/** Sync the active cloud drive sign-in state from the root `useCloudLibrarySync` hook. */
export function setCloudConnectionProvider(provider: CloudProvider | null): void {
  if (currentProvider === provider) return;
  currentProvider = provider;
  for (const listener of listeners) listener();
}

export function isCloudDriveConnected(): boolean {
  return currentProvider !== null;
}

function subscribeCloudConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCloudDriveConnected(): boolean {
  return useSyncExternalStore(
    subscribeCloudConnection,
    isCloudDriveConnected,
    () => false,
  );
}
