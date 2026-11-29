import { useEffect, useId, useRef, useState } from 'react';
import type { AiSettings } from '../../types/book';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { translate } from '../../lib/i18n';
import { Database, ExternalLink, MessageSquare, RefreshCw } from '../icons/IconfontIcons';
import { SelectMenu } from '../common/SelectMenu';
import { listChatModels } from '../../lib/ai/chatModels';
import { isLocalEmbeddingAddress, missingChatField, serviceOrigin, setEmbeddingEnabled, sharesChatOrigin } from '../../lib/ai/modelSettings';
import readerSkill from '../../../skills/plip/SKILL.md?raw';

interface AgentSettingsFieldsProps {
  settings: AiSettings;
  onChange: (change: SettingsChange<AiSettings>) => void;
  section?: 'chat' | 'embedding';
}

type ModelLookup = { baseUrl: string; apiKey: string } & (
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
  models?: string[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const invalidAddress = Boolean(address && value.trim() && !serviceOrigin(value));
  return (
    <div className="grid min-w-0 content-start gap-1 text-xs text-[var(--plip-ink-soft)]">
      <label htmlFor={id}>{label}</label>
      <div ref={anchorRef} className="relative">
        <input
          id={id}
          aria-describedby={invalidAddress ? `${id}-error` : undefined}
          type={secret ? 'password' : address ? 'url' : 'text'}
          aria-invalid={invalidAddress ? true : undefined}
          value={value}
          data-drawer-autofocus={focus || undefined}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          onChange={(event) => onChange(event.currentTarget.value)}
          className={`plip-profile-input h-9 w-full min-w-0 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[var(--plip-ink)] outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-invalid:outline-2 aria-invalid:outline-red-500 pointer-coarse:h-11 pointer-coarse:text-base ${models?.length ? 'pr-11' : ''}`}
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
        <span id={`${id}-error`} className="text-[11px] text-red-600">
          {translate("请输入完整的 HTTP 或 HTTPS 接口地址。")}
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
    <section aria-label={translate("外部 AI")} className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {showHeading && (
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <ExternalLink className="size-4 text-[var(--plip-ink-soft)]" />
            {translate("外部 AI")}
          </h3>
        )}
        <button type="button" onClick={copy} className="plip-settings-action min-h-8 cursor-pointer rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] pointer-coarse:min-h-11">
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
const choiceClass = 'plip-settings-action min-h-8 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)] pointer-coarse:min-h-11';

export function AgentSettingsFields({ settings, onChange, section }: AgentSettingsFieldsProps) {
  const embeddingEnabled = Boolean(settings.embeddingEnabled && settings.embeddingPreset && settings.embeddingPreset !== 'none');
  const missing = missingChatField(settings);
  const { baseUrl, apiKey } = settings;
  const [lookup, setLookup] = useState<ModelLookup>();
  const modelRequest = useRef<AbortController | null>(null);
  const currentLookup = lookup?.baseUrl === baseUrl && lookup.apiKey === apiKey ? lookup : undefined;
  const loadingModels = currentLookup?.phase === 'loading';
  const models = currentLookup?.phase === 'ready' ? currentLookup.models : [];

  useEffect(() => () => modelRequest.current?.abort(), [baseUrl, apiKey]);

  async function refreshModels() {
    modelRequest.current?.abort();
    const controller = new AbortController();
    modelRequest.current = controller;
    const connection = { baseUrl, apiKey };
    setLookup({ ...connection, phase: 'loading' });
    const timeout = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort();
      setLookup({ ...connection, phase: 'error', message: translate('获取模型超时，请重试。') });
    }, 10_000);
    try {
      const models = await listChatModels(connection, controller.signal);
      if (!controller.signal.aborted) setLookup({ ...connection, phase: 'ready', models });
    } catch (error) {
      if (!controller.signal.aborted) setLookup({ ...connection, phase: 'error', message: (error as Error).message });
    } finally {
      window.clearTimeout(timeout);
    }
  }

  return (
    <div className="@container/ai-settings min-w-0 space-y-4">
      {section !== 'embedding' && (
        <section aria-label={translate("对话模型")} className="grid min-w-0 gap-3">
          {!section && (
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <MessageSquare className="size-4 text-[var(--plip-ink-soft)]" />
              {translate("对话模型")}
            </h2>
          )}
          <div className={endpointFieldsClass}>
            <SettingField label={translate("接口地址")} value={settings.baseUrl} address focus={missing === 'baseUrl'}
              onChange={baseUrl => {
                setLookup(undefined);
                onChange(current => {
                  const previousOrigin = serviceOrigin(current.baseUrl);
                  return previousOrigin && previousOrigin !== serviceOrigin(baseUrl)
                    ? { baseUrl, apiKey: '' } : { baseUrl };
                });
              }} />
            <SettingField label={translate("模型名称")} value={settings.model} focus={missing === 'model'} models={models} onChange={model => onChange({ model })} />
            <SettingField label={translate("API Key（可选）")} value={settings.apiKey} secret onChange={apiKey => {
              setLookup(undefined);
              onChange({ apiKey });
            }} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={missing === 'baseUrl' || loadingModels}
              onClick={refreshModels}
              className="plip-settings-action inline-flex min-h-8 items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-50 pointer-coarse:min-h-11"
            >
              <RefreshCw className="size-4" />
              {loadingModels ? translate('读取中…') : translate('刷新模型')}
            </button>
            {currentLookup?.phase === 'error' && <p role="status" className="text-xs text-red-600 dark:text-red-400">{currentLookup.message}</p>}
          </div>
        </section>
      )}
      {section !== 'chat' && (
        <section aria-label={translate("语义增强检索（可选）")} className="grid min-w-0 gap-[var(--plip-profile-field-gap,0.75rem)]">
          <div className="grid gap-[var(--plip-profile-field-gap,0.75rem)]">
            {!section && (
              <h2 className="flex items-center gap-1.5 text-sm font-semibold">
                <Database className="size-4 text-[var(--plip-ink-soft)]" />
                {translate("语义增强检索（可选）")}
              </h2>
            )}
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={choiceClass} aria-pressed={!embeddingEnabled}
                onClick={() => onChange(current => setEmbeddingEnabled(current, false))}>
                {translate("本地检索")}
              </button>
              <button type="button" className={choiceClass} aria-pressed={embeddingEnabled}
                onClick={() => onChange(current => setEmbeddingEnabled(current, true))}>
                {translate("自定义向量接口")}
              </button>
            </div>
          </div>
          {embeddingEnabled && (
            <div className={endpointFieldsClass}>
              <SettingField label={translate("向量接口地址")} value={settings.embeddingBaseUrl ?? ''} address
                onChange={embeddingBaseUrl => {
                  onChange(current => {
                    const previousOrigin = serviceOrigin(current.embeddingBaseUrl);
                    return previousOrigin && previousOrigin !== serviceOrigin(embeddingBaseUrl)
                      ? { embeddingBaseUrl, embeddingApiKey: '', embeddingPreset: 'custom' }
                      : { embeddingBaseUrl };
                  });
                }} />
              <SettingField label={translate("向量模型")} value={settings.embeddingModel ?? ''} onChange={embeddingModel => onChange({ embeddingModel })} />
              <SettingField label={sharesChatOrigin(settings) && settings.embeddingPreset !== 'ollama'
                ? translate("Key（留空复用主 Key）")
                : settings.embeddingPreset === 'ollama' || isLocalEmbeddingAddress(settings.embeddingBaseUrl)
                  ? translate("向量 API Key（可选）") : translate("向量 API Key")} value={settings.embeddingApiKey ?? ''} secret onChange={embeddingApiKey => onChange({ embeddingApiKey })} />
            </div>
          )}
        </section>
      )}
      {!section && <ExternalAiSettings />}
    </div>
  );
}
