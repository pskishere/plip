import { useEffect, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import {
  completeDropbox, connectDrive, connectDropbox, dropboxConfigured, hasDropboxCallback, syncCloudLibrary, type CloudSession,
} from '../lib/cloudSync';
import { isTauriApp } from '../lib/native/tauriBridge';

export function useCloudLibrarySync(googleReady: boolean, onLibraryChanged: () => Promise<void>) {
  const web = !isTauriApp();
  const supported = web && Boolean(navigator.locks && crypto.subtle);
  const session = useRef<CloudSession | null>(null);
  const running = useRef(false);
  const [connected, setConnected] = useState<CloudProvider | null>(null);
  const [pending, setPending] = useState<CloudProvider | 'sync' | null>(null);
  const [lastSync, setLastSync] = useState<number>();
  const [error, setError] = useState('');
  const available = { drive: supported && googleReady, dropbox: supported && dropboxConfigured };

  function remember(authorization: CloudSession) {
    session.current = authorization;
    setConnected(authorization.provider);
    setLastSync(undefined);
  }

  useEffect(() => {
    if (!supported || !hasDropboxCallback()) return;
    running.current = true;
    setPending('dropbox');
    void completeDropbox().then(remember)
      .catch(reason => { if (reason !== 'cancelled') setError('cloud_authorization_failed'); })
      .finally(() => {
        running.current = false;
        setPending(null);
        location.hash = '#/profile/settings';
      });
  }, [supported]);

  async function connect(provider: CloudProvider) {
    if (!available[provider] || running.current) return;
    running.current = true;
    setPending(provider);
    setError('');
    try {
      if (provider === 'dropbox') await connectDropbox();
      else remember(await connectDrive());
    } catch (reason) {
      if (reason !== 'cancelled') setError('cloud_authorization_failed');
    } finally {
      running.current = false;
      setPending(null);
    }
  }

  async function sync() {
    const current = session.current;
    if (!current || running.current) return;
    running.current = true;
    setPending('sync');
    setError('');
    try {
      if (await syncCloudLibrary(current)) await onLibraryChanged();
      setLastSync(Date.now());
    } catch (reason) {
      const code = (reason as Error).message;
      if (code === 'cloud_expired') {
        session.current = null;
        setConnected(null);
      }
      setError(code);
    } finally {
      running.current = false;
      setPending(null);
    }
  }

  function disconnect() {
    if (running.current) return;
    session.current = null;
    setConnected(null);
    setLastSync(undefined);
    setError('');
  }

  function attachSession(authorization: CloudSession) {
    remember(authorization);
    setError('');
  }

  return { web, supported, available, connected, pending, lastSync, error, connect, sync, disconnect, attachSession };
}
