import { useEffect, useState } from 'react';
import type { useAppleAccount } from '../../hooks/useAppleAccount';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { googleAndDropboxSignInEnabled } from '../../lib/accountSignIn';
import { takeWebGoogleDriveSession } from '../../lib/googleWebSignIn';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { RefreshCw, UserRound } from '../icons/IconfontIcons';
import { ProviderSignInButton } from '../icons/ProviderLogo';

const errors: Record<string, Message> = {
  appleKeychain: '暂时无法访问系统钥匙串。',
  appleReadingStats: '暂时无法读取阅读统计。',
  appleCredentialUnavailable: '暂时无法验证 Apple 登录。',
  googleSignInFailed: 'Google 登录未完成，请重试。',
  dropboxSignInFailed: 'Dropbox 登录未完成，请重试。',
  dropboxNotConfigured: 'Dropbox 登录尚未配置应用密钥（App Key），请先在服务端或构建环境中配置。',
  icloudUnavailable: '请在系统设置中登录 iCloud 后重试。',
  icloudAccountChanged: '系统 iCloud 账号已变更。请关闭同步后重新开启。',
  icloudConflict: '书架正在更新，请稍后重试。',
  icloudQuota: 'iCloud 储存空间不足。',
  icloudOffline: '暂时无法连接 iCloud，请稍后重试。',
  icloudTooLarge: '书库已超过当前 iCloud 同步大小上限。',
  icloudNeedsSignIn: '请重新使用 Apple 登录。',
};

const cloudErrors: Record<string, Message> = {
  cloud_expired: '云盘授权已过期，请重新连接。',
  cloud_too_large: '书架数据过大，无法同步。',
  cloud_authorization_failed: '云盘授权失败，请重试。',
  cloud_conflict: '书架正在更新，请稍后重试。',
};

