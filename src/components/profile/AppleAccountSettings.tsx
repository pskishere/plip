import type { useAppleAccount } from '../../hooks/useAppleAccount';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { RefreshCw, UserRound } from '../icons/IconfontIcons';

const errors: Record<string, Message> = {
  appleKeychain: '暂时无法访问系统钥匙串。',
  appleReadingStats: '暂时无法读取阅读统计。',
  appleCredentialUnavailable: '暂时无法验证 Apple 登录。',
  icloudUnavailable: '请在系统设置中登录 iCloud 后重试。',
  icloudAccountChanged: '系统 iCloud 账号已变更。请关闭同步后重新开启。',
  icloudConflict: '书架正在更新，请稍后重试。',
  icloudQuota: 'iCloud 储存空间不足。',
  icloudOffline: '暂时无法连接 iCloud，请稍后重试。',
  icloudTooLarge: '书库已超过当前 iCloud 同步大小上限。',
  icloudNeedsSignIn: '请重新使用 Apple 登录。',
};

const action = 'inline-flex min-h-11 min-w-11 items-center justify-end rounded-md ps-2 text-end text-xs leading-4 font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:underline disabled:opacity-50';

export function AppleAccountSettings({ account }: { account: ReturnType<typeof useAppleAccount> }) {
  const { status, pending, error, run } = account;
  const signedIn = Boolean(status.readingStatsKey);
  const syncing = pending === 'enableICloud' || pending === 'syncICloud';
  let syncDetail = translate('使用 Apple 登录后即可开启 iCloud 同步。');
  if (signedIn) {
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
    <section aria-labelledby="profile-account-title" className="plip-settings-account">
      <div className="plip-settings-account-row min-h-12">
        <UserRound aria-hidden="true" className="plip-settings-row-icon" />
        <div className="min-w-0">
          <h2 id="profile-account-title" className="plip-settings-row-label">
            {translate(status.supported ? 'Apple 账号' : '游客模式')}
          </h2>
          {status.supported && (
            <p className="plip-settings-account-meta mt-0.5 text-[var(--plip-ink-soft)]">{translate(signedIn ? '已登录' : '游客模式')}</p>
          )}
        </div>
        {status.supported && (
          <button
            type="button"
            className={`${action} max-w-32 ${signedIn ? 'text-[var(--plip-ink-soft)]' : 'text-[var(--plip-accent)]'}`}
            disabled={pending !== null}
            onClick={() => void run(signedIn ? 'signOut' : 'signIn')}
          >
            {translate(signedIn ? '退出登录' : '使用 Apple 登录')}
          </button>
        )}
      </div>
      {status.supported && (
        <div className="plip-settings-account-row plip-settings-sync">
          <RefreshCw aria-hidden="true" className="plip-settings-row-icon" />
          <h3 id="profile-icloud-title" className="plip-settings-row-label">{translate('iCloud 同步')}</h3>
          {signedIn && (
            <label className="col-start-3 row-start-1 grid min-h-11 min-w-11 cursor-pointer items-center justify-items-end">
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
          <p
            id="profile-icloud-detail"
            aria-live="polite"
            className={`plip-settings-account-meta col-start-2 row-start-2 text-[var(--plip-ink-soft)] ${status.icloudEnabled ? '' : 'col-end-4 pb-2'}`}
          >
            {syncDetail}
          </p>
          {signedIn && status.icloudEnabled && (
            <button
              type="button"
              className={`${action} col-start-3 row-start-2 text-[var(--plip-accent)]`}
              disabled={pending !== null}
              onClick={() => void run('syncICloud')}
            >
              {translate('立即同步')}
            </button>
          )}
        </div>
      )}
      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status empty:hidden ${error ? 'text-red-600 dark:text-red-400' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {error
          ? translate(errors[error] ?? (error.startsWith('icloud') ? 'iCloud 同步失败，请重试。' : 'Apple 登录未完成，请重试。'))
          : pending && !syncing ? translate('正在处理…') : null}
      </div>
    </section>
  );
}
