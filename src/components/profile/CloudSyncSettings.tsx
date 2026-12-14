import { useEffect, useState } from 'react';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { getCloudSyncApiKeys, saveCloudSyncApiKeys } from '../../lib/storage/db';
import { RefreshCw } from '../icons/IconfontIcons';
import { ProviderSignInButton } from '../icons/ProviderLogo';

// Both code shapes occur: the web transport throws snake_case, the native
// Rust transports return camelCase, and legacy values may still surface.
const cloudErrors: Record<string, Message> = {
  cloud_expired: '云盘授权已过期，请重新连接。',
  cloudExpired: '云盘授权已过期，请重新连接。',
  cloud_too_large: '书架数据过大，无法同步。',
  cloudTooLarge: '书架数据过大，无法同步。',
  cloud_authorization_failed: '云盘授权失败，请重试。',
  cloud_conflict: '书架正在更新，请稍后重试。',
  cloudConflict: '书架正在更新，请稍后重试。',
  cloud_sync_failed: '云盘同步失败，请重试。',
  cloudSyncFailed: '云盘同步失败，请重试。',
  cloud_not_configured: '云盘同步尚未配置客户端凭据。',
  cloudNotConfigured: '云盘同步尚未配置客户端凭据。',
  cloud_unavailable: '暂时连不上云盘，稍后会自动重试。',
  cloudInvalid: '云盘同步失败，请重试。',
  cloudFailed: '云盘同步失败，请重试。',
  cloudDatabase: '云盘同步失败，请重试。',
  cloudNotConnected: '尚未连接云盘。',
  cloudStorageUnavailable: '暂时无法访问系统钥匙串。',
  cloudUnknownProvider: '未知的云盘。',
};

// The library lives in Google Drive or Dropbox. The panel stands on its own:
// it needs no account of the reader's own.
export function CloudSyncSettings({
  cloudSync,
}: {
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
}) {
  const busy = cloudSync.pending !== null;
  const cloudSyncing = cloudSync.pending === 'sync';
  const connected = cloudSync.connected !== null;
  const [syncApiKeys, setSyncApiKeys] = useState(false);
  // Guideline 5.1.1(v): an app that lets the reader connect an account has
  // to offer deletion of it in the app itself. The button asks once, then
  // runs the same disconnect that clears the credential from the keychain.
  const [deleteArmed, setDeleteArmed] = useState(false);
  useEffect(() => {
    if (!connected) setDeleteArmed(false);
  }, [connected]);

  useEffect(() => {
    let active = true;
    void getCloudSyncApiKeys().then((val) => { if (active) setSyncApiKeys(val); });
    return () => { active = false; };
  }, []);

  let title: Message = '云同步';
  let detail = cloudSync.native
    ? translate('授权 Google Drive 或 Dropbox 后即可同步公开书籍、阅读进度、笔记和书签。')
    : translate('授权 Dropbox 后即可同步公开书籍、阅读进度、笔记和书签。');
  if (cloudSyncing) {
    detail = translate('正在同步书架…');
  } else if (cloudSync.connected === 'drive' || cloudSync.connected === 'dropbox') {
    title = cloudSync.connected === 'drive' ? 'Google Drive 同步' : 'Dropbox 同步';
    detail = cloudSync.lastSync
      ? translate('上次同步 {date}', { date: formatDate(new Date(cloudSync.lastSync), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })
      : translate('同步公开书籍、阅读进度、笔记和书签。');
  }

  const statusError = cloudSync.error
    ? translate(cloudErrors[cloudSync.error] ?? '云盘同步失败，请重试。')
    : null;

  return (
    <div className="plip-settings-account">
      <div className="plip-settings-account-grid">
        <section aria-labelledby="profile-cloud-title" className="plip-settings-account-panel plip-settings-sync">
          <div className="plip-settings-account-row">
            <RefreshCw aria-hidden="true" className="plip-settings-row-icon" />
            <div className="min-w-0">
              <h2 id="profile-cloud-title" className="plip-settings-row-label">{translate(title)}</h2>
              <p id="profile-cloud-detail" className="plip-settings-account-meta" aria-live="polite">{detail}</p>
            </div>
            {connected && (
              <button
                type="button"
                className="plip-settings-account-action"
                disabled={busy}
                onClick={() => void cloudSync.sync()}
              >
                {translate('立即同步')}
              </button>
            )}
          </div>

          {connected ? (
            <>
              <button
                type="button"
                className="plip-settings-account-action plip-settings-sync-now"
                disabled={busy}
                onClick={() => void cloudSync.disconnect()}
              >
                {translate('断开连接')}
              </button>
              <button
                type="button"
                className="plip-settings-account-action plip-settings-sync-now plip-settings-account-delete"
                disabled={busy}
                aria-pressed={deleteArmed}
                onClick={() => {
                  if (deleteArmed) cloudSync.disconnect();
                  else setDeleteArmed(true);
                }}
              >
                {translate(deleteArmed ? '确认删除账号' : '删除账号')}
              </button>
              <label className="mt-2 flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--plip-border)]/60 pt-2.5">
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-[var(--plip-ink)]">{translate('同步 AI API 密钥')}</span>
                  <span className="block text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate('默认仅同步模型偏好，开启后可将 API Key 同步至你的云盘。')}
                  </span>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={syncApiKeys}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setSyncApiKeys(next);
                    void saveCloudSyncApiKeys(next);
                  }}
                  className="plip-setting-switch shrink-0"
                />
              </label>
            </>
          ) : (
            <div className="plip-settings-sign-in">
              {cloudSync.available.drive && (
                <ProviderSignInButton brand="google" disabled={busy} onClick={() => void cloudSync.connect('drive')}>
                  {translate('连接 Google Drive')}
                </ProviderSignInButton>
              )}
              {cloudSync.available.dropbox && (
                <ProviderSignInButton brand="dropbox" disabled={busy} onClick={() => void cloudSync.connect('dropbox')}>
                  {translate('连接 Dropbox')}
                </ProviderSignInButton>
              )}
            </div>
          )}
        </section>
      </div>
      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status flex items-center gap-3 empty:hidden ${statusError ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {statusError ?? (busy && !cloudSyncing ? (
          <>
            <span>{translate('正在处理…')}</span>
            {cloudSync.native && (cloudSync.pending === 'drive' || cloudSync.pending === 'dropbox') && (
              <button
                type="button"
                className="text-xs font-medium text-[var(--plip-accent)] hover:underline cursor-pointer"
                onClick={() => cloudSync.cancelConnect()}
              >
                {translate('取消')}
              </button>
            )}
          </>
        ) : null)}
      </div>
    </div>
  );
}