export function AppleAccountSettings({
  account,
  cloudSync,
}: {
  account: ReturnType<typeof useAppleAccount>;
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
}) {
  const { status, pending, error, run } = account;
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const activeProvider: 'apple' | 'google' | 'dropbox' | null =
    status.provider ?? (cloudSync.connected === 'dropbox' ? 'dropbox' : null);
  const signedIn = Boolean(status.readingStatsKey || cloudSync.connected === 'dropbox');
  const busy = pending !== null || Boolean(cloudSync.pending);

  useEffect(() => {
    if (!signedIn) {
      setConfirmSignOut(false);
      return;
    }
    if (!confirmSignOut) return;
    const timer = window.setTimeout(() => setConfirmSignOut(false), 8000);
    return () => window.clearTimeout(timer);
  }, [confirmSignOut, signedIn]);

  const title: Message =
    activeProvider === 'apple' ? 'Apple 账号'
    : activeProvider === 'google' ? 'Google 账号'
    : activeProvider === 'dropbox' ? 'Dropbox 账号'
    : '账号';

  const handleSignInGoogle = async () => {
    await run('signInGoogle');
    const driveSession = takeWebGoogleDriveSession();
    if (driveSession) {
      cloudSync.attachSession(driveSession);
    }
  };

  const handleSignInDropbox = async () => {
    if (cloudSync.available.dropbox) {
      await cloudSync.connect('dropbox');
      return;
    }
    await run('signInDropbox');
  };

  const handleSignOut = async () => {
    setConfirmSignOut(false);
    cloudSync.disconnect();
    if (status.readingStatsKey) {
      await run('signOut');
    }
  };

  const showSyncPanel = status.icloudSupported || activeProvider !== null
    || (googleAndDropboxSignInEnabled && cloudSync.web);
  const icloudSyncing = pending === 'enableICloud' || pending === 'syncICloud';
  const cloudSyncing = cloudSync.pending === 'sync';

  let syncTitle: Message = googleAndDropboxSignInEnabled ? '云同步' : 'iCloud 同步';
  let syncDetail = translate(googleAndDropboxSignInEnabled
    ? '使用 Apple、Google 或 Dropbox 登录后即可对应使用 iCloud、Google Drive 或 Dropbox 同步。'
    : '使用 Apple 登录后即可开启 iCloud 同步。');

  if (activeProvider === 'apple') {
    syncTitle = 'iCloud 同步';
    if (!status.icloudSupported) {
      syncDetail = translate('iCloud 同步可在苹果设备客户端中使用。');
    } else if (icloudSyncing) {
      syncDetail = translate('正在同步…');
    } else if (!status.icloudEnabled) {
      syncDetail = translate('同步公开书籍、进度、笔记、书签与统计。');
    } else if (status.lastIcloudSync) {
      syncDetail = translate('上次同步 {date}', { date: formatDate(status.lastIcloudSync, { dateStyle: 'short', timeStyle: 'short' }) });
    } else {
      syncDetail = translate('尚未同步');
    }
  } else if (activeProvider === 'google') {
    syncTitle = 'Google Drive 同步';
    if (cloudSyncing) {
      syncDetail = translate('正在同步书架…');
    } else if (cloudSync.connected === 'drive') {
      syncDetail = cloudSync.lastSync
        ? translate('上次同步 {date}', { date: formatDate(new Date(cloudSync.lastSync), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })
        : translate('同步公开书籍、阅读进度、笔记和书签。');
    } else if (cloudSync.available.drive) {
      syncDetail = translate('授权 Google Drive 后即可同步公开书籍、阅读进度、笔记和书签。');
    } else if (!cloudSync.web) {
      syncDetail = translate('Google Drive 同步目前可在网页版使用。');
    } else {
      syncDetail = translate('此浏览器无法开启云盘同步。');
    }
  } else if (activeProvider === 'dropbox') {
    syncTitle = 'Dropbox 同步';
    if (cloudSyncing) {
      syncDetail = translate('正在同步书架…');
    } else if (cloudSync.connected === 'dropbox') {
      syncDetail = cloudSync.lastSync
        ? translate('上次同步 {date}', { date: formatDate(new Date(cloudSync.lastSync), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })
        : translate('同步公开书籍、阅读进度、笔记和书签。');
    } else if (!cloudSync.web) {
      syncDetail = translate('Dropbox 同步目前可在网页版使用。');
    } else {
      syncDetail = translate('同步公开书籍、阅读进度、笔记和书签。');
    }
  }

  const canSignInApple = status.supported;
  const canSignInGoogle = googleAndDropboxSignInEnabled && status.googleSupported;
  const canSignInDropbox = googleAndDropboxSignInEnabled && (status.dropboxSupported || cloudSync.available.dropbox);
  const hasAnyLogin = canSignInApple || canSignInGoogle || canSignInDropbox;

  const statusError = error
    ? translate(errors[error] ?? (error.startsWith('icloud') ? 'iCloud 同步失败，请重试。' : 'Apple 登录未完成，请重试。'))
    : cloudSync.error
      ? translate(cloudErrors[cloudSync.error] ?? '云盘同步失败，请重试。')
      : null;

  return (
    <div className="plip-settings-account">
      <div className="plip-settings-account-grid" data-has-sync={showSyncPanel || undefined}>
        <section aria-labelledby="profile-account-title" className="plip-settings-account-panel @container/account">
          <div className="plip-settings-account-row">
            <UserRound aria-hidden="true" className="plip-settings-row-icon" />
            <div className="min-w-0">
              <h2 id="profile-account-title" className="plip-settings-row-label">{translate(title)}</h2>
              <p className="plip-settings-account-meta">{translate(signedIn ? '已登录' : '游客模式')}</p>
            </div>
            {signedIn && !confirmSignOut && (
              <button
                type="button"
                className="plip-settings-account-action"
                disabled={busy}
                onClick={() => setConfirmSignOut(true)}
              >
                {translate('退出登录')}
              </button>
            )}
            {signedIn && confirmSignOut && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="plip-settings-account-action"
                  disabled={busy}
                  onClick={() => setConfirmSignOut(false)}
                >
                  {translate('取消')}
                </button>
                <button
                  type="button"
                  className="plip-settings-account-action text-red-600 dark:text-red-400"
                  disabled={busy}
                  onClick={() => void handleSignOut()}
                >
                  {translate('确认退出')}
                </button>
              </div>
            )}
            {!signedIn && hasAnyLogin && (
              <div className="plip-settings-sign-in">
                {canSignInApple && (
                  <button
                    type="button"
                    className="plip-provider-sign-in plip-brand-apple"
                    data-provider-brand="apple"
                    disabled={busy}
                    onClick={() => void run('signIn')}
                  >
                    <span className="plip-provider-logo" data-provider-brand="apple" aria-hidden="true">
                      <svg viewBox="0 0 16 16" fill="currentColor" className="size-3.5 -translate-y-[0.5px]">
                        <path d="M11.182 8.225c-.015-1.563 1.278-2.316 1.337-2.352-.73-1.067-1.863-1.213-2.264-1.23-.952-.1-1.875.57-2.36.57-.495 0-1.242-.559-2.047-.543-1.036.016-2.005.616-2.536 1.547-1.096 1.898-.279 4.687.772 6.221.526.752 1.14 1.592 1.946 1.562.787-.032 1.08-.501 2.03-.501.94 0 1.214.501 2.035.483.846-.013 1.377-.754 1.883-1.511.606-.872.85-1.729.861-1.774-.019-.007-1.643-.628-1.657-2.472zM9.644 3.662c.426-.528.716-1.246.636-1.976-.617.026-1.387.423-1.829.939-.391.454-.74 1.196-.649 1.902.692.052 1.404-.35 1.842-.865z" />
                      </svg>
                    </span>
                    {translate('使用 Apple 登录')}
                  </button>
                )}
                {canSignInGoogle && (
                  <ProviderSignInButton brand="google" disabled={busy} onClick={() => void handleSignInGoogle()}>
                    {translate('使用 Google 登录')}
                  </ProviderSignInButton>
                )}
                {canSignInDropbox && (
                  <ProviderSignInButton brand="dropbox" disabled={busy} onClick={() => void handleSignInDropbox()}>
                    {translate('使用 Dropbox 登录')}
                  </ProviderSignInButton>
                )}
              </div>
            )}
          </div>
        </section>

        {showSyncPanel && (
          <section aria-labelledby="profile-icloud-title" className="plip-settings-account-panel plip-settings-sync">
            <div className="plip-settings-account-row">
              <RefreshCw aria-hidden="true" className="plip-settings-row-icon" />
              <div className="min-w-0">
                <h2 id="profile-icloud-title" className="plip-settings-row-label">{translate(syncTitle)}</h2>
                <p id="profile-icloud-detail" className="plip-settings-account-meta" aria-live="polite">{syncDetail}</p>
              </div>
              {activeProvider === 'apple' && status.icloudSupported && (
                <label className="grid min-h-11 min-w-11 cursor-pointer items-center justify-items-end">
                  <input
                    type="checkbox"
                    role="switch"
                    className="plip-setting-switch disabled:opacity-50"
                    aria-labelledby="profile-icloud-title"
                    checked={status.icloudEnabled}
                    disabled={busy}
                    aria-describedby="profile-icloud-detail"
                    onChange={() => void run(status.icloudEnabled ? 'disableICloud' : 'enableICloud')}
                  />
                </label>
              )}
              {activeProvider === 'google' && cloudSync.connected !== 'drive' && cloudSync.available.drive && (
                <button
                  type="button"
                  className="plip-settings-account-action"
                  disabled={busy}
                  onClick={() => void cloudSync.connect('drive')}
                >
                  {translate('开启同步')}
                </button>
              )}
            </div>

            {activeProvider === 'apple' && status.icloudSupported && status.icloudEnabled && (
              <button
                type="button"
                className="plip-settings-account-action plip-settings-sync-now"
                disabled={busy}
                onClick={() => void run('syncICloud')}
              >
                {translate('立即同步')}
              </button>
            )}

            {((activeProvider === 'google' && cloudSync.connected === 'drive') || (activeProvider === 'dropbox' && cloudSync.connected === 'dropbox')) && (
              <button
                type="button"
                className="plip-settings-account-action plip-settings-sync-now"
                disabled={busy}
                onClick={() => void cloudSync.sync()}
              >
                {translate('立即同步')}
              </button>
            )}
          </section>
        )}
      </div>
      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status empty:hidden ${statusError ? 'text-red-600 dark:text-red-400' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {statusError ?? (busy && !icloudSyncing && !cloudSyncing ? translate('正在处理…') : null)}
      </div>
    </div>
  );
}
