import { memo, useEffect, useEffectEvent, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import type { AiSettings, ApiChatProvider, ChatProvider, ModelEndpoint, WebSearchProvider } from '../../types/book';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { translate, useLocale } from '../../lib/i18n';
import { isIosDevice } from '../../lib/iosKeyboard';
import { Check, ChevronDown, Copy, ExternalLink, Globe, Loader2, MessageSquare, Play, RefreshCw, Sliders, Square, SquareTerminal } from '../icons/IconfontIcons';
import { SegmentedControl } from '../common/SegmentedControl';
import { SelectMenu, type SelectMenuOption } from '../common/SelectMenu';
import { Switch } from '../common/Switch';
import { SecretInput } from './SecretInput';
import { SettingsModule } from './SettingsModule';
import { ProviderLogo, ProviderSignInButton, type ProviderBrand } from '../icons/ProviderLogo';
import { listChatModels } from '../../lib/ai/chatModels';
import { apiChatProvider, chatEndpoint, chatProviderPresets } from '../../lib/ai/chatProviders';
import { chatGptAccount, chatGptError, getChatGptModels, geminiAccount, geminiError, getGeminiModels, isGeminiConfigured, isMobileModelApp, supportsChatGptLogin, type ChatGptStatus } from '../../lib/ai/chatgptConnection';
import { getMiniMaxModels, miniMaxAccount, miniMaxError } from '../../lib/ai/miniMaxConnection';
import { claudeAccount, claudeError, getClaudeModels } from '../../lib/ai/claudeConnection';
import { cliAccount, cliAccountError, cliModelProvider, getCliModels } from '../../lib/ai/cliModelConnection';
import { completeFromCallback, webConnections, webModelError, type WebConnection } from '../../lib/ai/webAccountConnection';
import { missingChatField, serviceOrigin } from '../../lib/ai/modelSettings';
import {
  buildLocalMcpClientConfig,
  getLocalMcpStatus,
  isLocalMcpSupported,
  startLocalMcpServer,
  stopLocalMcpServer,
  type LocalMcpServerStatus,
} from '../../lib/native/mcpServer';
import readerSkill from '../../../skills/plip/SKILL.md?raw';

type LocalizedCopy = Readonly<{
  'zh-CN': string;
  'zh-TW': string;
  en: string;
  ja: string;
}>;

function pickText(locale: string, copy: LocalizedCopy): string {
  if (locale === 'zh-CN' || locale.startsWith('zh-Hans')) return copy['zh-CN'];
  if (locale === 'zh-TW' || locale === 'zh-HK' || locale.startsWith('zh-Hant')) return copy['zh-TW'];
  if (locale === 'ja' || locale.startsWith('ja-')) return copy.ja;
  return copy.en;
}

const STOPPED_LOCAL_MCP_STATUS: LocalMcpServerStatus = {
  running: false,
  endpoint: null,
  port: null,
  token: null,
  allowWrites: false,
};

function formatLocalMcpError(rawError: string, locale: string): string {
  const normalized = rawError.trim();
  if (!normalized || normalized === 'mcp_desktop_only') {
    return pickText(locale, {
      'zh-CN': '本地 MCP 服务仅支持桌面端使用。',
      'zh-TW': '本機 MCP 服務僅支援桌面端使用。',
      en: 'Local MCP Server is only available on desktop builds.',
      ja: 'ローカル MCP サーバーはデスクトップ版でのみ利用できます。',
    });
  }
  return pickText(locale, {
    'zh-CN': `本地 MCP 服务操作失败：${normalized}`,
    'zh-TW': `本機 MCP 服務操作失敗：${normalized}`,
    en: `Local MCP Server error: ${normalized}`,
    ja: `ローカル MCP サーバーの操作に失敗しました: ${normalized}`,
  });
}

function LocalMcpServerCard() {
  const locale = useLocale();
  const allowWritesId = useId();
  const [status, setStatus] = useState<LocalMcpServerStatus>(STOPPED_LOCAL_MCP_STATUS);
  const [allowWrites, setAllowWrites] = useState(false);
  const [pending, setPending] = useState<'status' | 'start' | 'stop' | 'restart' | null>('status');
  const [error, setError] = useState('');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const [copyRepeatFlip, setCopyRepeatFlip] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const manualConfigRef = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void getLocalMcpStatus()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        if (next.running) {
          setAllowWrites(next.allowWrites);
        }
      })
      .catch((reason) => {
        if (!active) return;
        const msg = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason);
        setError(msg);
      })
      .finally(() => {
        if (active) setPending((prev) => (prev === 'status' ? null : prev));
      });
    return () => {
      active = false;
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (copyState === 'manual') {
      manualConfigRef.current?.focus();
      manualConfigRef.current?.select();
    }
  }, [copyState]);

  const configJson = buildLocalMcpClientConfig(status);

  async function handleToggleServer() {
    if (pending !== null) return;
    const action = status.running ? 'stop' : 'start';
    setPending(action);
    setError('');
    setCopyState('idle');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      const next = action === 'stop'
        ? await stopLocalMcpServer()
        : await startLocalMcpServer({ allowWrites });
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.running) {
        setAllowWrites(next.allowWrites);
      }
    } catch (reason) {
      if (!mountedRef.current) return;
      const msg = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason);
      setError(msg);
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }

  async function handleToggleAllowWrites(nextAllowWrites: boolean) {
    if (pending !== null) return;
    setAllowWrites(nextAllowWrites);
    setError('');
    if (!status.running) return;
    setPending('restart');
    setCopyState('idle');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      const next = await startLocalMcpServer({ allowWrites: nextAllowWrites });
      if (!mountedRef.current) return;
      setStatus(next);
      setAllowWrites(next.allowWrites);
    } catch (reason) {
      if (!mountedRef.current) return;
      const current = await getLocalMcpStatus().catch(() => null);
      if (!mountedRef.current) return;
      if (current) {
        setStatus(current);
        setAllowWrites(current.allowWrites);
      }
      const msg = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason);
      setError(msg);
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }

  async function handleCopyConfig() {
    if (!configJson) return;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      await navigator.clipboard.writeText(configJson);
      if (!mountedRef.current) return;
      setCopyState('copied');
      setCopyRepeatFlip((prev) => !prev);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopyState('idle');
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      if (!mountedRef.current) return;
      setCopyState('manual');
      manualConfigRef.current?.focus();
      manualConfigRef.current?.select();
    }
  }

  return (
    <div className="plip-set-list">
      {/* Row 1: Local MCP Service control — flat directly inside External AI module, zero nested boxes */}
      <div className="space-y-1.5">
        <div className="plip-set-row" data-nowrap="true">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="plip-set-app-ico" data-tone="violet" aria-hidden="true">
              <SquareTerminal className="size-full" />
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <span className="plip-set-subhead">
                {pickText(locale, {
                  'zh-CN': '本地 MCP 服务',
                  'zh-TW': '本機 MCP 服務',
                  en: 'Local MCP Server',
                  ja: 'ローカル MCP サーバー',
                })}
              </span>
              {status.running && status.port ? (
                <span className="plip-set-dot tabular-nums" data-state="ok">
                  {pickText(locale, {
                    'zh-CN': `运行中 · 127.0.0.1:${status.port}`,
                    'zh-TW': `執行中 · 127.0.0.1:${status.port}`,
                    en: `Running · 127.0.0.1:${status.port}`,
                    ja: `実行中 · 127.0.0.1:${status.port}`,
                  })}
                </span>
              ) : (
                <span className="plip-set-dot" data-state="idle">
                  {pickText(locale, {
                    'zh-CN': '已停止',
                    'zh-TW': '已停止',
                    en: 'Stopped',
                    ja: '停止中',
                  })}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={pending !== null}
            onClick={() => void handleToggleServer()}
            className={
              status.running
                ? 'plip-nav-hit plip-control-sm relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-danger-soft)] px-3 font-medium text-[var(--plip-danger)] transition hover:bg-[var(--plip-danger-hover)] disabled:opacity-50'
                : 'plip-press-control plip-nav-hit plip-control-sm relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent-soft-solid)] px-3 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] disabled:opacity-50'
            }
          >
            {pending === 'start' || pending === 'stop' || pending === 'restart' ? (
              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : status.running ? (
              <Square className="size-3" aria-hidden="true" />
            ) : (
              <Play className="size-3" aria-hidden="true" />
            )}
            <span>
              {pending === 'start'
                ? pickText(locale, { 'zh-CN': '启动中…', 'zh-TW': '啟動中…', en: 'Starting…', ja: '起動中…' })
                : pending === 'stop'
                  ? pickText(locale, { 'zh-CN': '停止中…', 'zh-TW': '停止中…', en: 'Stopping…', ja: '停止中…' })
                  : pending === 'restart'
                    ? pickText(locale, { 'zh-CN': '重启中…', 'zh-TW': '重啟中…', en: 'Restarting…', ja: '再起動中…' })
                    : status.running
                      ? translate('停止')
                      : pickText(locale, { 'zh-CN': '启动', 'zh-TW': '啟動', en: 'Start', ja: '起動' })}
            </span>
          </button>
        </div>

        {status.running && configJson && (
          <div className="pl-[calc(var(--plip-settings-icon-size,1rem)+0.75rem)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] text-[var(--plip-ink-muted)]">
                Claude Desktop · Cursor · Codex · Antigravity
              </span>
              <button
                type="button"
                onClick={() => void handleCopyConfig()}
                className="plip-inline-act plip-nav-hit relative text-[12.5px]"
                data-tone="primary"
              >
                {copyState === 'copied' ? (
                  <Check className="size-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                <span>
                  {copyState === 'copied'
                    ? translate('已复制')
                    : pickText(locale, {
                        'zh-CN': '复制 MCP 配置',
                        'zh-TW': '複製 MCP 設定',
                        en: 'Copy MCP Config',
                        ja: 'MCP 設定をコピー',
                      })}
                </span>
              </button>
            </div>
            <p role="status" className="sr-only">
              {copyState === 'copied'
                ? `${translate('已复制')}${copyRepeatFlip ? '\u00A0' : ''}`
                : copyState === 'manual'
                  ? pickText(locale, {
                      'zh-CN': '请手动复制下方的 MCP 配置 JSON。',
                      'zh-TW': '請手動複製下方的 MCP 設定 JSON。',
                      en: 'Select and copy the MCP config JSON below.',
                      ja: '下の MCP 設定 JSON を手動でコピーしてください。',
                    })
                  : ''}
            </p>
            {copyState === 'manual' && (
              <div className="mt-2 space-y-1">
                <p className="text-[12px] text-[var(--plip-ink-soft)]">
                  {pickText(locale, {
                    'zh-CN': '请手动复制下方的 MCP 配置 JSON：',
                    'zh-TW': '請手動複製下方的 MCP 設定 JSON：',
                    en: 'Select and copy the MCP config JSON below:',
                    ja: '下の MCP 設定 JSON を手動でコピーしてください：',
                  })}
                </p>
                <textarea
                  ref={manualConfigRef}
                  readOnly
                  value={configJson}
                  aria-label={pickText(locale, {
                    'zh-CN': 'MCP 配置 JSON',
                    'zh-TW': 'MCP 設定 JSON',
                    en: 'MCP Config JSON',
                    ja: 'MCP 設定 JSON',
                  })}
                  onFocus={(event) => event.currentTarget.select()}
                  className="plip-set-inset-box h-32 w-full p-2.5 font-mono text-[11.5px] text-[var(--plip-ink)] outline-none"
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="break-words pl-[calc(var(--plip-settings-icon-size,1rem)+0.75rem)] text-[12px] leading-relaxed text-[var(--plip-danger)]"
          >
            {formatLocalMcpError(error, locale)}
          </p>
        )}
      </div>

      {/* Row 2: Allow creating notes — pure flat open switch row, zero nested rectangle */}
      <label className="plip-set-row cursor-pointer select-none" data-nowrap="true">
        <span className="plip-set-subhead min-w-0 flex-1">
          {pickText(locale, {
            'zh-CN': '允许创建笔记',
            'zh-TW': '允許建立筆記',
            en: 'Allow creating notes',
            ja: 'ノートの作成を許可',
          })}
        </span>
        <Switch
          id={allowWritesId}
          checked={allowWrites}
          disabled={pending !== null}
          onCheckedChange={(checked) => {
            void handleToggleAllowWrites(checked);
          }}
        />
      </label>
    </div>
  );
}

function LocalMcpServerPanel() {
  if (import.meta.env.MODE === 'app-store' || !isLocalMcpSupported()) {
    return null;
  }
  return <LocalMcpServerCard />;
}

interface AgentSettingsFieldsProps {
  settings: AiSettings;
  onChange: (change: SettingsChange<AiSettings>) => void;
  asModule?: boolean;
  defaultExpanded?: boolean;
  moduleRef?: Ref<HTMLElement>;
}

type ModelLookup = { baseUrl: string; apiKey: string; apiProvider: ApiChatProvider | null } & (
  | { phase: 'loading' }
  | { phase: 'ready'; models: string[] }
  | { phase: 'error'; message: string }
);

function SettingField({ label, value, secret, focus, address, models, trailing, onChange }: {
  label: string;
  value: string;
  secret?: boolean;
  focus?: boolean;
  address?: boolean;
  models?: readonly string[];
  trailing?: ReactNode;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const invalidAddress = Boolean(address && value.trim() && !serviceOrigin(value));
  if (secret) {
    return (
      <div className="plip-set-kv">
        <label htmlFor={id} className="plip-set-kv-label">{label}</label>
        <div className="min-w-0 space-y-1">
          <SecretInput
            id={id}
            value={value}
            placeholder="••••••••"
            autoFocus={focus}
            aria-invalid={invalidAddress ? true : undefined}
            onChange={onChange}
          />
          {invalidAddress && (
            <span id={`${id}-error`} className="block text-[11.5px] text-[var(--plip-danger)]">
              {translate("请输入完整的服务地址（以 http:// 或 https:// 开头）。")}
            </span>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="plip-set-kv">
      <label htmlFor={id} className="plip-set-kv-label">{label}</label>
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <div ref={anchorRef} className="relative min-w-0 flex-1">
            <input
              id={id}
              aria-describedby={invalidAddress ? `${id}-error` : undefined}
              type={address ? 'url' : 'text'}
              aria-invalid={invalidAddress ? true : undefined}
              value={value}
              placeholder={address ? 'https://...' : models?.length ? translate('选择模型') : undefined}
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
              className={`plip-settings-field ${models?.length ? 'pr-[var(--plip-control-h-md)]' : ''}`}
            />
            {models && models.length > 0 && (
              <SelectMenu
                label={translate("选择模型")}
                size="md"
                value={value}
                options={(value && !models.includes(value) ? [value, ...models] : models).map((model) => ({ value: model, label: model }))}
                onChange={onChange}
                iconOnly
                anchorRef={anchorRef}
                className="absolute inset-y-0 right-0 h-full w-[var(--plip-control-h-md)] rounded-l-none rounded-r-[var(--plip-control-radius-md)]"
              />
            )}
          </div>
          {trailing}
        </div>
        {invalidAddress && (
          <span id={`${id}-error`} className="block text-[11.5px] text-[var(--plip-danger)]">
            {translate("请输入完整的服务地址（以 http:// 或 https:// 开头）。")}
          </span>
        )}
      </div>
    </div>
  );
}

export const ExternalAiSettings = memo(function ExternalAiSettings({ showHeading = true, asModule = false }: { showHeading?: boolean; asModule?: boolean } = {}) {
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

  const copyAction = (
    <button
      type="button"
      onClick={copy}
      className="plip-inline-act plip-nav-hit relative text-[12.5px]"
      data-tone="primary"
    >
      {state === 'copied' ? translate("已复制") : translate("复制 Skill")}
    </button>
  );

  if (asModule) {
    return (
      <SettingsModule
        icon={ExternalLink}
        label={translate("外部 AI")}
        titleId="profile-external-title"
        action={copyAction}
      >
        {state === 'manual' && (
          <div className="space-y-1.5">
            <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate("请手动复制下方的 Skill。")}</p>
            <textarea ref={textRef} readOnly value={readerSkill} aria-label={translate("Skill 全文")}
              className="plip-set-inset-box h-28 w-full p-2.5 text-xs outline-none" />
          </div>
        )}
        {state === 'copied' && (
          <span role="status" className="sr-only">{translate("已复制")}</span>
        )}
        {import.meta.env.MODE !== 'app-store' && <LocalMcpServerPanel />}
      </SettingsModule>
    );
  }

  return (
    <section aria-label={showHeading ? translate("外部 AI") : undefined} className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {showHeading && (
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <ExternalLink className="plip-settings-row-icon shrink-0" aria-hidden="true" />
            {translate("外部 AI")}
          </h3>
        )}
        {copyAction}
      </div>
      <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{state === 'copied' ? translate("已复制") : state === 'manual' ? translate("请手动复制下方的 Skill。") : ''}</p>
      {state === 'manual' && (
        <textarea ref={textRef} readOnly value={readerSkill} aria-label={translate("Skill 全文")}
          className="plip-set-inset-box mt-2 h-28 w-full p-2.5 text-xs outline-none" />
      )}
      {import.meta.env.MODE !== 'app-store' && <LocalMcpServerPanel />}
    </section>
  );
});

const choiceClass = 'plip-settings-action plip-nav-hit relative inline-flex items-center justify-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-btn-secondary-bg)] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-btn-secondary-hover-bg)] enabled:hover:text-[var(--plip-ink)] enabled:hover:shadow-[var(--plip-btn-secondary-hover-shadow)] disabled:opacity-50 aria-pressed:bg-[var(--plip-accent-soft-solid)] aria-pressed:text-[var(--plip-accent)] aria-pressed:shadow-none';
const refreshIconButtonClass =
  'plip-press-control plip-nav-hit relative grid size-[var(--plip-chat-control-height)] shrink-0 place-items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-ctrl-fill)] text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft-solid)] enabled:hover:text-[var(--plip-accent)] disabled:opacity-35';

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

function inferModelBrand(
  selectedProvider: Exclude<ProviderOption, 'compatible'> | null | undefined,
  modelName: string,
  baseUrl: string,
): ProviderBrand | null {
  if (selectedProvider) return chatProviderBrands[selectedProvider];
  const haystack = `${modelName} ${baseUrl}`.toLowerCase();
  if (/(?:qwen|qwq|tongyi|dashscope)/i.test(haystack)) return 'qwen';
  if (/(?:claude|anthropic)/i.test(haystack)) return 'claude';
  if (/deepseek/i.test(haystack)) return 'deepseek';
  if (/(?:gemini|gemma|generativelanguage\.googleapis)/i.test(haystack)) return 'gemini';
  if (/(?:^|[^a-z0-9])(?:gpt|o[134](?:[-.\s/]|$)|chatgpt|openai)/i.test(haystack)) return 'openai';
  if (/(?:kimi|moonshot)/i.test(haystack)) return 'kimi';
  if (/(?:^|[^a-z0-9])(?:glm|chatglm|zhipu|bigmodel)/i.test(haystack)) return 'glm';
  if (/(?:minimax|abab)/i.test(haystack)) return 'minimax';
  if (/(?:mistral|mixtral|codestral|pixtral)/i.test(haystack)) return 'mistral';
  return null;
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
    field: 'miniMaxModel', account: miniMaxAccount, error: miniMaxError, models: getMiniMaxModels, brand: 'minimax',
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
    void completeFromCallback().then((completed) => {
      if (completed) onConnected();
    });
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
    <div className="grid w-full min-w-0 gap-3.5">
      <div className="plip-set-kv">
        <span className="plip-set-kv-label">{translate('账号')}</span>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1.5">
          {account?.connected ? (
            <>
              <span className="plip-set-dot min-w-0 text-[12.5px] text-[var(--plip-ink)]" data-state="ok">
                <span className="break-all">{account.email || translate(connection.connected)}</span>
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={Boolean(pending)}
                  onClick={() => void run('connect')}
                  className="plip-inline-act plip-nav-hit relative text-[12.5px] disabled:opacity-50"
                  data-tone="muted"
                >
                  {translate('重新授权')}
                </button>
                <span className="plip-slash" aria-hidden="true">/</span>
                <button
                  type="button"
                  disabled={Boolean(pending)}
                  onClick={() => void run('disconnect')}
                  className="plip-inline-act plip-nav-hit relative text-[12.5px] disabled:opacity-50"
                  data-tone="danger"
                >
                  {translate('断开')}
                </button>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              {miniMax && pending !== 'connect' && (
                <SelectMenu
                  label={translate('地区')}
                  size="md"
                  value={region}
                  options={[{ value: 'global', label: translate('国际站') }, { value: 'cn', label: translate('中国站') }]}
                  onChange={setRegion}
                  className="plip-chat-select plip-provider-select"
                />
              )}
              {pending === 'connect' ? (
                <>
                  <span role="status" className="text-[12.5px] text-[var(--plip-ink-soft)]">{translate('请在浏览器中完成授权。')}</span>
                  <button
                    type="button"
                    className="plip-inline-act plip-nav-hit relative text-[12.5px]"
                    data-tone="muted"
                    onClick={() => void (web ? handleWebCancel() : connection.account('cancel').catch(() => {}))}
                  >
                    {translate('取消')}
                  </button>
                </>
              ) : (
                <>
                  <ProviderSignInButton brand={brand} disabled={Boolean(pending)} onClick={() => void run('connect')}>
                    {translate(connection.signIn)}
                  </ProviderSignInButton>
                  <span className="text-[12px] text-[var(--plip-ink-muted)]">{translate(connection.intro)}</span>
                </>
              )}
            </div>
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
        models.length > 0 ? (
          <div className="plip-set-kv">
            <span className="plip-set-kv-label">{translate('模型')}</span>
            <div className="flex min-w-0 items-center justify-end gap-1.5">
              <SelectMenu<string>
                label={translate('选择模型')}
                size="md"
                value={settings[field] ?? ''}
                options={(settings[field] && !models.includes(settings[field]!) ? [settings[field]!, ...models] : models).map((model) => ({ value: model, label: model }))}
                onChange={model => onChange({ [field]: model })}
                className="plip-chat-select plip-provider-select min-w-0 flex-1"
              />
              <button
                type="button"
                className={refreshIconButtonClass}
                disabled={Boolean(pending)}
                aria-label={pending === 'models' ? translate('读取中…') : translate('刷新')}
                title={pending === 'models' ? translate('读取中…') : translate('刷新')}
                onClick={() => void run('models')}
              >
                <RefreshCw className={`size-3.5 ${pending === 'models' ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : (
          <SettingField
            label={translate('模型')}
            value={settings[field] ?? ''}
            models={models}
            onChange={model => onChange({ [field]: model })}
            trailing={
              <button
                type="button"
                className={refreshIconButtonClass}
                disabled={Boolean(pending)}
                aria-label={pending === 'models' ? translate('读取中…') : translate('刷新')}
                title={pending === 'models' ? translate('读取中…') : translate('刷新')}
                onClick={() => void run('models')}
              >
                <RefreshCw className={`size-3.5 ${pending === 'models' ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              </button>
            }
          />
        )
      )}
      {error && <p role="status" className="text-xs text-[var(--plip-danger)]">{error}</p>}
      {provider === 'claude-account' && error && account?.enrollmentCode && (
        <label className="plip-set-kv">
          <span className="plip-set-kv-label">{translate('设备授权码')}</span>
          <input readOnly value={account.enrollmentCode} onFocus={event => event.currentTarget.select()}
            className="plip-settings-field" />
        </label>
      )}
    </div>
  );
}

export const AgentSettingsFields = memo(function AgentSettingsFields({ settings, onChange, asModule = false, defaultExpanded = false, moduleRef }: AgentSettingsFieldsProps) {
  const missing = missingChatField(settings);
  const apiProvider = apiChatProvider(settings.chatProvider);
  const endpoint = chatEndpoint(settings, apiProvider);
  const { baseUrl, apiKey, model } = endpoint;
  const preset = apiProvider ? chatProviderPresets[apiProvider] : undefined;
  const nativeApp = supportsChatGptLogin();
  const mobileApp = isMobileModelApp();
  const mobileDevice = mobileApp || isIosDevice() || /Android/i.test(navigator.userAgent);
  const provider = accountMode(settings.chatProvider);
  const accountModel = provider ? (settings[loginProviders[provider].field] ?? '').trim() : '';
  const hasConfiguredModel = provider ? Boolean(accountModel) : !missing;
  const canCollapse = asModule;
  const [configOpen, setConfigOpen] = useState(() => defaultExpanded || !hasConfiguredModel);
  const expanded = !canCollapse || configOpen;
  useEffect(() => {
    if (defaultExpanded) setConfigOpen(true);
  }, [defaultExpanded]);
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
    { value: 'compatible', label: translate('自定义服务'), icon: <Sliders className="size-3.5 shrink-0 text-[var(--plip-ink-soft)]" aria-hidden="true" /> },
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

  const modeSwitcher = selectedProvider && showAuthorization ? (
    <SegmentedControl<'account' | 'api'>
      ariaLabel={translate('连接方式')}
      value={provider ? 'account' : 'api'}
      onChange={(nextMode) => {
        if (nextMode === 'account' && availableAccount) selectProvider(availableAccount);
        else selectProvider(selectedProvider);
      }}
      options={[
        {
          value: 'account',
          label: translate('账号授权'),
          disabled: !canAuthorize,
          title: !canAuthorize ? translate(authorizationUnavailable) : undefined,
        },
        {
          value: 'api',
          label: translate('API'),
        },
      ]}
    />
  ) : undefined;

  const content = (
    <div className="plip-chat-config grid min-w-0 gap-3.5 py-0.5">
      <div className="plip-set-kv">
        <span className="plip-set-kv-label">{translate('服务商')}</span>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <SelectMenu<ProviderOption>
            label={translate('服务商')}
            size="md"
            value={selectedProvider ?? 'compatible'}
            options={providerOptions}
            onChange={selectService}
            className={`plip-chat-select plip-chat-select-service plip-provider-select min-w-0 flex-1 ${selectedProvider ? `plip-brand-${chatProviderBrands[selectedProvider]}` : ''}`}
          />
          {!asModule && modeSwitcher}
        </div>
      </div>
      {provider ? (canAuthorize
        ? <ProviderSettings key={provider} provider={provider} settings={settings} onChange={onChange} />
        : <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate(authorizationUnavailable)}</p>
      ) : (
        <div className="space-y-3.5">
          {preset ? preset.bases.length > 1 && (
            <div className="plip-set-kv">
              <span className="plip-set-kv-label">{translate('服务地址')}</span>
              <SelectMenu<string>
                label={translate('服务地址')}
                size="md"
                value={baseUrl}
                options={preset.bases.map(value => ({ value, label: value }))}
                onChange={baseUrl => {
                  setLookup(undefined);
                  updateEndpoint({ baseUrl, apiKey: '' });
                }}
                className="plip-chat-select plip-provider-select"
              />
            </div>
          ) : (
            <SettingField
              label={translate("服务地址")}
              value={baseUrl}
              address
              focus={missing === 'baseUrl'}
              onChange={baseUrl => {
                setLookup(undefined);
                onChange(current => {
                  const previousOrigin = serviceOrigin(current.baseUrl);
                  return previousOrigin && previousOrigin !== serviceOrigin(baseUrl)
                    ? { baseUrl, apiKey: '' } : { baseUrl };
                });
              }}
            />
          )}
          <SettingField
            label={translate("模型")}
            value={model}
            focus={missing === 'model'}
            models={models}
            onChange={model => updateEndpoint({ model })}
            trailing={
              <button
                type="button"
                disabled={missing === 'baseUrl' || missing === 'apiKey' || loadingModels}
                aria-label={loadingModels ? translate('读取中…') : translate('刷新')}
                title={loadingModels ? translate('读取中…') : translate('刷新')}
                onClick={refreshModels}
                className={refreshIconButtonClass}
              >
                <RefreshCw className={`size-3.5 ${loadingModels ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              </button>
            }
          />
          <SettingField label={preset ? translate('API Key') : translate("访问密钥（可选）")} value={apiKey} focus={missing === 'apiKey'} secret onChange={apiKey => {
            setLookup(undefined);
            updateEndpoint({ apiKey });
          }} />
          {currentLookup?.phase === 'error' && (
            <p role="status" className="text-xs text-[var(--plip-danger)]">{currentLookup.message}</p>
          )}
        </div>
      )}
    </div>
  );

  const summaryProviderLabel = selectedProvider
    ? chatProviderPresets[selectedProvider].label
    : translate('自定义服务');
  const summaryModel = provider
    ? (accountModel || translate('未配置'))
    : (model.trim() || translate('未配置'));
  const summaryBrand = inferModelBrand(selectedProvider, provider ? accountModel : model, baseUrl);
  const summaryHost = !selectedProvider && baseUrl
    ? (() => {
        try {
          return new URL(baseUrl).host;
        } catch {
          return '';
        }
      })()
    : '';
  const summaryMeta = provider
    ? `${summaryProviderLabel} · ${translate('账号授权')}`
    : (summaryHost ? `${summaryProviderLabel} · ${summaryHost}` : summaryProviderLabel);

  if (asModule) {
    return (
      <SettingsModule
        icon={MessageSquare}
        label={translate('对话模型')}
        titleId="profile-chat-title"
        ref={moduleRef}
        className="scroll-mt-3 outline-none"
        action={
          <div className="flex flex-wrap items-center gap-2">
            {expanded && modeSwitcher}
            {canCollapse && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setConfigOpen((open) => !open)}
                className="plip-inline-act plip-nav-hit relative inline-flex items-center gap-1 text-[12px] font-medium"
                data-tone="muted"
              >
                <span>{translate(expanded ? '收起' : '配置')}</span>
                <span className="plip-collapse-chev" aria-hidden="true">
                  <ChevronDown className="size-3" />
                </span>
              </button>
            )}
          </div>
        }
      >
        <div className="min-w-0">
          {!expanded && (
            <button
              type="button"
              onClick={() => setConfigOpen(true)}
              className="group flex min-w-0 w-full cursor-pointer items-center gap-2 text-left"
            >
              <span
                aria-hidden="true"
                className="inline-flex size-5 shrink-0 items-center justify-center text-[var(--plip-ink-soft)]"
              >
                {summaryBrand ? (
                  <ProviderLogo brand={summaryBrand} />
                ) : (
                  <Sliders className="size-4" />
                )}
              </span>
              <span className="min-w-0 flex-1 sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-2">
                <span className="block break-all text-[12.5px] font-normal leading-snug text-[var(--plip-ink-soft)] sm:inline">
                  {summaryModel}
                </span>
                <span className="hidden break-all text-[11.5px] leading-snug text-[var(--plip-ink-muted)] sm:inline">
                  {summaryMeta}
                </span>
              </span>
            </button>
          )}
          <div
            data-open={expanded ? 'true' : undefined}
            inert={!expanded || undefined}
            className="plip-collapse-body"
          >
            <div className="plip-collapse-inner">{content}</div>
          </div>
        </div>
      </SettingsModule>
    );
  }

  return content;
});

export const WebSearchSettings = memo(function WebSearchSettings({ settings, onChange }: AgentSettingsFieldsProps) {
  const provider = settings.webSearchProvider ?? 'auto';

  return (
    <SettingsModule
      icon={Globe}
      label={translate('联网搜索')}
      titleId="profile-web-search-title"
      action={
        <div className="plip-chat-config">
          <SelectMenu<WebSearchProvider>
            label={translate('搜索引擎')}
            size="md"
            value={provider}
            options={[
              { value: 'auto', label: translate('内置（默认）') },
              { value: 'native', label: translate('模型原生') },
              { value: 'tavily', label: 'Tavily' },
              { value: 'bocha', label: translate('博查 Bocha') },
              { value: 'zhipu', label: translate('智谱 Web Search') },
              { value: 'perplexity', label: 'Perplexity Search' },
              { value: 'brave', label: 'Brave Search' },
              { value: 'exa', label: 'Exa' },
              { value: 'serper', label: 'Serper (Google)' },
              { value: 'searxng', label: 'SearXNG' },
            ]}
            onChange={(webSearchProvider) => onChange({ webSearchProvider })}
            className="plip-chat-select plip-chat-select-search plip-provider-select"
          />
        </div>
      }
    >
      {provider === 'searxng' ? (
        <div className="space-y-2.5">
          <SettingField
            label={translate('SearXNG 地址')}
            value={settings.webSearchBaseUrl ?? ''}
            address
            onChange={(webSearchBaseUrl) => onChange({ webSearchBaseUrl })}
          />
          <SettingField
            label={translate('访问密钥（可选）')}
            value={settings.webSearchApiKey ?? ''}
            secret
            onChange={(webSearchApiKey) => onChange({ webSearchApiKey })}
          />
        </div>
      ) : provider !== 'auto' && provider !== 'native' ? (
        <SettingField
          label={translate('API Key')}
          value={settings.webSearchApiKey ?? ''}
          secret
          onChange={(webSearchApiKey) => onChange({ webSearchApiKey })}
        />
      ) : null}
    </SettingsModule>
  );
});
