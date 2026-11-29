import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriApp } from '../lib/native/tauriBridge';

interface AppleAccountStatus {
  supported: boolean;
  readingStatsKey: string | null;
  icloudEnabled: boolean;
  lastIcloudSync?: number | null;
  libraryChanged?: boolean;
}

type AccountAction = 'signIn' | 'signOut' | 'enableICloud' | 'disableICloud' | 'syncICloud';
const guest: AppleAccountStatus = { supported: false, readingStatsKey: null, icloudEnabled: false };
const readAccount = (action: 'status' | 'verify' | AccountAction) =>
  invoke<AppleAccountStatus>('apple_account_action', { action });

export function useAppleAccount() {
  const [status, setStatus] = useState(guest);
  const [pending, setPending] = useState<AccountAction | null>(null);
  const [error, setError] = useState('');
  const actionInProgress = useRef(false);
  const actionVersion = useRef(0);

  useEffect(() => {
    if (!isTauriApp()) return;
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing || actionInProgress.current || document.visibilityState === 'hidden') return;
      refreshing = true;
      const version = actionVersion.current;
      const isCurrent = () => active && actionVersion.current === version;
      try {
        const current = await readAccount('status');
        if (!isCurrent()) return;
        const verified = current.readingStatsKey
          ? await readAccount('verify').catch(() => current)
          : current;
        if (isCurrent()) setStatus(verified);
      } catch (cause) {
        if (isCurrent()) setError(typeof cause === 'string' ? cause : 'appleKeychain');
      } finally {
        refreshing = false;
      }
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    void refresh();
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const run = useCallback(async (action: AccountAction) => {
    if (actionInProgress.current) return;
    actionInProgress.current = true;
    actionVersion.current += 1;
    setPending(action);
    setError('');
    try {
      setStatus(await readAccount(action));
    } catch (cause) {
      if (cause !== 'cancelled') {
        setError(typeof cause === 'string' ? cause : 'appleSignInFailed');
      }
      if (action.endsWith('ICloud')) {
        const current = await readAccount('status').catch(() => null);
        if (current) setStatus(current);
      }
    } finally {
      setPending(null);
      actionInProgress.current = false;
    }
  }, []);

  return { status, pending, error, run };
}
