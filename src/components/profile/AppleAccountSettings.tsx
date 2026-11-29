import type { useAppleAccount } from '../../hooks/useAppleAccount';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { RefreshCw, UserRound } from '../icons/IconfontIcons';

const errors: Record<string, Message> = {
  appleKeychain: '暂时无法访问系统钥匙串。',
  appleReadingStats: '暂时无法读取阅读统计。',
  appleCredentialUnavailable: '暂时无法验证 Apple 登录。',
  googleSignInFailed: 'Google 登录未完成，请重试。',
  icloudUnavailable: '请在系统设置中登录 iCloud 后重试。',
  icloudAccountChanged: '系统 iCloud 账号已变更。请关闭同步后重新开启。',
  icloudConflict: '书架正在更新，请稍后重试。',
  icloudQuota: 'iCloud 储存空间不足。',
  icloudOffline: '暂时无法连接 iCloud，请稍后重试。',
  icloudTooLarge: '书库已超过当前 iCloud 同步大小上限。',
  icloudNeedsSignIn: '请重新使用 Apple 登录。',
};

const loginProviders = [
  { id: 'apple', available: 'supported', action: 'signIn', label: '使用 Apple 登录', accountLabel: 'Apple 账号' },
  { id: 'google', available: 'googleSupported', action: 'signInGoogle', label: '使用 Google 登录', accountLabel: 'Google 账号' },
] as const;

export function AppleAccountSettings({ account }: { account: ReturnType<typeof useAppleAccount> }) {
  const { status, pending, error, run } = account;
  const signedIn = Boolean(status.readingStatsKey);
  const availableProviders = loginProviders.filter((provider) => status[provider.available]);
  const title = loginProviders.find(({ id }) => id === status.provider)?.accountLabel ?? '账号';
  const canSync = signedIn && status.provider === 'apple';
  const syncing = pending === 'enableICloud' || pending === 'syncICloud';
  let syncDetail = translate('使用 Apple 登录后即可开启 iCloud 同步。');
  if (canSync) {
    if (syncing) {
      syncDetail = translate('正在同步…');
    } else if (!status.icloudEnabled) {
      syncDetail = translate('同步公开书籍、进度、笔记、书签与统计。');
    } else if (status.lastIcloudSync) {
      syncDetail = translate('上次同步 {date}', { date: formatDate(status.lastIcloudSync, { dateStyle: 'short', timeStyle: 'short' }) });
    } else {
      syncDetail = translate('尚未同步');
    }
  }

  return (
    <div className="plip-settings-account">
      <div className="plip-settings-account-grid" data-has-sync={status.icloudSupported || undefined}>
        <section aria-labelledby="profile-account-title" className="plip-settings-account-panel">
          <div className="plip-settings-account-row">
            <UserRound aria-hidden="true" className="plip-settings-row-icon" />
            <div className="min-w-0">
              <h2 id="profile-account-title" className="plip-settings-row-label">{translate(title)}</h2>
              <p className="plip-settings-account-meta">{translate(signedIn ? '已登录' : '游客模式')}</p>
            </div>
            {signedIn && (
              <button
                type="button"
                className="plip-settings-account-action"
                disabled={pending !== null}
                onClick={() => void run('signOut')}
              >
                {translate('退出登录')}
              </button>
            )}
          </div>
          {!signedIn && availableProviders.length > 0 && (
            <div className="plip-settings-sign-in">
              {availableProviders.map(({ action, label }) => (
                <button key={action} type="button" disabled={pending !== null} onClick={() => void run(action)}>
                  <span>{translate(label)}</span>
                </button>
              ))}
            </div>
          )}
        </section>
        {status.icloudSupported && (
          <section aria-labelledby="profile-icloud-title" className="plip-settings-account-panel plip-settings-sync">
            <div className="plip-settings-account-row">
              <RefreshCw aria-hidden="true" className="plip-settings-row-icon" />
              <div className="min-w-0">
                <h2 id="profile-icloud-title" className="plip-settings-row-label">{translate('iCloud 同步')}</h2>
                <p id="profile-icloud-detail" className="plip-settings-account-meta" aria-live="polite">{syncDetail}</p>
              </div>
              {canSync && (
                <label className="grid min-h-11 min-w-11 cursor-pointer items-center justify-items-end">
                  <input
                    type="checkbox"
                    role="switch"
                    className="plip-setting-switch disabled:opacity-50"
                    aria-labelledby="profile-icloud-title"
                    checked={status.icloudEnabled}
                    disabled={pending !== null}
                    aria-describedby="profile-icloud-detail"
                    onChange={() => void run(status.icloudEnabled ? 'disableICloud' : 'enableICloud')}
                  />
                </label>
              )}
            </div>
            {canSync && status.icloudEnabled && (
              <button
                type="button"
                className="plip-settings-account-action plip-settings-sync-now"
                disabled={pending !== null}
                onClick={() => void run('syncICloud')}
              >
                {translate('立即同步')}
              </button>
            )}
          </section>
        )}
      </div>
      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status empty:hidden ${error ? 'text-red-600 dark:text-red-400' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {error
          ? translate(errors[error] ?? (error.startsWith('icloud') ? 'iCloud 同步失败，请重试。' : 'Apple 登录未完成，请重试。'))
          : pending && !syncing ? translate('正在处理…') : null}
      </div>
    </div>
  );
}
