import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  normalizeSourceError,
  resolvePluginDisplayName,
  resolvePluginText,
} from '../../core/plugins/sourceProtocol';
import { hasMacOverlayTitlebar, isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  clearPluginAuthCookies,
  clearPluginFormCredentials,
  clearPluginSession,
  getNativePluginRuntime,
  hasPluginAuthCookies,
  importPluginBrowserCookies,
  loadPluginFormCredentials,
  openMacosPrivacySettings,
  openPluginWebviewLogin,
  savePluginFormCredentials,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Checkbox } from '../common/Checkbox';
import { Drawer, DrawerHeader } from '../common/Drawer';
import {
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  RotateCcw,
  X,
} from '../icons/IconfontIcons';

export interface PluginAuthSession {
  signedIn: boolean;
  label?: string;
}

export interface PluginAuthProps {
  plugin: InstalledPluginInfo;
  site?: string;
  initialSession?: PluginAuthSession;
  promptReason?: string;
  nativeMobileBack?: boolean;
  onAuthChanged?: (signedIn: boolean, label?: string) => void;
  onClose: () => void;
}

function usePluginAuthController({
  plugin,
  initialSession,
  onAuthChanged,
  onClose,
}: Pick<PluginAuthProps, 'plugin' | 'initialSession' | 'onAuthChanged' | 'onClose'>) {
  const { manifest } = plugin;
  const auth = manifest.auth;
  const hasInitialSession = initialSession !== undefined;

  const [checking, setChecking] = useState(!hasInitialSession);
  const [signedIn, setSignedIn] = useState(Boolean(initialSession?.signedIn));
  const [accountLabel, setAccountLabel] = useState<string | undefined>(initialSession?.label);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [rememberCredentials, setRememberCredentials] = useState(true);
  const [hasSavedCredentials, setHasSavedCredentials] = useState(false);
  const [visiblePasswords, setVisiblePasswords] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<'login' | 'browser' | 'logout' | 'forget' | null>(null);
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const [browserPermissionDenied, setBrowserPermissionDenied] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const mountedRef = useRef(true);
  const statusSeqRef = useRef(0);
  const savedCredentialsRef = useRef<Record<string, string> | null>(null);
  const userEditedFormRef = useRef(false);
  const switchingAccountRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      statusSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (auth?.type !== 'form') return;
    let cancelled = false;
    void loadPluginFormCredentials(manifest.id)
      .then((saved) => {
        if (cancelled || !mountedRef.current) return;
        if (saved && Object.keys(saved).length > 0) {
          savedCredentialsRef.current = saved;
          setHasSavedCredentials(true);
          setRememberCredentials(true);
          if (!userEditedFormRef.current && !switchingAccountRef.current) {
            setFormValues(saved);
          }
        } else {
          savedCredentialsRef.current = null;
          setHasSavedCredentials(false);
        }
      })
      .catch(() => {
        // Ignore credential vault read errors; user can still enter credentials manually.
      });
    return () => {
      cancelled = true;
    };
  }, [auth?.type, manifest.id]);

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  const refreshStatus = useCallback(
    async (silent = false) => {
      const seq = ++statusSeqRef.current;
      if (!silent) setChecking(true);
      try {
        const hasCookies = await hasPluginAuthCookies(manifest.id).catch(() => false);
        if (!mountedRef.current || statusSeqRef.current !== seq) return;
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
          if (!mountedRef.current || statusSeqRef.current !== seq) return;
          setSignedIn(nextSignedIn);
          setAccountLabel(nextLabel);
          if (!nextSignedIn) {
            switchingAccountRef.current = false;
            setSwitchingAccount(false);
          }
        } else {
          setSignedIn(hasCookies);
          setAccountLabel(undefined);
          if (!hasCookies) {
            switchingAccountRef.current = false;
            setSwitchingAccount(false);
          }
        }
      } finally {
        if (mountedRef.current && statusSeqRef.current === seq) setChecking(false);
      }
    },
    [auth?.type, manifest.id],
  );

  useEffect(() => {
    void refreshStatus(hasInitialSession);
  }, [hasInitialSession, refreshStatus]);

  const beginSwitchAccount = useCallback(() => {
    switchingAccountRef.current = true;
    userEditedFormRef.current = false;
    setError('');
    setNotice('');
    setFormValues({});
    setVisiblePasswords({});
    setRememberCredentials(true);
    setSwitchingAccount(true);
  }, []);

  const cancelSwitchAccount = useCallback(() => {
    switchingAccountRef.current = false;
    userEditedFormRef.current = false;
    setError('');
    setFormValues(savedCredentialsRef.current ?? {});
    setVisiblePasswords({});
    setSwitchingAccount(false);
  }, []);

  const updateFormField = useCallback((fieldName: string, nextValue: string) => {
    userEditedFormRef.current = true;
    setFormValues((prev) => ({ ...prev, [fieldName]: nextValue }));
  }, []);

  const handleForgetSavedCredentials = async () => {
    if (busy !== null) return;
    setBusy('forget');
    setError('');
    setNotice('');
    try {
      await clearPluginFormCredentials(manifest.id);
      if (!mountedRef.current) return;
      savedCredentialsRef.current = null;
      userEditedFormRef.current = false;
      setHasSavedCredentials(false);
      setRememberCredentials(false);
      setFormValues({});
      setVisiblePasswords({});
      setNotice(translate('已清除保存的账号和密码。'));
    } catch {
      if (mountedRef.current) setError(translate('退出登录失败。'));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleFormLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (auth?.type !== 'form' || busy !== null) return;
    statusSeqRef.current += 1;
    const submittedValues = { ...formValues };
    const shouldRemember = rememberCredentials;
    setBusy('login');
    setError('');
    setNotice('');
    try {
      const result = await getNativePluginRuntime().loginPlugin(manifest.id, submittedValues);
      if (!mountedRef.current) return;
      if (!result?.signedIn) {
        setError(translate('账号或密码不正确，请检查后重试。'));
        return;
      }
      if (shouldRemember) {
        await savePluginFormCredentials(manifest.id, submittedValues)
          .then(() => {
            if (!mountedRef.current) return;
            savedCredentialsRef.current = submittedValues;
            setHasSavedCredentials(true);
          })
          .catch(() => {});
      } else {
        await clearPluginFormCredentials(manifest.id)
          .then(() => {
            if (!mountedRef.current) return;
            savedCredentialsRef.current = null;
            setHasSavedCredentials(false);
          })
          .catch(() => {});
      }
      if (!mountedRef.current) return;
      setTripped(false);
      setSignedIn(true);
      setAccountLabel(result.label);
      switchingAccountRef.current = false;
      userEditedFormRef.current = false;
      setSwitchingAccount(false);
      setFormValues(shouldRemember ? submittedValues : {});
      setVisiblePasswords({});
      onAuthChanged?.(true, result.label);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleWebviewLogin = async () => {
    if (auth?.type !== 'webview-cookies' || busy !== null) return;
    statusSeqRef.current += 1;
    setBusy('login');
    setError('');
    setNotice('');
    setBrowserPermissionDenied(false);
    try {
      const ok = await openPluginWebviewLogin(manifest.id);
      if (!mountedRef.current) return;
      if (ok) {
        setSignedIn(true);
        switchingAccountRef.current = false;
        setSwitchingAccount(false);
        setNotice(translate('登录成功。'));
        onAuthChanged?.(true);
      } else {
        setNotice(translate('登录窗口已关闭，尚未检测到登录状态。'));
      }
      await refreshStatus(true);
    } catch (err) {
      if (!mountedRef.current) return;
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(
        code === 'webview_login_desktop_only'
          ? translate('应用内登录窗口目前仅支持电脑端。')
          : code === 'signed_in_cookies_missing'
            ? translate('登录窗口已关闭，尚未检测到登录状态。')
            : translate('登录未能完成，请重试。'),
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleBrowserCookieImport = async () => {
    if (auth?.type !== 'webview-cookies' || !auth.allowBrowserCookieImport || busy !== null) return;
    statusSeqRef.current += 1;
    setBusy('browser');
    setError('');
    setNotice('');
    setBrowserPermissionDenied(false);
    try {
      const browser = await importPluginBrowserCookies(manifest.id);
      if (!mountedRef.current) return;
      setSignedIn(true);
      switchingAccountRef.current = false;
      setSwitchingAccount(false);
      setNotice(translate('已从 {browser} 同步登录状态。', { browser }));
      onAuthChanged?.(true);
      await refreshStatus(true);
    } catch (err) {
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleLogout = async () => {
    if (busy !== null) return;
    statusSeqRef.current += 1;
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
      if (!mountedRef.current) return;
      setSignedIn(false);
      setAccountLabel(undefined);
      switchingAccountRef.current = false;
      userEditedFormRef.current = false;
      setSwitchingAccount(false);
      setFormValues(savedCredentialsRef.current ?? {});
      setVisiblePasswords({});
      setNotice(translate('已退出登录。'));
      onAuthChanged?.(false);
    } catch {
      if (mountedRef.current) setError(translate('退出登录失败。'));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  return {
    auth,
    checking,
    signedIn,
    accountLabel,
    switchingAccount,
    beginSwitchAccount,
    cancelSwitchAccount,
    formValues,
    updateFormField,
    rememberCredentials,
    setRememberCredentials,
    hasSavedCredentials,
    handleForgetSavedCredentials,
    visiblePasswords,
    setVisiblePasswords,
    busy,
    tripped,
    setTripped,
    browserPermissionDenied,
    error,
    setError,
    notice,
    handleFormLogin,
    handleWebviewLogin,
    handleBrowserCookieImport,
    handleLogout,
  };
}

function PluginAuthBody({
  plugin,
  site,
  promptReason,
  variant,
  controller,
}: {
  plugin: InstalledPluginInfo;
  site?: string;
  promptReason?: string;
  variant: 'page' | 'inline';
  controller: ReturnType<typeof usePluginAuthController>;
}) {
  const locale = useLocale();
  const idPrefix = useId();
  const { manifest } = plugin;
  const isPage = variant === 'page';
  const isMobileRuntime = isIosRuntime() || isAndroidRuntime();
  const isMacDesktop = hasMacOverlayTitlebar();

  const {
    auth,
    checking,
    signedIn,
    accountLabel,
    switchingAccount,
    beginSwitchAccount,
    cancelSwitchAccount,
    formValues,
    updateFormField,
    rememberCredentials,
    setRememberCredentials,
    hasSavedCredentials,
    handleForgetSavedCredentials,
    visiblePasswords,
    setVisiblePasswords,
    busy,
    tripped,
    setTripped,
    browserPermissionDenied,
    error,
    setError,
    notice,
    handleFormLogin,
    handleWebviewLogin,
    handleBrowserCookieImport,
    handleLogout,
  } = controller;

  const inputClassName = 'plip-settings-field disabled:opacity-60';

  const hasAuthFlow = auth?.type === 'form' || auth?.type === 'webview-cookies';
  const showAuthControls = !checking && hasAuthFlow && (!signedIn || switchingAccount);

  return (
    <div className="space-y-3">
      {promptReason && !signedIn && !error && !notice && (
        <p
          role="status"
          className="rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--plip-accent)]"
        >
          {promptReason}
        </p>
      )}

      {checking && (
        <div
          role="status"
          className="flex min-h-8 items-center gap-2 py-2 text-xs text-[var(--plip-ink-muted)]"
        >
          <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
          <span>{translate('正在加载…')}</span>
        </div>
      )}

      {(error || tripped) && (
        <div
          role="alert"
          className={`space-y-2 rounded-xl bg-[var(--plip-danger-soft)] px-3.5 py-2.5 text-[var(--plip-danger)] ${isPage ? 'text-[13px]' : 'text-xs'}`}
        >
          <p className="leading-relaxed">
            {error || translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {browserPermissionDenied && isMacDesktop && (
              <button
                type="button"
                onClick={() => void openMacosPrivacySettings().catch(() => {})}
                data-variant="secondary"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative gap-1"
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
                data-variant="secondary"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative gap-1"
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                <span>{translate('重置插件状态')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {notice && (
        <p
          role="status"
          className={`rounded-xl bg-[var(--plip-accent-soft)] px-3.5 py-2 leading-relaxed text-[var(--plip-accent)] ${isPage ? 'text-[13px]' : 'text-xs'}`}
        >
          {notice}
        </p>
      )}

      {!checking && signedIn && !switchingAccount && (
        isPage ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2.5 rounded-xl bg-[var(--plip-surface-muted)] p-3">
              <span className="grid size-7.5 shrink-0 place-items-center rounded-full bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]">
                <Check className="size-3.5" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[11.5px] font-medium text-[var(--plip-success-ink)]">
                  {translate('已登录')}
                </p>
                {accountLabel && (
                  <p className="mt-0.5 break-all text-[13px] font-semibold text-[var(--plip-ink)]" title={accountLabel}>
                    {accountLabel}
                  </p>
                )}
              </div>
            </div>

            <div className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
              <Lock className="mt-0.5 size-3 shrink-0 opacity-75" aria-hidden="true" />
              <span>{translate('登录信息仅加密保存在本机。')}</span>
            </div>

            <div className={`grid gap-2 pt-0.5 ${hasAuthFlow ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {hasAuthFlow && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={beginSwitchAccount}
                  data-variant="secondary"
                  data-size="lg"
                  className="plip-btn plip-press-control plip-nav-hit relative"
                >
                  {translate('切换账号')}
                </button>
              )}
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleLogout()}
                data-variant="danger"
                data-size="lg"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {busy === 'logout' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'logout' ? translate('退出中…') : translate('退出登录')}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 py-0.5 text-[12.5px]">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--plip-ink)]">
              <Check className="size-3.5 shrink-0 text-[var(--plip-success)]" aria-hidden="true" />
              <span className="break-all">
                {accountLabel
                  ? translate('已登录：{label}', { label: accountLabel })
                  : translate('已登录')}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {hasAuthFlow && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={beginSwitchAccount}
                  data-variant="secondary"
                  data-size="md"
                  className="plip-btn plip-press-control plip-nav-hit relative"
                >
                  {translate('切换账号')}
                </button>
              )}
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleLogout()}
                data-variant="danger"
                data-size="md"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {busy === 'logout' ? translate('退出中…') : translate('退出登录')}
              </button>
            </div>
          </div>
        )
      )}

      {showAuthControls && auth?.type === 'form' ? (
        <form onSubmit={(event) => void handleFormLogin(event)} className="space-y-3.5">
          {site && (
            <p className="text-[12px] leading-relaxed text-[var(--plip-ink-muted)]">
              {translate('站点：{site}', { site })}
            </p>
          )}
          {(auth.fields ?? []).map((field) => {
            const resolvedLabel = resolvePluginText(field.name, locale, manifest.locales);
            const label = resolvedLabel !== field.name ? resolvedLabel : field.label;
            const fieldId = `${idPrefix}-${field.name}`;
            const isPassword = field.type === 'password';
            const passwordVisible = Boolean(visiblePasswords[field.name]);
            const placeholder =
              field.type === 'email'
                ? 'name@example.com'
                : isPassword
                  ? '••••••••'
                  : undefined;

            return (
              <div
                key={field.name}
                className={
                  isPage
                    ? 'space-y-1.5'
                    : 'flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4'
                }
              >
                <label
                  htmlFor={fieldId}
                  className="min-w-0 text-[13px] font-medium leading-[1.35] text-[var(--plip-ink)]"
                >
                  {label}
                </label>
                <div className={isPage ? 'relative' : 'relative w-full sm:w-[24rem] sm:max-w-[72%] sm:shrink-0'}>
                  <input
                    id={fieldId}
                    name={field.name}
                    type={isPassword && passwordVisible ? 'text' : field.type}
                    required
                    disabled={busy !== null}
                    autoComplete={
                      isPassword
                        ? 'current-password'
                        : field.type === 'email'
                          ? 'username'
                          : 'off'
                    }
                    autoCapitalize={field.type === 'email' || isPassword ? 'none' : undefined}
                    spellCheck={field.type === 'email' || isPassword ? false : undefined}
                    placeholder={placeholder}
                    value={formValues[field.name] ?? ''}
                    onChange={(event) => {
                      updateFormField(field.name, event.target.value);
                      if (error) setError('');
                    }}
                    data-size="form"
                    className={`${inputClassName} ${isPassword ? 'pr-9.5' : ''}`}
                  />
                  {isPassword && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        setVisiblePasswords((prev) => ({ ...prev, [field.name]: !prev[field.name] }))
                      }
                      aria-label={passwordVisible ? translate('隐藏') : translate('显示')}
                      title={passwordVisible ? translate('隐藏') : translate('显示')}
                      aria-pressed={passwordVisible}
                      className="absolute inset-y-0 right-0 grid w-9.5 cursor-pointer place-items-center rounded-r-lg text-[var(--plip-ink-muted)] transition hover:text-[var(--plip-ink)] disabled:opacity-40"
                    >
                      {passwordVisible ? (
                        <EyeOff className="size-4" aria-hidden="true" />
                      ) : (
                        <Eye className="size-4" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <Checkbox
              checked={rememberCredentials}
              disabled={busy !== null}
              onCheckedChange={setRememberCredentials}
              label={<span className="text-[12px] text-[var(--plip-ink-soft)]">{translate('记住账号和密码')}</span>}
            />
            {!switchingAccount && hasSavedCredentials && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleForgetSavedCredentials()}
                className="shrink-0 cursor-pointer rounded-lg px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-danger)] disabled:opacity-50"
              >
                {translate('清除已保存')}
              </button>
            )}
          </div>

          <div className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
            <Lock className="mt-0.5 size-3 shrink-0 opacity-75" aria-hidden="true" />
            <span>{translate('登录信息仅加密保存在本机。')}</span>
          </div>

          {isPage ? (
            <div className="flex items-center gap-2 pt-1">
              {switchingAccount && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={cancelSwitchAccount}
                  data-variant="secondary"
                  data-size="lg"
                  className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                >
                  {translate('取消')}
                </button>
              )}
              <button
                type="submit"
                disabled={busy !== null}
                data-variant="primary"
                data-size="lg"
                className="plip-btn plip-press-control plip-nav-hit relative w-full flex-1"
              >
                {busy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'login' ? translate('登录中…') : translate('登录')}</span>
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2 pt-0.5">
              {switchingAccount && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={cancelSwitchAccount}
                  data-variant="ghost"
                  data-size="md"
                  className="plip-btn plip-nav-hit relative"
                >
                  {translate('取消')}
                </button>
              )}
              <button
                type="submit"
                disabled={busy !== null}
                data-variant="primary"
                data-size="md"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {busy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'login' ? translate('登录中…') : translate('登录')}</span>
              </button>
            </div>
          )}
        </form>
      ) : showAuthControls && auth?.type === 'webview-cookies' ? (
        <div className="space-y-2.5 pt-0.5">
          <div className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
            <Lock className="mt-0.5 size-3 shrink-0 opacity-75" aria-hidden="true" />
            <span>{translate('登录信息仅加密保存在本机。')}</span>
          </div>
          <div className={isPage ? 'space-y-2' : 'flex flex-wrap items-center gap-2 pt-0.5'}>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleWebviewLogin()}
              data-variant="primary"
              data-size={isPage ? 'lg' : 'md'}
              className={`plip-btn plip-press-control plip-nav-hit relative ${
                isPage ? 'w-full' : 'w-full sm:w-auto'
              }`}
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
                data-variant="secondary"
                data-size={isPage ? 'lg' : 'md'}
                className={`plip-btn plip-press-control plip-nav-hit relative ${
                  isPage ? 'w-full' : 'w-full sm:w-auto'
                }`}
              >
                {busy === 'browser' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{busy === 'browser' ? translate('正在读取浏览器…') : translate('从浏览器同步登录')}</span>
              </button>
            )}
            {switchingAccount && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={cancelSwitchAccount}
                data-variant="ghost"
                data-size={isPage ? 'lg' : 'md'}
                className={`plip-btn plip-nav-hit relative ${
                  isPage ? 'w-full' : 'w-full sm:w-auto'
                }`}
              >
                {translate('取消')}
              </button>
            )}
          </div>
        </div>
      ) : !hasAuthFlow ? (
        <p className="text-xs text-[var(--plip-ink-muted)]">
          {translate('此插件暂不需要登录账号。')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Responsive bottom-sheet (mobile) / side drawer (desktop) for signing in to or
 * managing an external source plugin account from standalone workspace pages.
 */
export function PluginAuthDrawer({
  plugin,
  site,
  initialSession,
  promptReason,
  onAuthChanged,
  onClose,
}: PluginAuthProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const title = translate('登录 {name}', { name: displayName });
  const controller = usePluginAuthController({ plugin, initialSession, onAuthChanged, onClose });
  const closeHandler = controller.busy !== null ? undefined : onClose;

  return (
    <Drawer
      label={title}
      placement="responsive"
      width="sm:max-w-[380px]"
      onClose={closeHandler}
    >
      <DrawerHeader title={title} onClose={closeHandler} />
      <div
        data-keyboard-scroll=""
        className="plip-drawer-scroll-body min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--plip-surface)] px-5 pt-3 pb-[max(1.25rem,calc(var(--plip-safe-bottom)+0.75rem))] sm:pb-5"
      >
        <PluginAuthBody
          plugin={plugin}
          site={site}
          promptReason={promptReason}
          variant="page"
          controller={controller}
        />
      </div>
    </Drawer>
  );
}

/**
 * Inline plugin account panel expanded inside a Settings plugin card.
 */
export function PluginAuthPanel({
  plugin,
  site,
  initialSession,
  promptReason,
  onAuthChanged,
  onClose,
}: PluginAuthProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const title = translate('登录 {name}', { name: displayName });
  const controller = usePluginAuthController({ plugin, initialSession, onAuthChanged, onClose });
  const closeHandler = controller.busy !== null ? undefined : onClose;

  return (
    <div className="plip-set-inset-box mt-3.5 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="break-words text-[13px] font-semibold text-[var(--plip-ink)]">{title}</h3>
        <button
          type="button"
          disabled={!closeHandler}
          onClick={closeHandler}
          aria-label={translate('关闭')}
          className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-40"
        >
          <X aria-hidden="true" />
        </button>
      </div>

      <PluginAuthBody
        plugin={plugin}
        site={site}
        promptReason={promptReason}
        variant="inline"
        controller={controller}
      />
    </div>
  );
}
