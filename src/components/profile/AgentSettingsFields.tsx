import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import type { AiSettings, ApiChatProvider, ChatProvider, ModelEndpoint } from '../../types/book';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { translate } from '../../lib/i18n';
import { isIosDevice } from '../../lib/iosKeyboard';
import { ExternalLink, RefreshCw, Sliders } from '../icons/IconfontIcons';
import { SelectMenu, type SelectMenuOption } from '../common/SelectMenu';
import { SecretInput } from './SecretInput';
import { ProviderLogo, ProviderSignInButton, type ProviderBrand } from '../icons/ProviderLogo';
import { listChatModels } from '../../lib/ai/chatModels';
import { apiChatProvider, chatEndpoint, chatProviderPresets } from '../../lib/ai/chatProviders';
import { chatGptAccount, chatGptError, getChatGptModels, geminiAccount, geminiError, getGeminiModels, isGeminiConfigured, isMobileModelApp, supportsChatGptLogin, type ChatGptStatus } from '../../lib/ai/chatgptConnection';
import { miniMaxAccount, miniMaxError, miniMaxModels } from '../../lib/ai/miniMaxConnection';
import { claudeAccount, claudeError, getClaudeModels } from '../../lib/ai/claudeConnection';
import { cliAccount, cliAccountError, cliModelProvider, getCliModels } from '../../lib/ai/cliModelConnection';
import { webConnections, webModelError, type WebConnection } from '../../lib/ai/webAccountConnection';
import { webModelComplete } from '../../lib/ai/webModelConnection';
import { missingChatField, serviceOrigin } from '../../lib/ai/modelSettings';
import readerSkill from '../../../skills/plip/SKILL.md?raw';

interface AgentSettingsFieldsProps {
  settings: AiSettings;
  onChange: (change: SettingsChange<AiSettings>) => void;
}

type ModelLookup = { baseUrl: string; apiKey: string; apiProvider: ApiChatProvider | null } & (
  | { phase: 'loading' }
  | { phase: 'ready'; models: string[] }
  | { phase: 'error'; message: string }
);

