import { memo, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { formatDate, translate, type Message } from '../../lib/i18n';
import { normalizeLooseUrlInput } from '../../lib/mobileKeyboardCurve';
import { triggerHaptic } from '../../lib/native/haptics';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { MotionPresence } from '../common/MotionPresence';
import { Switch } from '../common/Switch';
import { ChevronRight, Eye, EyeOff, RefreshCw } from '../icons/IconfontIcons';
import { LocalBackupSettings } from './LocalBackupSettings';

const WEBDAV_DRAFT_KEY = 'plip-webdav-draft-v1';

interface WebDavDraft {
  url: string;
  remotePath: string;
  username: string;
  password: string;
  bypassProxy: boolean;
}

function readDraft(): WebDavDraft {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(WEBDAV_DRAFT_KEY) ?? 'null') as Partial<WebDavDraft> | null;
    return {
      url: typeof parsed?.url === 'string' ? parsed.url : '',
      remotePath: typeof parsed?.remotePath === 'string' ? parsed.remotePath : '',
      username: typeof parsed?.username === 'string' ? parsed.username : '',
      password: typeof parsed?.password === 'string' ? parsed.password : '',
      bypassProxy: typeof parsed?.bypassProxy === 'boolean' ? parsed.bypassProxy : true,
    };
  } catch {
    return { url: '', remotePath: '', username: '', password: '', bypassProxy: true };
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
function formatCompactWebDavAccount(account: string): string {
  const trimmed = account.trim();
  if (!trimmed) return '';
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const withoutUser = withoutScheme.includes('@')
    ? withoutScheme.slice(withoutScheme.lastIndexOf('@') + 1)
    : withoutScheme;
  const hostPort = withoutUser.split('/')[0] ?? withoutUser;
  const host = hostPort.startsWith('[')
    ? hostPort.slice(1, hostPort.indexOf(']') > 0 ? hostPort.indexOf(']') : undefined)
    : hostPort.split(':')[0];
  return host || trimmed;
}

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
  cloud_private_host: '网页版无法连接局域网或本机 WebDAV 地址，请填写公网地址或使用客户端。',
  cloud_cors_blocked: '浏览器跨域拦截了 WebDAV 连接，请在服务器启用 CORS 或使用客户端。',
  cloud_tls_error: 'WebDAV 服务器 HTTPS 证书验证失败，请检查证书是否有效且完整。',
  cloudInvalid: '云盘同步失败，请重试。',
  cloudFailed: '云盘同步失败，请重试。',
  cloudDatabase: '云盘同步失败，请重试。',
  cloudNotConnected: '尚未连接云盘。',
  cloudStorageUnavailable: '暂时无法访问系统钥匙串。',
  cloudUnknownProvider: '未知的云盘。',
};

function formatWebDavSyncText(cloudSync: ReturnType<typeof useCloudLibrarySync>): string | null {
  if (cloudSync.connected !== 'webdav') return null;
  return cloudSync.lastSync
    ? translate('上次同步 {date}', {
        date: formatDate(new Date(cloudSync.lastSync), {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }),
      })
    : translate('尚未同步');
}

