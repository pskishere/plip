import { useCallback, useEffect, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  normalizeSourceError,
  resolvePluginDisplayName,
  resolvePluginText,
} from '../../core/plugins/sourceProtocol';
import { hasMacOverlayTitlebar, isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  clearPluginAuthCookies,
  clearPluginSession,
  getNativePluginRuntime,
  hasPluginAuthCookies,
  importPluginBrowserCookies,
  openMacosPrivacySettings,
  openPluginWebviewLogin,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Drawer, DrawerCloseButton } from '../common/Drawer';
import { Check, ExternalLink, Loader2, RotateCcw } from '../icons/IconfontIcons';

const fieldClassName =
  'mt-1 block h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-sm text-[var(--plip-ink)] transition focus:bg-[var(--plip-surface-hover)] focus:outline-none pointer-fine:h-8';

export function PluginAuthDrawer({
  plugin,
  site,
  onAuthChanged,
  onClose,
}: {
  plugin: InstalledPluginInfo;
  site?: string;
  onAuthChanged?: (signedIn: boolean) => void;
  onClose: () => void;
}) {
  const locale = useLocale();
  const { manifest } = plugin;
  const auth = manifest.auth;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const isMobileRuntime = isIosRuntime() || isAndroidRuntime();
  const isMacDesktop = hasMacOverlayTitlebar();

  const [checking, setChecking] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [accountLabel, setAccountLabel] = useState<string | undefined>();
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'login' | 'browser' | 'logout' | null>(null);
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const [browserPermissionDenied, setBrowserPermissionDenied] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  const refreshStatus = useCallback(async () => {
    setChecking(true);
    try {
      const hasCookies = await hasPluginAuthCookies(manifest.id).catch(() => false);
      if (auth?.type === 'form') {
        let nextSignedIn = false;
        let nextLabel: string | undefined;
        try {
          const account = await getNativePluginRuntime().getPluginAccount(manifest.id);
          nextSignedIn = Boolean(account?.signedIn);
          nextLabel = account && 'label' in account ? account.label : undefined;
        } catch {
          nextSignedIn = hasCookies;
        }
        setSignedIn(nextSignedIn);
        setAccountLabel(nextLabel);
      } else {
        setSignedIn(hasCookies);
        setAccountLabel(undefined);
      }
    } finally {
      setChecking(false);
    }
  }, [auth?.type, manifest.id]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleFormLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (auth?.type !== 'form' || busy !== null) return;
    setBusy('login');
    setError('');
    setNotice('');
    try {
      const result = await getNativePluginRuntime().loginPlugin(manifest.id, formValues);
      if (!result?.signedIn) {
        setSignedIn(false);
        setAccountLabel(undefined);
        setError(translate('账号或密码不正确，请检查后重试。'));
        return;
      }
      setTripped(false);
      setSignedIn(true);
      setAccountLabel(result.label);
      setFormValues({});
      onAuthChanged?.(true);
      onClose();
    } catch (err) {
      const raw = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      const isTripped = raw === 'plugin_tripped' || getNativePluginRuntime().getHealth(manifest.id) === 'tripped';
      setTripped(isTripped);
      if (isTripped) {
        setError(translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。'));
      } else {
        const code = normalizeSourceError(err);
        setError(
          code === 'auth_required'
            ? translate('账号或密码不正确，请检查后重试。')
            : translate('登录未能完成，请检查网络或账号后重试。'),
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const handleWebviewLogin = async () => {
    if (auth?.type !== 'webview-cookies' || busy !== null) return;
    setBusy('login');
    setError('');
    setNotice('');
    setBrowserPermissionDenied(false);
    try {
      const ok = await openPluginWebviewLogin(manifest.id);
      if (ok) {
        setSignedIn(true);
        setNotice(translate('已通过内嵌窗口完成登录并加密保存 Cookie。'));
        onAuthChanged?.(true);
      } else {
        setNotice(translate('登录窗口已关闭，尚未检测到登录状态。'));
      }
      await refreshStatus();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(
        code === 'webview_login_desktop_only'
          ? translate('桌面端才支持应用内 WebView 登录窗口。')
          : code === 'signed_in_cookies_missing'
            ? translate('登录窗口已关闭，尚未检测到登录状态。')
            : translate('登录未能完成，请重试。'),
      );
    } finally {
      setBusy(null);
    }
  };

  const handleBrowserCookieImport = async () => {
    if (auth?.type !== 'webview-cookies' || !auth.allowBrowserCookieImport || busy !== null) return;
    setBusy('browser');
    setError('');
    setNotice('');
    setBrowserPermissionDenied(false);
    try {
      const browser = await importPluginBrowserCookies(manifest.id);
      setSignedIn(true);
      setNotice(translate('已从 {browser} 导入登录 Cookie。', { browser }));
      onAuthChanged?.(true);
      await refreshStatus();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (code === 'browser_permission_denied') {
        setBrowserPermissionDenied(true);
        setError(translate('系统未允许读取浏览器数据。请先在系统设置中开启完全磁盘访问权限，或直接使用应用内登录。'));
      } else if (code === 'browser_running') {
        setError(translate('请先关闭浏览器窗口后再重试，或直接使用应用内登录。'));
      } else if (code === 'browser_locked') {
        setError(translate('无法读取浏览器登录信息，请先在系统弹窗中允许访问，或直接使用应用内登录。'));
      } else if (code === 'browser_session_not_found') {
        setError(translate('未在本地浏览器中检测到已登录账号，请先在浏览器中登录。'));
      } else if (code === 'browser_cookie_import_desktop_only') {
        setError(translate('桌面端才支持从本地浏览器导入登录。'));
      } else {
        setError(translate('未能读取浏览器登录状态，请重试。'));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleLogout = async () => {
    if (busy !== null) return;
    setBusy('logout');
    setError('');
    setNotice('');
    setBrowserPermissionDenied(false);
    try {
      if (auth?.type === 'form') {
        await getNativePluginRuntime().logoutPlugin(manifest.id).catch(() => {});
      }
      const results = await Promise.allSettled([
        clearPluginSession(manifest.id),
        clearPluginAuthCookies(manifest.id),
      ]);
      const failed = results.find((res): res is PromiseRejectedResult => res.status === 'rejected');
      if (failed) {
        throw failed.reason;
      }
      setSignedIn(false);
      setAccountLabel(undefined);
      setNotice(translate('已退出登录并清除本地 Cookie。'));
      onAuthChanged?.(false);
    } catch {
      setError(translate('退出登录失败。'));
    } finally {
      setBusy(null);
    }
  };

  const title = translate('登录 {name}', { name: displayName });
  const closeHandler = busy !== null ? undefined : onClose;

  return (
    <Drawer label={title} width="sm:max-w-[20rem]" onClose={closeHandler}>
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-2">
        <h2 className="text-[15px] font-semibold text-[var(--plip-ink)]">{title}</h2>
        <DrawerCloseButton onClose={closeHandler} />
      </div>

      <div data-keyboard-scroll="" className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pt-1 pb-4">
        {!checking && signedIn && (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--plip-surface-muted)]/70 px-3 py-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--plip-ink)]">
              <Check className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
              <span className="truncate">
                {accountLabel
                  ? translate('已登录：{label}', { label: accountLabel })
                  : translate('已登录')}
              </span>
            </span>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleLogout()}
              className="shrink-0 cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--plip-danger)] transition hover:bg-[var(--plip-danger-soft)] disabled:opacity-50"
            >
              {busy === 'logout' ? translate('退出中…') : translate('退出登录')}
            </button>
          </div>
        )}

        {(error || tripped) && (
          <div role="alert" className="space-y-2 text-xs text-[var(--plip-danger)]">
            <p className="leading-relaxed">{error || translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。')}</p>
            {browserPermissionDenied && isMacDesktop && (
              <button
                type="button"
                onClick={() => void openMacosPrivacySettings().catch(() => {})}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)]"
              >
                <span>{translate('打开系统设置')}</span>
              </button>
            )}
            {tripped && (
              <button
                type="button"
                onClick={() => {
                  getNativePluginRuntime().resetHealth(manifest.id);
                  setTripped(false);
                  setError('');
                }}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink)]"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>{translate('重置插件状态')}</span>
              </button>
            )}
          </div>
        )}

        {notice && (
          <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
            {notice}
          </p>
        )}

        {auth?.type === 'form' ? (
          <form onSubmit={(event) => void handleFormLogin(event)} className="w-full space-y-3">
            {site && (
              <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                {translate('站点：{site}', { site })}
              </p>
            )}
            {(auth.fields ?? []).map((field, index) => {
              const label = resolvePluginText(field.name, locale, manifest.locales) !== field.name
                ? resolvePluginText(field.name, locale, manifest.locales)
                : field.label;
              return (
                <label key={field.name} className="block text-xs font-medium text-[var(--plip-ink-soft)]">
                  {label}
                  <input
                    type={field.type}
                    required
                    disabled={busy !== null}
                    data-drawer-autofocus={index === 0 || undefined}
                    autoComplete={field.type === 'password' ? 'current-password' : field.type === 'email' ? 'username' : 'off'}
                    value={formValues[field.name] ?? ''}
                    onChange={(event) =>
                      setFormValues((prev) => ({ ...prev, [field.name]: event.target.value }))
                    }
                    className={fieldClassName}
                  />
                </label>
              );
            })}
            <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 pt-0.5">
              <button
                type="submit"
                disabled={busy !== null}
                className="ms-auto inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60 pointer-fine:min-h-8"
              >
                {busy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'login' ? translate('登录中…') : translate('登录')}</span>
              </button>
            </div>
          </form>
        ) : auth?.type === 'webview-cookies' ? (
          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleWebviewLogin()}
              className="inline-flex min-h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3.5 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60 pointer-fine:min-h-8"
            >
              {busy === 'login'
                ? <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                : <ExternalLink className="size-3.5" aria-hidden="true" />}
              <span>{busy === 'login' ? translate('等待登录完成…') : translate('应用内登录')}</span>
            </button>
            {!isMobileRuntime && auth.allowBrowserCookieImport && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleBrowserCookieImport()}
                className="inline-flex min-h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-60 pointer-fine:min-h-8"
              >
                {busy === 'browser' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'browser' ? translate('正在读取浏览器…') : translate('从浏览器同步登录')}</span>
              </button>
            )}
          </div>
        ) : (
          <p className="text-xs text-[var(--plip-ink-muted)]">
            {translate('此插件暂不需要登录账号。')}
          </p>
        )}
      </div>
    </Drawer>
  );
}