function SettingField({ label, value, secret, focus, address, models, onChange }: {
  label: string;
  value: string;
  secret?: boolean;
  focus?: boolean;
  address?: boolean;
  models?: readonly string[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const invalidAddress = Boolean(address && value.trim() && !serviceOrigin(value));
  if (secret) {
    return (
      <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
        <label htmlFor={id}>{label}</label>
        <SecretInput
          id={id}
          value={value}
          autoFocus={focus}
          aria-invalid={invalidAddress ? true : undefined}
          onChange={onChange}
        />
        {invalidAddress && (
          <span id={`${id}-error`} className="text-[11px] text-[var(--plip-danger)]">
            {translate("请输入完整的网址（以 http:// 或 https:// 开头）。")}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
      <label htmlFor={id}>{label}</label>
      <div ref={anchorRef} className="relative">
        <input
          id={id}
          aria-describedby={invalidAddress ? `${id}-error` : undefined}
          type={address ? 'url' : 'text'}
          aria-invalid={invalidAddress ? true : undefined}
          value={value}
          data-drawer-autofocus={focus || undefined}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          data-lpignore="true"
          data-1p-ignore="true"
          data-bwignore="true"
          data-form-type="other"
          onChange={(event) => onChange(event.currentTarget.value)}
          className={`plip-settings-field ${models?.length ? 'pr-11' : ''}`}
        />
        {models && models.length > 0 && (
          <SelectMenu
            label={translate("选择模型")}
            value={value}
            options={(value && !models.includes(value) ? [value, ...models] : models).map((model) => ({ value: model, label: model }))}
            onChange={onChange}
            iconOnly
            anchorRef={anchorRef}
            className="absolute inset-y-1 right-1 w-9"
          />
        )}
      </div>
      {invalidAddress && (
        <span id={`${id}-error`} className="text-[11px] text-[var(--plip-danger)]">
          {translate("请输入完整的网址（以 http:// 或 https:// 开头）。")}
        </span>
      )}
    </div>
  );
}

export function ExternalAiSettings({ showHeading = true }: { showHeading?: boolean } = {}) {
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const textRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (state === 'manual') {
      textRef.current?.focus();
      textRef.current?.select();
    }
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(readerSkill);
      setState('copied');
    } catch {
      setState('manual');
      textRef.current?.focus();
      textRef.current?.select();
    }
  }

  return (
    <section aria-label={showHeading ? translate("外部 AI") : undefined} className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {showHeading && (
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <ExternalLink className="size-4 text-[var(--plip-ink-soft)]" />
            {translate("外部 AI")}
          </h3>
        )}
        <button type="button" onClick={copy} className="plip-settings-action inline-flex h-7 min-h-7 cursor-pointer items-center rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)]">
          {translate("复制 Skill")}
        </button>
      </div>
      <p className="mt-1 text-xs text-[var(--plip-ink-soft)]">{translate("粘贴给可以操作桌面的 AI，让它帮你查书、做笔记或调整阅读设置。")}</p>
      <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{state === 'copied' ? translate("已复制") : state === 'manual' ? translate("请手动复制下方的 Skill。") : ''}</p>
      {state === 'manual' && (
        <textarea ref={textRef} readOnly value={readerSkill} aria-label={translate("Skill 全文")}
          className="mt-2 h-28 w-full rounded-md bg-[var(--plip-surface-muted)] p-2 text-xs" />
      )}
    </section>
  );
}

const endpointFieldsClass = 'grid gap-[var(--plip-profile-field-gap,0.75rem)] @[500px]/ai-settings:grid-cols-2 @[500px]/ai-settings:[&>:first-child]:col-span-2 @[680px]/ai-settings:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] @[680px]/ai-settings:[&>:first-child]:col-span-1';
const choiceClass = 'plip-settings-action inline-flex h-7 min-h-7 items-center justify-center rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-50 aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)]';
const chatActionClass = 'plip-settings-action inline-flex h-7 min-h-7 items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-50';

const accountModes = {
  'openai-api': 'chatgpt',
  'gemini-api': 'gemini',
  'minimax-api': 'minimax-account',
  'claude-api': 'claude-account',
  'kimi-api': 'kimi-account',
  'qwen-api': 'qwen-account',
  'mistral-api': 'mistral-account',
} as const;

type ProviderOption = ApiChatProvider | 'compatible';
const chatProviderBrands: Record<Exclude<ProviderOption, 'compatible'>, ProviderBrand> = {
  'openai-api': 'openai',
  'glm-api': 'glm',
  'minimax-api': 'minimax',
  'kimi-api': 'kimi',
  'gemini-api': 'gemini',
  'claude-api': 'claude',
  'deepseek-api': 'deepseek',
  'qwen-api': 'qwen',
  'mistral-api': 'mistral',
};

function providerOption(value: Exclude<ProviderOption, 'compatible'>, label: string): SelectMenuOption<ProviderOption> {
  const brand = chatProviderBrands[value];
  return { value, label, icon: <ProviderLogo brand={brand} />, className: `plip-provider-option plip-brand-${brand}` };
}

const loginProviders = {
  chatgpt: {
    field: 'chatGptModel', account: chatGptAccount, error: chatGptError, models: getChatGptModels, brand: 'openai',
    signIn: '使用 ChatGPT 登录', connected: '已连接 ChatGPT', intro: '使用你的 ChatGPT 套餐', unavailable: '请在 Plip App 中连接 ChatGPT。',
  },
  gemini: {
    field: 'geminiModel', account: geminiAccount, error: geminiError, models: getGeminiModels, brand: 'google',
    signIn: '使用 Google 授权', connected: '已连接 Gemini', intro: '使用你的 Google Cloud 项目', unavailable: '此版本尚未配置 Gemini 项目。',
  },
  'minimax-account': {
    field: 'miniMaxModel', account: miniMaxAccount, error: miniMaxError, models: async () => [...miniMaxModels], brand: 'minimax',
    signIn: '使用 MiniMax 登录', connected: '已连接 MiniMax', intro: '使用 MiniMax 套餐', unavailable: '请在 Plip App 中连接此账号。',
  },
  'claude-account': {
    field: 'claudeModel', account: claudeAccount, error: claudeError, models: getClaudeModels, brand: 'claude',
    signIn: '使用 Claude 登录', connected: '已连接 Claude', intro: '使用你的 Claude Console 账号', unavailable: '请在 Plip App 中连接此账号。',
  },
  'kimi-account': {
    field: 'kimiModel', account: (action: Parameters<typeof cliAccount>[1]) => cliAccount('kimi-account', action),
    error: (error: unknown) => cliAccountError('kimi-account', error), models: () => getCliModels('kimi-account'), brand: 'kimi',
    signIn: '使用 Kimi 登录', connected: '已连接 Kimi', intro: '使用你的 Kimi Code 账号', unavailable: '请在 Plip App 中连接此账号。',
  },
  'qwen-account': {
    field: 'qwenModel', account: (action: Parameters<typeof cliAccount>[1]) => cliAccount('qwen-account', action),
    error: (error: unknown) => cliAccountError('qwen-account', error), models: () => getCliModels('qwen-account'), brand: 'qwen',
    signIn: '使用千问账号登录', connected: '已连接千问', intro: '千问账号授权需要有效的 Plus 或 Pro 订阅。', unavailable: '请在 Plip App 中连接此账号。',
  },
  'mistral-account': {
    field: 'mistralModel', account: (action: Parameters<typeof cliAccount>[1]) => cliAccount('mistral-account', action),
    error: (error: unknown) => cliAccountError('mistral-account', error), models: () => getCliModels('mistral-account'), brand: 'mistral',
    signIn: '使用 Mistral 登录', connected: '已连接 Mistral', intro: '使用你的 Mistral Vibe 账号', unavailable: '请在 Plip App 中连接此账号。',
  },
} as const;

function accountMode(provider?: ChatProvider): keyof typeof loginProviders | null {
  return provider && Object.hasOwn(loginProviders, provider) ? provider as keyof typeof loginProviders : null;
}

const webProviderByAccount: Partial<Record<keyof typeof loginProviders, WebConnection>> = {
  chatgpt: webConnections.chatgpt,
  'claude-account': webConnections.claude,
  'kimi-account': webConnections.kimi,
  'qwen-account': webConnections.qwen,
  'mistral-account': webConnections.mistral,
  'minimax-account': webConnections.minimax,
};

function webConnectionFor(provider: keyof typeof loginProviders): WebConnection | null {
  return webProviderByAccount[provider] ?? null;
}

/** Consume ?code=…&state=… after a PKCE redirect (Claude / ChatGPT on web). */
function usePkceCallbackRecovery(onConnected: () => void) {
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) return;
    void (async () => {
      for (const provider of ['claude', 'chatgpt'] as const) {
        try {
          const result = await webModelComplete(provider, state, code);
          if (result.status === 'ok') {
            url.searchParams.delete('code');
            url.searchParams.delete('state');
            window.history.replaceState({}, '', url.toString());
            onConnected();
            return;
          }
        } catch { /* try next provider */ }
      }
    })();
  }, [onConnected]);
}

