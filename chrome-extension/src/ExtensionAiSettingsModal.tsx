import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../src/components/common/Button';
import { SegmentedControl } from '../../src/components/common/SegmentedControl';
import { SelectMenu, type SelectMenuOption } from '../../src/components/common/SelectMenu';
import { ProviderLogo, type ProviderBrand } from '../../src/components/icons/ProviderLogo';
import { SecretInput } from '../../src/components/profile/SecretInput';
import { TranslationOfflineResources } from '../../src/components/profile/OfflineResourceList';
import {
  READER_CONTROL_BODY,
  READER_CONTROL_SECTION,
  READER_CONTROL_TITLE,
  ReaderControlDrawer,
} from '../../src/components/reader/ReaderControlDrawer';
import {
  Check,
  Download,
  Globe,
  Layers,
  Loader2,
  Palette,
  RefreshCw,
  Sliders,
  Sparkles,
} from '../../src/components/icons/IconfontIcons';
import { listChatModels } from '../../src/lib/ai/chatModels';
import { apiChatProvider, chatEndpoint, chatProviderPresets } from '../../src/lib/ai/chatProviders';
import { missingChatField, serviceOrigin } from '../../src/lib/ai/modelSettings';
import {
  setDownloadRoute,
  useDownloadRoute,
  type DownloadRoute,
} from '../../src/lib/downloadRoute';
import {
  setLanguagePreference,
  translate,
  useLanguageOptions,
  useLanguagePreference,
  type LanguagePreference,
} from '../../src/lib/i18n';
import { triggerHaptic } from '../../src/lib/native/haptics';
import {
  ACCENT_COLORS,
  DEFAULT_AI_SETTINGS,
  SHELL_PALETTES,
  type AccentColor,
  type AiSettings,
  type ApiChatProvider,
  type ModelEndpoint,
  type ReaderSettings,
  type ShellPalette,
} from '../../src/types/book';
import { extText } from './extI18n';

type SelectedProvider = ApiChatProvider | 'compatible';
export type ExtensionSettingsTab = 'ai' | 'preferences';

const CHAT_PROVIDER_BRANDS: Record<ApiChatProvider, ProviderBrand> = {
  'openai-api': 'openai',
  'deepseek-api': 'deepseek',
  'qwen-api': 'qwen',
  'glm-api': 'glm',
  'kimi-api': 'kimi',
  'gemini-api': 'gemini',
  'claude-api': 'claude',
  'minimax-api': 'minimax',
  'mistral-api': 'mistral',
};

const PROVIDER_ORDER: ReadonlyArray<ApiChatProvider> = [
  'openai-api',
  'deepseek-api',
  'qwen-api',
  'glm-api',
  'kimi-api',
  'gemini-api',
  'claude-api',
  'minimax-api',
  'mistral-api',
];

function swatchCheckColor(hex: string): '#151515' | '#fff' {
  const value = parseInt(hex.slice(1), 16);
  const luminance =
    (((value >> 16) & 255) * 0.2126 + ((value >> 8) & 255) * 0.7152 + (value & 255) * 0.0722) / 255;
  return luminance > 0.62 ? '#151515' : '#fff';
}

const ACCENT_SWATCHES = ACCENT_COLORS.map((color) => ({
  ...color,
  lightCheckColor: swatchCheckColor(color.light),
  darkCheckColor: swatchCheckColor(color.dark),
}));

export function createEmptyExtensionAiSettings(): AiSettings {
  return {
    ...DEFAULT_AI_SETTINGS,
    chatProvider: 'openai-api',
    baseUrl: '',
    apiKey: '',
    model: '',
    savedChatProviders: {},
  };
}

interface ExtensionAiSettingsModalProps {
  initialTab?: ExtensionSettingsTab;
  settings: ReaderSettings;
  aiSettings: AiSettings;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
  onSaveAi: (next: AiSettings) => void;
  onClose: () => void;
}

