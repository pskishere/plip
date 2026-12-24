import { useCallback, useEffect, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  normalizeSourceError,
  resolvePluginDisplayName,
  resolvePluginText,
} from '../../core/plugins/sourceProtocol';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  clearPluginAuthCookies,
  clearPluginSession,
  getNativePluginRuntime,
  hasPluginAuthCookies,
  importPluginBrowserCookies,
  importPluginCookiesText,
  openPluginWebviewLogin,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { Check, ExternalLink, Loader2, RotateCcw, Trash2, Upload, UserRound } from '../icons/IconfontIcons';

export function PluginAuthDrawer({
  plugin,
  onAuthChanged,
  onClose,
}: {
  plugin: InstalledPluginInfo;
  onAuthChanged?: (signedIn: boolean) => void;
  onClose: () => void;
}) {
  const locale = useLocale();
  const { manifest } = plugin;
  const auth = manifest.auth;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const isMobileRuntime = isIosRuntime() || isAndroidRuntime();

  const [checking, setChecking] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [accountLabel, setAccountLabel] = useState<string | undefined>();
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'login' | 'browser' | 'cookies' | 'logout' | null>(null);
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const cookiesInputRef = useRef<HTMLInputElement>(null);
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
          // Only fall back to vault cookie presence when the plugin does not expose account().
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
      setNotice(translate('已登录并加密保存会话。'));
      onAuthChanged?.(true);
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
            : translate('登录失败：{code}', { code }),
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
    try {
      const ok = await openPluginWebviewLogin(manifest.id);
      if (ok) {
        setSignedIn(true);
        setNotice(translate('已通过内嵌窗口完成登录并加密保存 Cookie。'));
        onAuthChanged?.(true);
      } else {
        setNotice(translate('登录窗口已关闭，未检测到有效登录态。'));
      }
      await refreshStatus();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(
        code === 'webview_login_desktop_only'
          ? translate('桌面端才支持应用内 WebView 登录窗口。')
          : code === 'signed_in_cookies_missing'
            ? translate('登录窗口已关闭，未检测到有效登录态。')
            : translate('登录失败：{code}', { code: code || 'unknown' }),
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
    try {
      const browser = await importPluginBrowserCookies(manifest.id);
      setSignedIn(true);
      setNotice(translate('已从 {browser} 导入登录 Cookie。', { browser }));
      onAuthChanged?.(true);
      await refreshStatus();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (code === 'browser_session_not_found') {
        setError(translate('未在本地浏览器中检测到已登录会话。'));
      } else if (code === 'browser_cookie_import_desktop_only') {
        setError(translate('桌面端才支持从本地浏览器导入登录。'));
      } else if (code === 'browser_cookie_import_disallowed') {
        setError(translate('该插件未允许导入浏览器或 cookies.txt 登录态。'));
      } else {
        setError(translate('登录失败：{code}', { code: code || 'unknown' }));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleCookiesFilePicked = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy !== null) return;
    if (file.size === 0 || file.size > 2 * 1024 * 1024) {
      setError(translate('cookies.txt 文件需在 2 MB 以内。'));
      return;
    }
    setBusy('cookies');
    setError('');
    setNotice('');
    try {
      const text = await file.text();
      const ok = await importPluginCookiesText(manifest.id, text);
      if (ok) {
        setSignedIn(true);
        setNotice(translate('已导入 cookies.txt 并加密保存。'));
        onAuthChanged?.(true);
      } else {
        setError(translate('未在 cookies.txt 中检测到有效的已登录 Cookie。'));
      }
      await refreshStatus();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(
        code === 'browser_cookie_import_disallowed'
          ? translate('该插件未允许导入浏览器或 cookies.txt 登录态。')
          : translate('登录失败：{code}', { code: code || 'unknown' }),
      );
    } finally {
      setBusy(null);
    }
  };

  const handleLogout = async () => {
    if (busy !== null) return;
    setBusy('logout');
    setError('');
    setNotice('');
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

  return (
    <Drawer label={displayName} width="sm:max-w-md" onClose={onClose}>
      <DrawerHeader
        title={`${displayName} · ${translate('账号')}`}
        icon={<UserRound className="size-4 text-[var(--plip-accent)]" />}
        onClose={onClose}
      />

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 text-xs">
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--plip-ink)]">
              {checking ? (
                <span>{translate('正在加载…')}</span>
              ) : signedIn ? (
                <>
                  <Check className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
                  <span>
                    {accountLabel
                      ? translate('已登录：{label}', { label: accountLabel })
                      : translate('已登录')}
                  </span>
                </>
              ) : (
                <span className="text-[var(--plip-ink-soft)]">{translate('未登录')}</span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--plip-ink-muted)]">
              {translate('登录 Cookie 由宿主 AES-256-GCM 加密保管，插件脚本无法读取明文。')}
            </p>
          </div>
          {signedIn && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleLogout()}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium text-[var(--plip-danger)] hover:bg-[var(--plip-danger-soft)] disabled:opacity-50"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              <span>{busy === 'logout' ? translate('退出中…') : translate('退出登录')}</span>
            </button>
          )}
        </div>

        {(error || tripped) && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--plip-danger)]">
            <span>{error || translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。')}</span>
            {tripped && (
              <button
                type="button"
                onClick={() => {
                  getNativePluginRuntime().resetHealth(manifest.id);
                  setTripped(false);
                  setError('');
                }}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink)]"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>{translate('重置插件状态')}</span>
              </button>
            )}
          </div>
        )}
        {notice && (
          <p role="status" className="rounded-xl bg-[var(--plip-accent-soft)]/60 px-3 py-2 text-[11.5px] text-[var(--plip-accent)]">
            {notice}
          </p>
        )}

        {auth?.type === 'form' ? (
          <form onSubmit={(event) => void handleFormLogin(event)} className="space-y-2.5">
            {(auth.fields ?? []).map((field) => {
              const label = resolvePluginText(field.name, locale, manifest.locales) !== field.name
                ? resolvePluginText(field.name, locale, manifest.locales)
                : field.label;
              return (
                <label key={field.name} className="block space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--plip-ink-soft)]">{label}</span>
                  <input
                    type={field.type}
                    required
                    autoComplete={field.type === 'password' ? 'current-password' : field.type === 'email' ? 'email' : 'off'}
                    value={formValues[field.name] ?? ''}
                    onChange={(event) =>
                      setFormValues((prev) => ({ ...prev, [field.name]: event.target.value }))
                    }
                    className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-3 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)]"
                  />
                </label>
              );
            })}
            <button
              type="submit"
              disabled={busy !== null}
              className="inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
              <span>{busy === 'login' ? translate('登录中…') : translate('登录')}</span>
            </button>
          </form>
        ) : auth?.type === 'webview-cookies' ? (
          <div className="space-y-2.5 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/20 p-3">
            <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('允许收集 Cookie 的域名：{list}', { list: (auth.cookieDomains ?? []).join(', ') })}
            </p>
            {isMobileRuntime
              && !(auth.cookieDomains ?? []).some((domain) => domain.trim().replace(/^\./, '').toLowerCase() === 'youtube.com') ? (
              <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {auth.allowBrowserCookieImport
                  ? translate('手机端请通过导入 cookies.txt 写入加密登录态。')
                  : translate('该插件未开启 Cookie 导入，手机端暂不支持登录，请在桌面端完成登录。')}
              </p>
            ) : (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleWebviewLogin()}
                className="inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {busy === 'login'
                  ? <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  : <ExternalLink className="size-3.5" aria-hidden="true" />}
                <span>{busy === 'login' ? translate('等待登录完成…') : translate('打开应用内登录窗口')}</span>
              </button>
            )}
            {auth.allowBrowserCookieImport && (
              <div className={isMobileRuntime ? 'pt-1' : 'grid gap-2 pt-1 sm:grid-cols-2'}>
                {!isMobileRuntime && auth.allowBrowserCookieImport && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleBrowserCookieImport()}
                    className="inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-[11.5px] font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
                  >
                    {busy === 'browser' && <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />}
                    <span>{busy === 'browser' ? translate('正在读取浏览器…') : translate('从本地浏览器导入')}</span>
                  </button>
                )}
                <input
                  ref={cookiesInputRef}
                  type="file"
                  accept=".txt,text/plain"
                  className="hidden"
                  onChange={(event) => void handleCookiesFilePicked(event)}
                />
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => cookiesInputRef.current?.click()}
                  className={`inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-[11.5px] font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-50 ${isMobileRuntime ? 'w-full' : ''}`}
                >
                  <Upload className="size-3" aria-hidden="true" />
                  <span>{translate('导入 cookies.txt')}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <p className="text-[11.5px] text-[var(--plip-ink-muted)]">
            {translate('该插件未配置可用的登录方式。')}
          </p>
        )}
      </div>
    </Drawer>
  );
}
