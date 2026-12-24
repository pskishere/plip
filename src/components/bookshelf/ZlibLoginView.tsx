import { translate } from '../../lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronLeft } from '../icons/IconfontIcons';
import { Drawer, DrawerCloseButton } from '../common/Drawer';
import { useMotionClosing } from '../common/MotionPresence';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { defaultZlibSite } from '../../lib/native/zlibSites';
import { accountError, forgetZlibLogin, getRememberedZlibEmail, loginZlib, type LoginResult } from '../../lib/native/zlibAccount';

interface Props {
  site: string;
  bookTitle?: string;
  inDrawer: boolean;
  onBack: () => void;
  onLogin: (result: LoginResult) => void;
}

function readRememberedEmail(rememberedEmailKey: string) {
  try {
    return localStorage.getItem(rememberedEmailKey) ?? '';
  } catch {
    return '';
  }
}

const fieldClassName = 'mt-1 block h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-sm text-[var(--plip-ink)] transition focus:bg-[var(--plip-surface-hover)] pointer-fine:h-8';

export function ZlibLoginView({ site, bookTitle, inDrawer, onBack, onLogin }: Props) {
  const closing = useMotionClosing();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const native = isTauriApp();
  const pageTopInset = native && isIosDevice() ? 'plip-safe-top' : '';
  const rememberedEmailKey = site === defaultZlibSite ? 'plip.zlib.rememberedEmail' : `plip.zlib.rememberedEmail.${site}`;
  const [initialEmail] = useState(() => readRememberedEmail(rememberedEmailKey));
  const [email, setEmail] = useState(initialEmail);
  const [savedEmail, setSavedEmail] = useState<string | null>(null);
  const [loadingSavedLogin, setLoadingSavedLogin] = useState(native);
  const [savedPasswordUsable, setSavedPasswordUsable] = useState(true);
  const [registrationOpened, setRegistrationOpened] = useState(false);
  const [remember, setRemember] = useState(!native && Boolean(initialEmail));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const useSavedPassword = remember && savedPasswordUsable && email.trim() === savedEmail;

  useEffect(() => {
    if (!inDrawer) headingRef.current?.focus({ preventScroll: true });
  }, [inDrawer]);

  useEffect(() => {
    if (!native) return;
    let active = true;
    getRememberedZlibEmail(site)
      .then((value) => {
        if (!active || !value) return;
        setSavedEmail(value);
        setEmail((current) => current === initialEmail ? value : current);
        setRemember(true);
      })
      .catch((reason) => {
        if (!active) return;
        setError(reason === 'session_store'
          ? translate("无法读取已保存的密码，请手动输入密码。")
          : accountError(reason));
      })
      .finally(() => { if (active) setLoadingSavedLogin(false); });
    return () => { active = false; };
  }, [initialEmail, native, site]);

  async function updateRemember(checked: boolean) {
    if (checked) {
      setRemember(true);
      return;
    }
    setError('');
    setBusy(true);
    try {
      if (native && savedEmail) await forgetZlibLogin(site);
      if (!native) localStorage.removeItem(rememberedEmailKey);
      setSavedEmail(null);
      setRemember(false);
    } catch (reason) {
      setError(native ? accountError(reason) : translate("无法清除记住的邮箱，请检查本机存储权限。"));
    } finally {
      setBusy(false);
    }
  }

  const title = translate("登录 z-library");
  const formBody = (
    <div data-keyboard-scroll="" className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${
      inDrawer ? 'px-4 pt-1 pb-4' : 'plip-page-gutter pt-3 pb-[max(16px,var(--plip-safe-bottom))]'
    }`}>
      <form className="w-full space-y-3" onSubmit={async (event) => {
        event.preventDefault();
        if (busy || loadingSavedLogin) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const submittedEmail = String(fields.get('email') ?? '').trim();
        const password = String(fields.get('password') ?? '');
        const usingSaved = useSavedPassword && !password;
        setError('');
        setBusy(true);
        try {
          const result = await loginZlib(submittedEmail, usingSaved ? null : password, site, remember);
          const activeRememberedEmailKey = result.site === defaultZlibSite
            ? 'plip.zlib.rememberedEmail'
            : `plip.zlib.rememberedEmail.${result.site}`;
          try {
            if (native && (!remember || !result.rememberFailed)) {
              localStorage.removeItem(activeRememberedEmailKey);
            } else if (!native && remember) {
              localStorage.setItem(activeRememberedEmailKey, result.account);
            }
          } catch {
            // Login still succeeds when the browser blocks local preferences.
          }
          if (form.isConnected) onLogin(result);
        } catch (reason) {
          if (usingSaved && (reason === 'login_rejected' || reason === 'saved_login_unavailable')) {
            setSavedPasswordUsable(false);
            setError(translate("已保存的密码不可用，请重新输入密码。"));
          } else {
            setError(accountError(reason));
          }
        } finally {
          setBusy(false);
        }
      }}>
        <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
          {translate("站点：{site}", { site })}
        </p>
        <label className="block text-xs font-medium text-[var(--plip-ink-soft)]">
          {translate("邮箱")}
          <input name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="username" required disabled={busy} data-drawer-autofocus={inDrawer || undefined} className={fieldClassName} />
        </label>
        <label className="block text-xs font-medium text-[var(--plip-ink-soft)]">
          {translate("密码")}
          <input name="password" type="password" autoComplete="current-password" required={!useSavedPassword} disabled={busy}
            placeholder={useSavedPassword ? translate("使用已保存的密码") : undefined}
            className={fieldClassName} />
        </label>
        <label className="flex min-h-7 items-center gap-2 text-xs text-[var(--plip-ink-soft)]">
          <input type="checkbox" checked={remember} disabled={busy || loadingSavedLogin}
            className="size-3.5 accent-[var(--plip-accent)]"
            onChange={(event) => void updateRemember(event.currentTarget.checked)} />
          {native ? translate("在此设备上记住账号和密码") : translate("在此设备上记住邮箱")}
        </label>
        {!native && (
          <p className="text-xs text-[var(--plip-ink-muted)]">{translate("网页版可通过浏览器的密码管理器保存密码。")}</p>
        )}
        {error && <p role="alert" className="text-sm text-[var(--plip-danger)]">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <a href="https://z-lib.sk/" target="_blank" rel="noopener noreferrer" aria-disabled={busy}
            className="flex min-h-8 w-fit items-center text-xs font-medium text-[var(--plip-accent)] hover:underline"
            onClick={async (event) => {
              if (busy) { event.preventDefault(); return; }
              if (native) {
                event.preventDefault();
                try {
                  await invoke('zlib_open_registration');
                } catch {
                  setError(translate("无法打开注册网站，请在浏览器访问 https://z-lib.sk/。"));
                  return;
                }
              }
              setRegistrationOpened(true);
            }}>{translate("前往官网注册")}</a>
          <button type="submit" disabled={busy || loadingSavedLogin}
            className="ms-auto min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs pointer-fine:min-h-8 font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60">
            {busy ? translate("登录中…") : bookTitle ? translate("登录并下载") : translate("登录")}
          </button>
        </div>
        {registrationOpened && (
          <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
            {translate("在 z-lib.sk 完成注册后，回到这里使用新账号登录。")}
          </p>
        )}
      </form>
    </div>
  );

  if (inDrawer) {
    const onClose = busy ? undefined : onBack;
    return (
      <Drawer label={title} width="sm:max-w-[20rem]" onClose={onClose}>
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-2">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <DrawerCloseButton onClose={onClose} />
        </div>
        {formBody}
      </Drawer>
    );
  }

  return (
    <section
      data-ios-back-screen={closing ? undefined : ''}
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      aria-labelledby="zlib-login-title"
      className={`${pageTopInset} plip-motion-screen plip-zlib-login-page z-10 flex h-full min-w-0 flex-col bg-[var(--plip-surface)] ${closing ? 'absolute inset-0' : 'relative'}`}
    >
      <header className="plip-page-gutter flex min-h-14 shrink-0 items-center gap-2 border-b border-[var(--plip-border)] py-1">
        <button type="button" aria-label={translate("返回")} disabled={busy} onClick={onBack}
          className="-ml-2 grid size-11 shrink-0 cursor-pointer place-items-center rounded-xl text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-50">
          <ChevronLeft aria-hidden="true" className="size-5" />
        </button>
        <h1 id="zlib-login-title" ref={headingRef} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">
          {title}
        </h1>
      </header>
      {formBody}
    </section>
  );
}
