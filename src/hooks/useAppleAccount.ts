import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { googleAndDropboxSignInEnabled } from '../lib/accountSignIn';
import { isTauriApp } from '../lib/native/tauriBridge';
import { prepareWebGoogle, signInWebGoogle, signOutWebGoogle, webGoogleStatus } from '../lib/googleWebSignIn';
import { signInWebApple, signOutWebApple, webAppleStatus } from '../lib/appleWebSignIn';

interface AppleAccountStatus {
  supported: boolean;
  googleSupported: boolean;
  dropboxSupported: boolean;
  provider: 'apple' | 'google' | 'dropbox' | null;
  readingStatsKey: string | null;
  icloudSupported: boolean;
  icloudEnabled: boolean;
  lastIcloudSync?: number | null;
  libraryChanged?: boolean;
}

type AccountAction = 'signIn' | 'signInGoogle' | 'signInDropbox' | 'signOut' | 'enableICloud' | 'disableICloud' | 'syncICloud';
const guest: AppleAccountStatus = {
  supported: false, googleSupported: false, dropboxSupported: false, provider: null,
  readingStatsKey: null, icloudSupported: false, icloudEnabled: false,
};
const readAccount = (action: 'status' | 'verify' | AccountAction) =>
  invoke<AppleAccountStatus>('apple_account_action', { action });

function webAccountStatus(): AppleAccountStatus {
  const google = webGoogleStatus();
  const apple = webAppleStatus();
  return {
    ...google,
    supported: apple.supported,
    dropboxSupported: false,
    provider: apple.readingStatsKey ? 'apple' : google.provider,
    readingStatsKey: apple.readingStatsKey ?? google.readingStatsKey,
  };
}

export function useAppleAccount() {
  const [status, setStatus] = useState(guest);
  const [pending, setPending] = useState<AccountAction | null>(null);
  const [error, setError] = useState('');
  const actionInProgress = useRef(false);
  const actionVersion = useRef(0);

  useEffect(() => {
    if (!isTauriApp()) {
      let active = true;
      const current = webAccountStatus();
      setStatus(current);
      if (googleAndDropboxSignInEnabled || current.provider === 'google') {
        void prepareWebGoogle()
          .then(() => { if (active) setStatus(webAccountStatus()); })
          .catch(() => {});
      }
      return () => { active = false; };
    }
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
      if (isTauriApp()) setStatus(await readAccount(action));
      else if (action === 'signIn') {
        await signInWebApple();
        setStatus(webAccountStatus());
      } else if (action === 'signInGoogle') {
        await signInWebGoogle();
        setStatus(webAccountStatus());
      } else if (action === 'signOut') {
        signOutWebApple();
        signOutWebGoogle();
        setStatus(webAccountStatus());
      }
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