export const CloudSyncSettings = memo(function CloudSyncSettings({
  cloudSync,
  onToast,
  onLibraryRestored,
}: {
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
  onToast?: (message: string) => void;
  onLibraryRestored?: () => void;
}) {
  const [webdavOpen, setWebdavOpen] = useState(false);
  const busy = cloudSync.pending !== null;
  const cloudSyncing = cloudSync.pending === 'sync';
  const connected = cloudSync.connected !== null;
  const canConfigureWebdav = !connected && cloudSync.available.webdav;
  const title: Message = cloudSync.connected === 'webdav' ? 'WebDAV 同步' : '云同步';
  const syncText = formatWebDavSyncText(cloudSync);
  const statusError = cloudSync.error
    ? translate(cloudErrors[cloudSync.error] ?? '云盘同步失败，请重试。')
    : null;

  useEffect(() => {
    if (connected) setWebdavOpen(false);
  }, [connected]);

  return (
    <div className="plip-settings-account">
      <section aria-labelledby="profile-cloud-title" className="plip-settings-card py-2">
        <div className="flex flex-col gap-1.5">
          {connected ? (
            <div className="grid grid-cols-1 min-w-0 gap-1 py-1">
              <div className="flex min-h-7 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-[var(--plip-settings-column-gap)]">
                  <RefreshCw
                    aria-hidden="true"
                    className={`plip-settings-row-icon shrink-0 ${cloudSyncing ? 'motion-safe:animate-spin' : ''}`}
                  />
                  <h2 id="profile-cloud-title" className="plip-settings-row-label min-w-0 truncate">
                    {translate(title)}
                  </h2>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void cloudSync.sync()}
                    data-variant="soft"
                    data-size="sm"
                    className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
                  >
                    {translate('立即同步')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void cloudSync.disconnect()}
                    data-variant="secondary"
                    data-size="sm"
                    className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap enabled:hover:bg-[var(--plip-danger-soft)] enabled:hover:text-[var(--plip-danger)] enabled:hover:shadow-none"
                  >
                    {translate('断开')}
                  </button>
                </div>
              </div>

              <div
                id="profile-cloud-detail"
                aria-live="polite"
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))] text-xs text-[var(--plip-ink-muted)]"
              >
                <span
                  className="plip-set-dot min-w-0 text-[var(--plip-ink-soft)]"
                  data-state={cloudSyncing ? 'busy' : undefined}
                >
                  <span className="truncate" title={cloudSync.account ?? undefined}>
                    {cloudSyncing
                      ? translate('正在同步书架…')
                      : (cloudSync.account ? formatCompactWebDavAccount(cloudSync.account) : translate('WebDAV 同步'))}
                  </span>
                </span>
                {!cloudSyncing && syncText && (
                  <>
                    <span aria-hidden="true" className="shrink-0 opacity-45">·</span>
                    <span className="shrink-0 tabular-nums text-[var(--plip-ink-muted)]">{syncText}</span>
                  </>
                )}
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={!canConfigureWebdav}
              onClick={() => {
                triggerHaptic('selection');
                setWebdavOpen(true);
              }}
              className="flex min-h-9 w-full items-center gap-[var(--plip-settings-column-gap)] py-1 text-left transition-opacity enabled:cursor-pointer active:opacity-70 disabled:opacity-60"
            >
              <RefreshCw aria-hidden="true" className="plip-settings-row-icon shrink-0" />
              <span id="profile-cloud-title" className="plip-settings-row-label min-w-0 flex-1 truncate">
                {translate(title)}
              </span>
              {canConfigureWebdav && (
                <ChevronRight className="size-4 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
              )}
            </button>
          )}

          <LocalBackupSettings
            embedded
            onToast={onToast}
            onLibraryRestored={onLibraryRestored}
          />
        </div>
      </section>

      <div
        role="status"
        className={`plip-settings-account-meta plip-settings-account-status flex items-center gap-3 empty:hidden ${statusError ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink-soft)]'}`}
      >
        {statusError ?? (busy && !cloudSyncing ? (
          <span>{translate('正在处理…')}</span>
        ) : null)}
      </div>

      <MotionPresence>
        {webdavOpen && !connected && (
          <WebDavSyncDrawer
            cloudSync={cloudSync}
            onClose={() => setWebdavOpen(false)}
          />
        )}
      </MotionPresence>
    </div>
  );
});

/**
 * Responsive bottom-sheet (mobile) / side drawer (desktop) for signing in to WebDAV sync.
 */