function ProviderSettings({ provider, settings, onChange }: Pick<AgentSettingsFieldsProps, 'settings' | 'onChange'> & {
  provider: keyof typeof loginProviders;
}) {
  const connection = loginProviders[provider];
  const web = supportsChatGptLogin() ? null : webConnectionFor(provider);
  const miniMax = provider === 'minimax-account';
  const cli = cliModelProvider(provider);
  const { field, brand } = connection;
  const [account, setAccount] = useState<ChatGptStatus>();
  const [models, setModels] = useState<string[]>([]);
  const [pending, setPending] = useState<'status' | 'connect' | 'disconnect' | 'models' | null>('status');
  const [error, setError] = useState('');
  const [region, setRegion] = useState<'global' | 'cn'>('global');
  const [authorizationCode, setAuthorizationCode] = useState('');
  const [authorizationLink, setAuthorizationLink] = useState('');
  const signingIn = useRef(false);
  const miniMaxWebAttempt = useRef<symbol | undefined>(undefined);
  const mounted = useRef(false);
  const chooseFirst = useEffectEvent((available: string[]) => {
    if (available[0]) onChange(current => current[field] ? {} : { [field]: available[0] });
  });
  usePkceCallbackRecovery(useEffectEvent(() => {
    if (!mounted.current) return;
    setPending(null);
    signingIn.current = false;
    void (async () => {
      try {
        const status = await (web ? web.status() : connection.account('status'));
        if (!mounted.current) return;
        setAccount(status);
        if (status.connected) {
          const available = await (web ? web.models() : connection.models());
          if (!mounted.current) return;
          setModels(available);
          chooseFirst(available);
        }
      } catch { /* ignore */ }
    })();
  }));

  useEffect(() => {
    let active = true;
    mounted.current = true;
    void (async () => {
      try {
        const status = await (web ? web.status() : connection.account('status'));
        if (!active) return;
        setAccount(status);
        if (status.connected) {
          const available = await (web ? web.models() : connection.models());
          if (!active) return;
          setModels(available);
          chooseFirst(available);
        }
      } catch (reason) {
        if (active) setError(web ? webModelError(reason) : connection.error(reason));
      } finally {
        if (active) setPending(null);
      }
    })();
    return () => {
      active = false;
      mounted.current = false;
      miniMaxWebAttempt.current = undefined;
      if (signingIn.current) {
        if (web) web.cancel();
        else void connection.account('cancel').catch(() => {});
      }
    };
  }, [connection, web]);

  async function run(action: 'connect' | 'disconnect' | 'models') {
    const isMiniMaxWebConnect = web && miniMax && action === 'connect';
    if (isMiniMaxWebConnect && miniMaxWebAttempt.current) return;
    const attempt = isMiniMaxWebConnect ? Symbol() : undefined;
    if (attempt) miniMaxWebAttempt.current = attempt;
    const isCurrent = () => mounted.current && (!attempt || miniMaxWebAttempt.current === attempt);
    setError('');
    setPending(action);
    try {
      if (action !== 'models') {
        setAuthorizationCode('');
        setAuthorizationLink('');
        signingIn.current = action === 'connect';
        const saveNotice = (value: string) => {
          if (!isCurrent()) return;
          if (value.startsWith('https://')) setAuthorizationLink(value);
          else setAuthorizationCode(value);
        };
        const next = web
          ? await (action === 'connect' ? web.connect(saveNotice, miniMax ? region : undefined) : web.disconnect())
          : await (miniMax && action === 'connect' ? miniMaxAccount(action, region, saveNotice)
            : cli && action === 'connect' ? cliAccount(cli, action, saveNotice) : connection.account(action));
        if (!isCurrent()) return;
        setAccount(next);
        if (!next.connected) {
          setModels([]);
          onChange({ [field]: '' });
          return;
        }
        if (attempt) {
          signingIn.current = false;
          setPending('models');
        }
      }
      const available = await (web ? web.models() : connection.models());
      if (!isCurrent()) return;
      setModels(available);
      if (available[0]) onChange(current => current[field] ? {} : { [field]: available[0] });
      if (!available.length) setError(translate('接口没有返回可用模型。'));
    } catch (reason) {
      if (!isCurrent()) return;
      if (String(reason) === 'redirecting') {
        setPending(null);
        signingIn.current = false;
        return; // PKCE flow navigated the page away.
      }
      if (action === 'disconnect' || String(reason) === 'claudeEnrollmentRequired') {
        const next = await (web ? web.status().catch(() => undefined) : connection.account('status').catch(() => undefined));
        if (!isCurrent()) return;
        setAccount(next);
        if (next && !next.connected) {
          setModels([]);
          onChange({ [field]: '' });
        }
      }
      setError(web ? webModelError(reason) : connection.error(reason));
    } finally {
      if (isCurrent()) {
        signingIn.current = false;
        if (attempt) miniMaxWebAttempt.current = undefined;
        setPending(null);
      }
    }
  }

  /** Web flows can't be cancelled server-side; abort the local wait and reset UI. */
  function handleWebCancel() {
    miniMaxWebAttempt.current = undefined;
    web?.cancel();
    signingIn.current = false;
    setPending(null);
    setAuthorizationCode('');
    setAuthorizationLink('');
  }

  return (
    <div className="grid w-full min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-all text-xs text-[var(--plip-ink-soft)]">
          {account?.connected ? account.email || translate(connection.connected) : translate(connection.intro)}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {miniMax && !account?.connected && pending !== 'connect' && (
            <SelectMenu
              label={translate('地区')}
              value={region}
              options={[{ value: 'global', label: translate('国际站') }, { value: 'cn', label: translate('中国站') }]}
              onChange={setRegion}
              className="plip-chat-select"
            />
          )}
          {pending === 'connect' ? <>
            <span role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate('请在浏览器中完成授权。')}</span>
            <button type="button" className={choiceClass} onClick={() => void (web ? handleWebCancel() : connection.account('cancel').catch(() => {}))}>{translate('取消')}</button>
          </> : account?.connected ? <>
            <ProviderSignInButton brand={brand} disabled={Boolean(pending)} onClick={() => void run('connect')}>
              {translate('重新授权')}
            </ProviderSignInButton>
            <button type="button" className={choiceClass} disabled={Boolean(pending)} onClick={() => void run('disconnect')}>{translate('断开连接')}</button>
          </> : (
            <ProviderSignInButton brand={brand} disabled={Boolean(pending)} onClick={() => void run('connect')}>
              {translate(connection.signIn)}
            </ProviderSignInButton>
          )}
        </div>
      </div>
      {pending === 'connect' && /^[a-z0-9-]{4,32}$/i.test(authorizationCode) && (
        <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
          {translate('授权码 {code}', { code: authorizationCode })}
        </p>
      )}
      {pending === 'connect' && authorizationLink && (miniMax && web ? (
        <a href={authorizationLink} target="_blank" rel="noopener noreferrer" className={`${choiceClass} justify-self-start`}>
          <ExternalLink className="size-3.5" aria-hidden="true" />
          {translate(connection.signIn)}
        </a>
      ) : (
        <button type="button" onClick={() => void navigator.clipboard.writeText(authorizationLink).catch(() => {})}
          className={`${choiceClass} justify-self-start`}>{translate('复制授权链接')}</button>
      ))}
      {account?.connected && (
        <div className="grid items-end gap-2 @[320px]/ai-settings:grid-cols-[minmax(0,1fr)_auto]">
          <SettingField label={translate('模型名称')} value={settings[field] ?? ''} models={models} onChange={model => onChange({ [field]: model })} />
          <button type="button" className={`${chatActionClass} justify-self-end`} disabled={Boolean(pending)} onClick={() => void run('models')}>
            <RefreshCw className="size-3.5" />
            {pending === 'models' ? translate('读取中…') : translate('刷新模型')}
          </button>
        </div>
      )}
      {error && <p role="status" className="text-xs text-[var(--plip-danger)]">{error}</p>}
      {provider === 'claude-account' && error && account?.enrollmentCode && (
        <label className="grid min-w-0 gap-1 text-xs text-[var(--plip-ink-soft)]">
          {translate('设备授权码')}
          <input readOnly value={account.enrollmentCode} onFocus={event => event.currentTarget.select()}
            className="plip-settings-field" />
        </label>
      )}
    </div>
  );
}