export function ExtensionAiSettingsModal({
  initialTab = 'ai',
  settings,
  aiSettings,
  onUpdateSettings,
  onSaveAi,
  onClose,
}: ExtensionAiSettingsModalProps) {
  const [activeTab, setActiveTab] = useState<ExtensionSettingsTab>(initialTab);
  const [bodyScrolled, setBodyScrolled] = useState(false);

  const initialProvider: SelectedProvider = apiChatProvider(aiSettings.chatProvider) ?? 'compatible';
  const initialEndpoint: ModelEndpoint = initialProvider === 'compatible'
    ? {
        baseUrl: aiSettings.baseUrl || 'http://127.0.0.1:11434/v1',
        model: aiSettings.model || '',
        apiKey: aiSettings.apiKey || '',
      }
    : chatEndpoint(aiSettings, initialProvider);

  const [provider, setProvider] = useState<SelectedProvider>(initialProvider);
  const [baseUrl, setBaseUrl] = useState(initialEndpoint.baseUrl);
  const [model, setModel] = useState(initialEndpoint.model);
  const [apiKey, setApiKey] = useState(initialEndpoint.apiKey);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelFetchError, setModelFetchError] = useState('');

  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const baseUrlId = useId();
  const modelId = useId();
  const apiKeyId = useId();

  const languagePref = useLanguagePreference();
  const languageOptions = useLanguageOptions();
  const downloadRoute = useDownloadRoute();

  const providerMenuOptions = useMemo<SelectMenuOption<SelectedProvider>[]>(() => [
    ...PROVIDER_ORDER.map((id) => {
      const brand = CHAT_PROVIDER_BRANDS[id];
      return {
        value: id as SelectedProvider,
        label: chatProviderPresets[id].label,
        icon: <ProviderLogo brand={brand} />,
        className: `plip-provider-option plip-brand-${brand}`,
      };
    }),
    {
      value: 'compatible',
      label: extText('自定义兼容接口'),
      icon: <Sliders className="size-3.5 text-[var(--plip-ink-muted)]" aria-hidden="true" />,
    },
  ], []);

  const activePreset = provider === 'compatible' ? null : chatProviderPresets[provider];
  const candidateModels = useMemo(() => {
    const set = new Set<string>([...fetchedModels, ...(activePreset?.models ?? [])]);
    if (model.trim()) set.add(model.trim());
    return [...set];
  }, [activePreset?.models, fetchedModels, model]);

  const invalidAddress = Boolean(baseUrl.trim() && !serviceOrigin(baseUrl));
  const aiConfigured = missingChatField(aiSettings) === null;
  const effectiveDark = settings.theme === 'dark';

  const handleSelectProvider = (next: SelectedProvider) => {
    triggerHaptic('selection');
    setProvider(next);
    setFetchedModels([]);
    setModelFetchError('');
    if (next === 'compatible') {
      const isCustomCurrently = !apiChatProvider(aiSettings.chatProvider);
      setBaseUrl(isCustomCurrently && aiSettings.baseUrl ? aiSettings.baseUrl : 'http://127.0.0.1:11434/v1');
      setModel(isCustomCurrently ? aiSettings.model : 'qwen2.5:7b');
      setApiKey(isCustomCurrently ? aiSettings.apiKey : '');
      return;
    }
    const existing = aiSettings.savedChatProviders?.[next];
    const preset = chatProviderPresets[next];
    setBaseUrl(existing?.baseUrl || preset.bases[0]);
    setModel(existing?.model || preset.models[0]);
    setApiKey(existing?.apiKey || '');
  };

  const handleFetchModels = async () => {
    if (fetchingModels) return;
    const trimmedBase = baseUrl.trim().replace(/\/+$/, '');
    if (!serviceOrigin(trimmedBase)) {
      setModelFetchError(translate('请输入完整的服务地址（以 http:// 或 https:// 开头）。'));
      return;
    }
    setFetchingModels(true);
    setModelFetchError('');
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const list = await listChatModels(
        {
          baseUrl: trimmedBase,
          apiKey: apiKey.trim(),
          model: model.trim(),
        },
        controller.signal,
        provider === 'compatible' ? undefined : provider,
      );
      setFetchedModels(list);
      if (list.length > 0 && !model.trim()) {
        setModel(list[0]!);
      }
      if (list.length === 0) {
        setModelFetchError(translate('接口没有返回可用模型。'));
      }
    } catch (err) {
      setModelFetchError(err instanceof Error ? err.message : extText('拉取模型列表失败'));
    } finally {
      window.clearTimeout(timeoutId);
      setFetchingModels(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const cleanedEndpoint: ModelEndpoint = {
      baseUrl: baseUrl.trim().replace(/\/+$/, ''),
      model: model.trim(),
      apiKey: apiKey.trim(),
    };

    if (provider === 'compatible') {
      onSaveAi({
        ...aiSettings,
        chatProvider: 'compatible',
        ...cleanedEndpoint,
      });
    } else {
      onSaveAi({
        ...aiSettings,
        chatProvider: provider,
        ...cleanedEndpoint,
        savedChatProviders: {
          ...aiSettings.savedChatProviders,
          [provider]: cleanedEndpoint,
        },
      });
    }
    onClose();
  };

  return (
    <ReaderControlDrawer
      title={extText('偏好与 AI 设置')}
      width="sm:max-w-[400px]"
      onClose={onClose}
    >
      {/* Latest Plip V4 sliding pill tab bar (matches ReaderTranslationPanel) */}
      <div className="shrink-0 bg-[var(--plip-surface)] px-5 pt-2 pb-2.5">
        <div
          role="tablist"
          aria-label={extText('偏好与 AI 设置')}
          className="relative grid w-full grid-cols-2"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-1/2 px-0.5 transition-transform duration-200 ease-out"
            style={{ transform: `translate3d(${activeTab === 'preferences' ? '100%' : '0%'}, 0, 0)` }}
          >
            <span className="block h-full w-full rounded-full bg-[var(--plip-card-bg)] shadow-[var(--plip-elev-card)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]" />
          </span>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ai'}
            onClick={() => {
              triggerHaptic('selection');
              setActiveTab('ai');
              setBodyScrolled(false);
            }}
            className={`plip-nav-hit relative z-[1] flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2 text-[12.5px] transition-colors ${
              activeTab === 'ai'
                ? 'font-semibold text-[var(--plip-accent)]'
                : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{extText('AI 翻译模型')}</span>
            {aiConfigured && (
              <span className="size-[5px] shrink-0 rounded-full bg-[var(--plip-success)]" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'preferences'}
            onClick={() => {
              triggerHaptic('selection');
              setActiveTab('preferences');
              setBodyScrolled(false);
            }}
            className={`plip-nav-hit relative z-[1] flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2 text-[12.5px] transition-colors ${
              activeTab === 'preferences'
                ? 'font-semibold text-[var(--plip-accent)]'
                : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            <Palette className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{extText('外观与偏好')}</span>
          </button>
        </div>
      </div>

      <div
        data-scrolled={bodyScrolled ? 'true' : 'false'}
        style={{ '--plip-mask-bottom': '20px' } as React.CSSProperties}
        className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
      >
        {activeTab === 'ai' ? (
          <form
            onSubmit={handleSubmit}
            onScroll={(e) => setBodyScrolled(e.currentTarget.scrollTop > 4)}
            className={`${READER_CONTROL_BODY} space-y-1`}
          >
            <section className={READER_CONTROL_SECTION}>
              <p className="rounded-xl bg-[var(--plip-surface-muted)] px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
                {extText('无需配置即可直接使用本地离线翻译（Bergamot）、中文拼音与英文自然拼读；如需 AI 精读或大模型翻译，可在此填入自己的 API Key 或本地 Ollama 地址。')}
              </p>
            </section>

            <section className={READER_CONTROL_SECTION}>
              <div className="space-y-3">
                <div className="plip-set-kv">
                  <span className="plip-set-kv-label">{extText('服务商')}</span>
                  <SelectMenu<SelectedProvider>
                    label={extText('服务商')}
                    size="md"
                    value={provider}
                    options={providerMenuOptions}
                    onChange={handleSelectProvider}
                    className="w-full"
                  />
                </div>

                {activePreset && activePreset.bases.length > 1 && (
                  <div className="plip-set-kv">
                    <span className="plip-set-kv-label">{extText('接口区域')}</span>
                    <SegmentedControl<string>
                      size="sm"
                      fullWidth
                      ariaLabel={extText('接口区域')}
                      value={baseUrl.trim()}
                      onChange={setBaseUrl}
                      options={activePreset.bases.map((candidate) => ({
                        value: candidate,
                        label: new URL(candidate).hostname,
                      }))}
                    />
                  </div>
                )}

                <div className="plip-set-kv">
                  <label htmlFor={baseUrlId} className="plip-set-kv-label">
                    {extText('服务地址')}
                  </label>
                  <div className="min-w-0 space-y-1">
                    <input
                      id={baseUrlId}
                      type="url"
                      value={baseUrl}
                      readOnly={Boolean(activePreset && activePreset.bases.length === 1)}
                      placeholder="https://api.openai.com/v1"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      autoComplete="off"
                      aria-invalid={invalidAddress || undefined}
                      onChange={(event) => setBaseUrl(event.currentTarget.value)}
                      className="plip-settings-field read-only:opacity-75"
                    />
                    {invalidAddress && (
                      <span className="block text-[11.5px] text-[var(--plip-danger)]">
                        {translate('请输入完整的服务地址（以 http:// 或 https:// 开头）。')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="plip-set-kv">
                  <label htmlFor={apiKeyId} className="plip-set-kv-label">
                    API Key
                  </label>
                  <SecretInput
                    id={apiKeyId}
                    value={apiKey}
                    placeholder={provider === 'compatible' ? extText('本地 Ollama 等免密钥接口可留空') : '••••••••'}
                    onChange={setApiKey}
                  />
                </div>

                <div className="plip-set-kv">
                  <label htmlFor={modelId} className="plip-set-kv-label">
                    {extText('模型名称')}
                  </label>
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <div ref={modelAnchorRef} className="relative min-w-0 flex-1">
                        <input
                          id={modelId}
                          type="text"
                          value={model}
                          placeholder={activePreset?.models[0] ?? translate('选择模型')}
                          spellCheck={false}
                          autoCapitalize="none"
                          autoCorrect="off"
                          autoComplete="off"
                          onChange={(event) => setModel(event.currentTarget.value)}
                          className={`plip-settings-field ${candidateModels.length > 0 ? 'pr-[var(--plip-control-h-md)]' : ''}`}
                        />
                        {candidateModels.length > 0 && (
                          <SelectMenu
                            label={translate('选择模型')}
                            size="md"
                            value={model}
                            options={candidateModels.map((item) => ({ value: item, label: item }))}
                            onChange={setModel}
                            iconOnly
                            anchorRef={modelAnchorRef}
                            className="absolute inset-y-0 right-0 h-full w-[var(--plip-control-h-md)] rounded-l-none rounded-r-[var(--plip-control-radius-md)]"
                          />
                        )}
                      </div>
                      <Button
                        variant="secondary"
                        size="md"
                        iconOnly
                        disabled={fetchingModels}
                        onClick={() => void handleFetchModels()}
                        title={extText('刷新可用模型列表')}
                        aria-label={extText('刷新可用模型列表')}
                      >
                        {fetchingModels ? (
                          <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                    {modelFetchError && (
                      <p role="alert" className="text-[11.5px] leading-relaxed text-[var(--plip-danger)]">
                        {modelFetchError}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </section>

            <section className={`${READER_CONTROL_SECTION} flex justify-end pt-4`}>
              <Button type="submit" variant="primary" size="md" className="px-5">
                {extText('保存设置')}
              </Button>
            </section>
          </form>
        ) : (
          <div
            onScroll={(e) => setBodyScrolled(e.currentTarget.scrollTop > 4)}
            className={`${READER_CONTROL_BODY} space-y-2`}
          >
            {/* Accent Color & Shell Palette — matches ProfileStatsView V4 */}
            <section className={READER_CONTROL_SECTION}>
              <h3 className={READER_CONTROL_TITLE}>
                <Palette className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate('外观')}</span>
              </h3>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--plip-ink)]">
                    {extText('强调色')}
                  </span>
                  <div role="radiogroup" aria-label={extText('强调色')} className="flex flex-wrap items-center gap-2">
                    {ACCENT_SWATCHES.map((color) => {
                      const selected = settings.accent === color.id;
                      const fill = effectiveDark ? color.dark : color.light;
                      const checkColor = effectiveDark ? color.darkCheckColor : color.lightCheckColor;
                      return (
                        <button
                          key={color.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={translate(color.label)}
                          title={translate(color.label)}
                          onClick={() => {
                            triggerHaptic('selection');
                            onUpdateSettings({ accent: color.id as AccentColor });
                          }}
                          className="grid size-5.5 cursor-pointer place-items-center rounded-full shadow-[var(--plip-elev-ctrl)] transition hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)]"
                          style={{ background: fill }}
                        >
                          {selected && <Check className="size-3" style={{ color: checkColor }} />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--plip-ink)]">
                    <Layers className="size-3.5 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                    <span>{translate('界面色系')}</span>
                  </span>
                  <SegmentedControl<ShellPalette>
                    ariaLabel={translate('界面色系')}
                    size="sm"
                    value={settings.shellPalette ?? 'slate'}
                    onChange={(shellPalette) => onUpdateSettings({ shellPalette })}
                    options={SHELL_PALETTES.map((option) => ({
                      value: option.id,
                      label: translate(option.label),
                    }))}
                  />
                </div>

                <div className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--plip-ink)]">
                    <Globe className="size-3.5 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                    <span>{extText('界面语言')}</span>
                  </span>
                  <SelectMenu<LanguagePreference>
                    label={extText('界面语言')}
                    size="sm"
                    value={languagePref}
                    onChange={setLanguagePreference}
                    options={languageOptions.map((item) => ({
                      value: item.value,
                      label: item.label,
                    }))}
                  />
                </div>
              </div>
            </section>

            {/* Offline Bergamot Mirror Route & Cached Packs */}
            <section className={READER_CONTROL_SECTION}>
              <h3 className={READER_CONTROL_TITLE}>
                <Download className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{extText('离线翻译资源')}</span>
              </h3>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[13px] font-medium text-[var(--plip-ink)]">
                  {extText('下载线路')}
                </span>
                <SegmentedControl<DownloadRoute>
                  ariaLabel={extText('下载线路')}
                  size="sm"
                  value={downloadRoute}
                  onChange={setDownloadRoute}
                  options={[
                    { value: 'auto', label: extText('自动') },
                    { value: 'cn', label: extText('国内镜像') },
                    { value: 'official', label: extText('官方源') },
                  ]}
                />
              </div>

              <div className="pt-1">
                <TranslationOfflineResources
                  translation={null}
                  translationProgress={null}
                  onRemoveTranslation={async () => {}}
                />
              </div>
            </section>
          </div>
        )}
      </div>
    </ReaderControlDrawer>
  );
}
