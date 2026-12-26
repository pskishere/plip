import { useId, useState, type FormEvent } from 'react';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { RefreshCw } from '../icons/IconfontIcons';

const WEBDAV_DRAFT_KEY = 'plip-webdav-draft-v1';

interface WebDavDraft {
  url: string;
  remotePath: string;
  username: string;
}

function readDraft(): WebDavDraft {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(WEBDAV_DRAFT_KEY) ?? 'null') as Partial<WebDavDraft> | null;
    return {
      url: typeof parsed?.url === 'string' ? parsed.url : '',
      remotePath: typeof parsed?.remotePath === 'string' ? parsed.remotePath : '',
      username: typeof parsed?.username === 'string' ? parsed.username : '',
    };
  } catch {
    return { url: '', remotePath: '', username: '' };
  }
}

function saveDraft(draft: WebDavDraft) {
  try {
    window.localStorage.setItem(WEBDAV_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Non-essential convenience cache; ignore when storage is blocked.
  }
}

// Both code shapes occur: the web transport throws snake_case, the native
// Rust transport returns camelCase, and legacy values may still surface.
const cloudErrors: Record<string, Message> = {
  cloud_expired: 'WebDAV 认证失败或权限不足，请重新连接。',
  cloudExpired: 'WebDAV 认证失败或权限不足，请重新连接。',
  cloud_auth_failed: 'WebDAV 账号或密码错误，请检查后重试。',
  cloudAuthFailed: 'WebDAV 账号或密码错误，请检查后重试。',
  cloud_forbidden: '无权访问该 WebDAV 目录，请检查账号权限。',
  cloudForbidden: '无权访问该 WebDAV 目录，请检查账号权限。',
  cloud_invalid_url: '请输入有效的 WebDAV 服务器地址（http:// 或 https://）。',
  cloudInvalidUrl: '请输入有效的 WebDAV 服务器地址（http:// 或 https://）。',
  cloud_directory_unwritable: '该 WebDAV 目录不可写，请指定一个可写子目录（如 /home/Plip）。',
  cloudDirectoryUnwritable: '该 WebDAV 目录不可写，请指定一个可写子目录（如 /home/Plip）。',
  cloud_too_large: '书架数据过大，无法同步。',
  cloudTooLarge: '书架数据过大，无法同步。',
  cloud_authorization_failed: 'WebDAV 账号或密码错误，请检查后重试。',
  cloud_conflict: '书架正在更新，请稍后重试。',
  cloudConflict: '书架正在更新，请稍后重试。',
  cloud_sync_failed: '云盘同步失败，请重试。',
  cloudSyncFailed: '云盘同步失败，请重试。',
  cloud_not_configured: '云盘同步还没有设置好。',
  cloudNotConfigured: '云盘同步还没有设置好。',
  cloud_unavailable: '暂时连不上云盘，稍后会自动重试。',
  cloudInvalid: '云盘同步失败，请重试。',
  cloudFailed: '云盘同步失败，请重试。',
  cloudDatabase: '云盘同步失败，请重试。',
  cloudNotConnected: '尚未连接云盘。',
  cloudStorageUnavailable: '暂时无法访问系统钥匙串。',
  cloudUnknownProvider: '未知的云盘。',
};

export function CloudSyncSettings({
  cloudSync,
}: {
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
}) {
  const idPrefix = useId();
  const [draft] = useState<WebDavDraft>(readDraft);
  const [url, setUrl] = useState(draft.url);
  const [remotePath, setRemotePath] = useState(draft.remotePath);
  const [username, setUsername] = useState(draft.username);
  const [password, setPassword] = useState('');

  const busy = cloudSync.pending !== null;
  const cloudSyncing = cloudSync.pending === 'sync';
  const connected = cloudSync.connected !== null;
  let title: Message = '云同步';
  let detail = translate('连接 WebDAV 后即可同步公开书籍、原版 PDF、阅读进度、笔记和书签。');
  if (cloudSyncing) {
    detail = translate('正在同步书架…');
  } else if (cloudSync.connected === 'webdav') {
    title = 'WebDAV 同步';
    const syncText = cloudSync.lastSync
      ? translate('上次同步 {date}', {
        date: formatDate(new Date(cloudSync.lastSync), {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }),
      })
      : translate('同步公开书籍、原版 PDF、阅读进度、笔记和书签。');
    detail = cloudSync.account ? `${cloudSync.account} · ${syncText}` : syncText;
  }

  const statusError = cloudSync.error
    ? translate(cloudErrors[cloudSync.error] ?? '云盘同步失败，请重试。')
    : null;

  async function handleConnect(event: FormEvent) {
    event.preventDefault();
    if (busy || !url.trim()) return;
    const trimmedUrl = url.trim();
    const trimmedPath = remotePath.trim();
    const trimmedUser = username.trim();
    saveDraft({ url: trimmedUrl, remotePath: trimmedPath, username: trimmedUser });
    const ok = await cloudSync.connect({
      url: trimmedUrl,
      remotePath: trimmedPath || undefined,
      username: trimmedUser,
      password,
    });
    if (ok) setPassword('');
  }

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
            <button
              type="button"
              className="plip-settings-account-action plip-settings-sync-now"
              disabled={busy}
              onClick={() => void cloudSync.disconnect()}
            >
              {translate('断开连接')}
            </button>
          ) : cloudSync.available.webdav ? (
            <form onSubmit={(event) => void handleConnect(event)} className="mt-3 grid gap-2.5">
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
                  <label htmlFor={`${idPrefix}-url`}>{translate('服务器地址')}</label>
                  <input
                    id={`${idPrefix}-url`}
                    type="url"
                    required
                    value={url}
                    onChange={(event) => setUrl(event.currentTarget.value)}
                    placeholder="https://dav.example.com:5006"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={busy}
                    className="plip-settings-field"
                  />
                </div>
                <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
                  <label htmlFor={`${idPrefix}-path`}>{translate('同步目录')}</label>
                  <input
                    id={`${idPrefix}-path`}
                    type="text"
                    value={remotePath}
                    onChange={(event) => setRemotePath(event.currentTarget.value)}
                    placeholder="/home/Plip"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={busy}
                    className="plip-settings-field"
                  />
                </div>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
                  <label htmlFor={`${idPrefix}-user`}>{translate('用户名')}</label>
                  <input
                    id={`${idPrefix}-user`}
                    type="text"
                    value={username}
                    onChange={(event) => setUsername(event.currentTarget.value)}
                    autoComplete="username"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={busy}
                    className="plip-settings-field"
                  />
                </div>
                <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
                  <label htmlFor={`${idPrefix}-pass`}>{translate('密码')}</label>
                  <input
                    id={`${idPrefix}-pass`}
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.currentTarget.value)}
                    autoComplete="current-password"
                    disabled={busy}
                    className="plip-settings-field"
                  />
                </div>
              </div>
              <div className="flex items-center justify-end">
                <button
                  type="submit"
                  disabled={busy || !url.trim()}
                  className="plip-settings-action inline-flex h-8 min-h-8 items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] px-3.5 text-xs font-medium text-[var(--plip-accent)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
                >
                  {cloudSync.pending === 'webdav' ? translate('正在连接…') : translate('连接 WebDAV')}
                </button>
              </div>
            </form>
          ) : null}
        </section>
      </div>
      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status flex items-center gap-3 empty:hidden ${statusError ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {statusError ?? (busy && !cloudSyncing ? (
          <span>{translate('正在处理…')}</span>
        ) : null)}
      </div>
    </div>
  );
}