export function AgentSettingsFields({ settings, onChange }: AgentSettingsFieldsProps) {
  const missing = missingChatField(settings);
  const apiProvider = apiChatProvider(settings.chatProvider);
  const endpoint = chatEndpoint(settings, apiProvider);
  const { baseUrl, apiKey, model } = endpoint;
  const preset = apiProvider ? chatProviderPresets[apiProvider] : undefined;
  const nativeApp = supportsChatGptLogin();
  const mobileApp = isMobileModelApp();
  const mobileDevice = mobileApp || isIosDevice() || /Android/i.test(navigator.userAgent);
  const provider = accountMode(settings.chatProvider);
  const [geminiReady, setGeminiReady] = useState(false);
  const accountEntry = Object.entries(accountModes).find(([, mode]) => mode === provider);
  const selectedProvider = accountEntry ? accountEntry[0] as keyof typeof accountModes : apiProvider;
  const availableAccount = selectedProvider && Object.hasOwn(accountModes, selectedProvider)
    ? accountModes[selectedProvider as keyof typeof accountModes] : null;
  const canAuthorizeAccount = (account: keyof typeof loginProviders | null) =>
    account === 'gemini'
      ? nativeApp && geminiReady
      : Boolean(account && (nativeApp || webConnectionFor(account)));
  const canAuthorize = canAuthorizeAccount(availableAccount);
  const authorizationUnavailable = availableAccount ? loginProviders[availableAccount].unavailable
    : '在手机上连接此服务需要填写访问密钥。';
  const showAuthorization = mobileDevice
    ? Boolean(canAuthorize || provider)
    : Boolean(availableAccount);
  const providerOptions: SelectMenuOption<ProviderOption>[] = [
    { value: 'compatible', label: translate('自定义服务'), icon: <Sliders className="size-[1.125rem] shrink-0" aria-hidden="true" /> },
  ];
  for (const [value, { label }] of Object.entries(chatProviderPresets)) {
    providerOptions.push(providerOption(value as ApiChatProvider, label));
  }

  useEffect(() => {
    if (!nativeApp) return;
    let active = true;
    void isGeminiConfigured().then(ready => { if (active) setGeminiReady(ready); }).catch(() => {});
    return () => { active = false; };
  }, [nativeApp]);
  const [lookup, setLookup] = useState<ModelLookup>();
  const modelRequest = useRef<AbortController | null>(null);
  const currentLookup = lookup?.baseUrl === baseUrl && lookup.apiKey === apiKey && lookup.apiProvider === apiProvider ? lookup : undefined;
  const loadingModels = currentLookup?.phase === 'loading';
  const models = currentLookup?.phase === 'ready' ? currentLookup.models : preset?.models;

  useEffect(() => () => modelRequest.current?.abort(), [baseUrl, apiKey, apiProvider, provider]);

  function selectProvider(chatProvider: ChatProvider) {
    if (chatProvider === settings.chatProvider) return;
    modelRequest.current?.abort();
    setLookup(undefined);
    onChange({ chatProvider });
  }

  function selectService(option: ProviderOption) {
    if (option === 'compatible') {
      selectProvider('compatible');
      return;
    }
    const account = Object.hasOwn(accountModes, option)
      ? accountModes[option as keyof typeof accountModes]
      : null;
    selectProvider(account && canAuthorizeAccount(account) ? account : option);
  }

  function updateEndpoint(patch: Partial<ModelEndpoint>) {
    if (!apiProvider) {
      onChange(patch);
      return;
    }
    onChange(current => ({
      savedChatProviders: {
        ...current.savedChatProviders,
        [apiProvider]: { ...chatEndpoint(current, apiProvider), ...patch },
      },
    }));
  }

  async function refreshModels() {
    modelRequest.current?.abort();
    const controller = new AbortController();
    modelRequest.current = controller;
    const connection = { baseUrl, apiKey, apiProvider };
    setLookup({ ...connection, phase: 'loading' });
    const timeout = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort();
      setLookup({ ...connection, phase: 'error', message: translate('获取模型超时，请重试。') });
    }, 10_000);
    try {
      const models = await listChatModels(endpoint, controller.signal, apiProvider ?? undefined);
      if (!controller.signal.aborted) setLookup({ ...connection, phase: 'ready', models });
    } catch (error) {
      if (!controller.signal.aborted) setLookup({ ...connection, phase: 'error', message: (error as Error).message });
    } finally {
      window.clearTimeout(timeout);
    }
  }

  return (
    <div className="@container/ai-settings min-w-0 space-y-4">
      <div className="plip-chat-config grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SelectMenu<ProviderOption>
            label={translate('模型服务')}
            value={selectedProvider ?? 'compatible'}
            options={providerOptions}
            onChange={selectService}
            className={`plip-chat-select w-36 ${selectedProvider ? `plip-provider-select plip-brand-${chatProviderBrands[selectedProvider]}` : ''}`}
          />
          {selectedProvider && showAuthorization && (
            <div role="group" aria-label={translate('连接方式')} className="plip-chat-connection-modes">
              <button type="button" aria-pressed={Boolean(provider)} disabled={!canAuthorize}
                title={!canAuthorize ? translate(authorizationUnavailable) : undefined}
                onClick={() => availableAccount && selectProvider(availableAccount)}>
                {translate('账号授权')}
              </button>
              <button type="button" aria-pressed={!provider}
                onClick={() => selectProvider(selectedProvider)}>
                {translate('API')}
              </button>
            </div>
          )}
        </div>
        {provider ? (canAuthorize
          ? <ProviderSettings key={provider} provider={provider} settings={settings} onChange={onChange} />
          : <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate(authorizationUnavailable)}</p>
        ) : <>
        <div className={preset?.bases.length === 1 ? 'grid gap-3 @[500px]/ai-settings:grid-cols-2' : endpointFieldsClass}>
          {preset ? preset.bases.length > 1 && (
            <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
              <span>{translate('服务地址')}</span>
              <SelectMenu<string>
                label={translate('服务地址')}
                value={baseUrl}
                options={preset.bases.map(value => ({ value, label: value }))}
                onChange={baseUrl => {
                  setLookup(undefined);
                  updateEndpoint({ baseUrl, apiKey: '' });
                }}
                className="plip-chat-select w-full"
              />
            </div>
          ) : <SettingField label={translate("服务地址")} value={baseUrl} address focus={missing === 'baseUrl'}
            onChange={baseUrl => {
              setLookup(undefined);
              onChange(current => {
                const previousOrigin = serviceOrigin(current.baseUrl);
                return previousOrigin && previousOrigin !== serviceOrigin(baseUrl)
                  ? { baseUrl, apiKey: '' } : { baseUrl };
              });
            }} />}
          <SettingField label={translate("模型名称")} value={model} focus={missing === 'model'} models={models} onChange={model => updateEndpoint({ model })} />
          <SettingField label={preset ? translate('API Key') : translate("访问密钥（可选）")} value={apiKey} focus={missing === 'apiKey'} secret onChange={apiKey => {
            setLookup(undefined);
            updateEndpoint({ apiKey });
          }} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={missing === 'baseUrl' || missing === 'apiKey' || loadingModels}
            onClick={refreshModels}
            className={chatActionClass}
          >
            <RefreshCw className="size-3.5" />
            {loadingModels ? translate('读取中…') : translate('刷新模型')}
          </button>
          {currentLookup?.phase === 'error' && <p role="status" className="text-xs text-[var(--plip-danger)]">{currentLookup.message}</p>}
        </div>
        </>}
      </div>
    </div>
  );
}