const WebDavSyncDrawer = memo(function WebDavSyncDrawer({
  cloudSync,
  onClose,
}: {
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
  onClose: () => void;
}) {
  const idPrefix = useId();
  const [draft] = useState<WebDavDraft>(readDraft);
  const [url, setUrl] = useState(draft.url);
  const [remotePath, setRemotePath] = useState(draft.remotePath);
  const [username, setUsername] = useState(draft.username);
  const [password, setPassword] = useState(draft.password);
  const [showPassword, setShowPassword] = useState(false);
  const [bypassProxy, setBypassProxy] = useState(draft.bypassProxy);
  const didMountRef = useRef(false);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    saveDraft({
      url: url.trim(),
      remotePath: remotePath.trim(),
      username: username.trim(),
      password,
      bypassProxy,
    });
  }, [url, remotePath, username, password, bypassProxy]);

  const busy = cloudSync.pending !== null;
  const closeHandler = busy ? undefined : onClose;
  const statusError = cloudSync.error
    ? translate(cloudErrors[cloudSync.error] ?? '云盘同步失败，请重试。')
    : null;

  async function handleConnect(event: FormEvent) {
    event.preventDefault();
    if (busy || !url.trim()) return;
    const trimmedUrl = normalizeLooseUrlInput(url);
    if (trimmedUrl !== url) setUrl(trimmedUrl);
    const trimmedPath = remotePath.trim();
    const trimmedUser = username.trim();
    saveDraft({ url: trimmedUrl, remotePath: trimmedPath, username: trimmedUser, password, bypassProxy });
    const ok = await cloudSync.connect({
      url: trimmedUrl,
      remotePath: trimmedPath || undefined,
      username: trimmedUser,
      password,
      bypassProxy,
    });
    if (ok) {
      onClose();
    }
  }

  return (
    <Drawer
      label={translate('WebDAV 同步')}
      placement="responsive"
      width="sm:max-w-[380px]"
      onClose={closeHandler}
    >
      <DrawerHeader
        icon={<RefreshCw className="size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />}
        title={translate('WebDAV 同步')}
        onClose={closeHandler}
      />
      <div
        data-keyboard-scroll=""
        className="plip-drawer-scroll-body min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--plip-surface)] px-5 pt-3 pb-[max(1.25rem,calc(var(--plip-safe-bottom)+0.75rem))] sm:pb-5"
      >
        <form
          aria-label={translate('WebDAV 同步')}
          onSubmit={(event) => void handleConnect(event)}
          className="space-y-3.5"
        >
          {statusError && (
            <p
              role="alert"
              className="rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--plip-danger)]"
            >
              {statusError}
            </p>
          )}

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-url`} className="block text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)]">
              {translate('服务器地址')}
            </label>
            <input
              id={`${idPrefix}-url`}
              type="url"
              inputMode="url"
              enterKeyHint="next"
              required
              value={url}
              onChange={(event) => setUrl(event.currentTarget.value)}
              onBlur={(event) => {
                const normalized = normalizeLooseUrlInput(event.currentTarget.value);
                if (normalized && normalized !== event.currentTarget.value) setUrl(normalized);
              }}
              placeholder="https://dav.example.com:5006"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              disabled={busy}
              className="plip-settings-field"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-path`} className="block text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)]">
              {translate('同步目录')}
            </label>
            <input
              id={`${idPrefix}-path`}
              type="text"
              enterKeyHint="next"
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

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-user`} className="block text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)]">
              {translate('用户名')}
            </label>
            <input
              id={`${idPrefix}-user`}
              type="text"
              enterKeyHint="next"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
              placeholder={translate('可选')}
              autoComplete="username"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              disabled={busy}
              className="plip-settings-field"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-pass`} className="block text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)]">
              {translate('密码')}
            </label>
            <div className="plip-settings-secret">
              <input
                id={`${idPrefix}-pass`}
                type={showPassword ? 'text' : 'password'}
                enterKeyHint="done"
                value={password}
                onChange={(event) => setPassword(event.currentTarget.value)}
                placeholder="••••••••"
                autoComplete="current-password"
                disabled={busy}
                className="plip-settings-field"
              />
              <button
                type="button"
                disabled={busy}
                aria-label={showPassword ? translate('隐藏') : translate('显示')}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
              </button>
            </div>
          </div>

          {cloudSync.native && (
            <label className="plip-set-row cursor-pointer select-none pt-0.5" data-nowrap="true">
              <span className="text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)]">{translate('直连服务器（绕过代理）')}</span>
              <Switch
                checked={bypassProxy}
                disabled={busy}
                onCheckedChange={setBypassProxy}
              />
            </label>
          )}

          <div className="pt-1">
            <button
              type="submit"
              data-variant="primary"
              data-size="md"
              disabled={busy || !url.trim()}
              className="plip-btn plip-press-control plip-nav-hit relative w-full"
            >
              {cloudSync.pending === 'webdav' ? translate('正在连接…') : translate('连接')}
            </button>
          </div>
        </form>
      </div>
    </Drawer>
  );
});
