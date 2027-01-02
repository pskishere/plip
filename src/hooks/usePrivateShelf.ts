import { invoke } from '@tauri-apps/api/core';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { translate } from '../lib/i18n';
import type { Annotation, BookMeta } from '../types/book';

export interface UsePrivateShelfOptions {
  nativeApple: boolean;
  activeTab: string;
  books: BookMeta[];
  allAnnotations: Annotation[];
  onToast: (message: string) => void;
  /** Called synchronously when the private shelf locks on native Apple platforms. */
  onLockedRef: React.MutableRefObject<(() => void) | null>;
}

/**
 * Manages the Apple biometric-gated Private Shelf state, accessible books/annotations
 * filtering, and automatic re-lock on tab switch or OS `plip:lock-private-shelf` event.
 */
export function usePrivateShelf({
  nativeApple,
  activeTab,
  books,
  allAnnotations,
  onToast,
  onLockedRef,
}: UsePrivateShelfOptions) {
  const [privateShelfOpen, setPrivateShelfOpen] = useState(false);
  const [privateUnlocked, setPrivateUnlocked] = useState(false);
  const [privateAuthPending, setPrivateAuthPending] = useState(false);
  const [privateLockRevision, setPrivateLockRevision] = useState(0);
  const privateAuthAttempt = useRef<symbol | null>(null);

  const canReadPrivate = !nativeApple || privateUnlocked;
  const hasAnyPrivateBook = useMemo(() => books.some((book) => Boolean(book.isPrivate)), [books]);
  const publicBooks = useMemo(
    () => (hasAnyPrivateBook ? books.filter((book) => !book.isPrivate) : books),
    [books, hasAnyPrivateBook],
  );
  // Key annotation privacy filtering on the set of private book IDs so background
  // reading/listening progress ticks never rebuild `publicAnnotations`.
  const privateBookIdsKey = useMemo(() => {
    if (!hasAnyPrivateBook) return '';
    let key = '';
    for (const book of books) {
      if (book.isPrivate) key += `${book.id}\0`;
    }
    return key;
  }, [books, hasAnyPrivateBook]);
  const publicAnnotations = useMemo(() => {
    if (!privateBookIdsKey) return allAnnotations;
    const privateIds = new Set(privateBookIdsKey.split('\0'));
    privateIds.delete('');
    return allAnnotations.filter((annotation) => !privateIds.has(annotation.bookId));
  }, [allAnnotations, privateBookIdsKey]);
  const accessibleBooks = canReadPrivate ? books : publicBooks;
  const accessibleAnnotations = canReadPrivate ? allAnnotations : publicAnnotations;

  const lockPrivateShelf = useCallback(() => {
    const attempting = privateAuthAttempt.current !== null;
    privateAuthAttempt.current = null;
    setPrivateAuthPending(false);
    setPrivateShelfOpen(false);
    if (!nativeApple || (!privateUnlocked && !attempting)) return;
    setPrivateUnlocked(false);
    setPrivateLockRevision((revision) => revision + 1);
    onLockedRef.current?.();
    void invoke('ios_lock_private_shelf').catch(() => {});
  }, [nativeApple, onLockedRef, privateUnlocked]);

  const relockPrivateShelf = useEffectEvent(() => flushSync(lockPrivateShelf));
  useEffect(() => {
    if (!nativeApple) return;
    const onLock = () => relockPrivateShelf();
    window.addEventListener('plip:lock-private-shelf', onLock);
    return () => window.removeEventListener('plip:lock-private-shelf', onLock);
  }, [nativeApple]);

  const leavePrivateShelf = useEffectEvent(() => lockPrivateShelf());
  useLayoutEffect(() => {
    if (activeTab !== 'shelf') leavePrivateShelf();
  }, [activeTab]);

  const togglePrivateShelf = useCallback(async () => {
    if (privateShelfOpen) {
      lockPrivateShelf();
      return;
    }
    if (!nativeApple) {
      setPrivateShelfOpen(true);
      return;
    }
    if (privateAuthAttempt.current) return;
    const attempt = Symbol();
    privateAuthAttempt.current = attempt;
    setPrivateAuthPending(true);
    const result = await invoke<string>('ios_unlock_private_shelf', {
      reason: translate('验证身份以打开私密书架。'),
    }).catch(() => 'failed');
    if (privateAuthAttempt.current !== attempt) return;
    privateAuthAttempt.current = null;
    setPrivateAuthPending(false);
    if (result === 'unlocked') {
      setPrivateUnlocked(true);
      setPrivateShelfOpen(true);
    } else if (result === 'unavailable') {
      onToast(translate('请先在系统设置中启用设备密码，再解锁私密书架。'));
    } else if (result !== 'cancelled') {
      onToast(translate('未能解锁私密书架，请重试。'));
    }
  }, [lockPrivateShelf, nativeApple, onToast, privateShelfOpen]);

  return {
    privateShelfOpen,
    setPrivateShelfOpen,
    privateUnlocked,
    privateAuthPending,
    privateLockRevision,
    canReadPrivate,
    publicBooks,
    publicAnnotations,
    accessibleBooks,
    accessibleAnnotations,
    lockPrivateShelf,
    togglePrivateShelf,
  };
}
