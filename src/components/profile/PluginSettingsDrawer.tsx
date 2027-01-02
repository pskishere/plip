import { useEffect, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  resolvePluginDisplayName,
  resolvePluginText,
  type PluginSettingField,
  type PluginSettingValues,
} from '../../core/plugins/sourceProtocol';
import {
  listPluginSettingSecretKeys,
  loadPluginSettings,
  removePluginSettingSecret,
  savePluginSettings,
  setPluginSettingSecret,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Badge } from '../common/Badge';
import { SelectMenu } from '../common/SelectMenu';
import { Switch } from '../common/Switch';
import { Check, Eye, EyeOff, Loader2, Sliders, X } from '../icons/IconfontIcons';

export interface PluginSettingsPanelProps {
  plugin: InstalledPluginInfo;
  onClose: () => void;
}

const EMPTY_FIELDS: ReadonlyArray<PluginSettingField> = Object.freeze([]);

/**
 * Inline settings panel for any `.plipx` plugin declaring `manifest.settings`.
 * Non-secret fields persist to isolated plugin KV; `type: "secret"` fields are written
 * straight to the Rust AES-256-GCM vault and never echoed back in plaintext.
 */
export function PluginSettingsPanel({ plugin, onClose }: PluginSettingsPanelProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const fields: ReadonlyArray<PluginSettingField> = manifest.settings ?? EMPTY_FIELDS;
  const displayName = resolvePluginDisplayName(manifest, locale);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [values, setValues] = useState<PluginSettingValues>({});
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [savedSecretKeys, setSavedSecretKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [clearingKey, setClearingKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setLoading(true);
    setError('');
    setNotice('');
    void Promise.all([
      loadPluginSettings(manifest.id, fields),
      listPluginSettingSecretKeys(manifest.id).catch(() => []),
    ])
      .then(([loadedValues, secretKeys]) => {
        if (!mountedRef.current) return;
        setValues(loadedValues);
        setSavedSecretKeys(new Set(secretKeys));
      })
      .catch(() => {
        if (mountedRef.current) setError(translate('加载配置失败。'));
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
    return () => {
      mountedRef.current = false;
    };
  }, [fields, manifest.id]);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const nonSecretFields = fields.filter((field) => field.type !== 'secret');
      if (nonSecretFields.length > 0) {
        await savePluginSettings(manifest.id, values, nonSecretFields);
      }
      const nextSecrets = new Set(savedSecretKeys);
      for (const field of fields) {
        if (field.type !== 'secret') continue;
        const entered = (secretInputs[field.key] ?? '').trim();
        if (!entered) continue;
        await setPluginSettingSecret(manifest.id, field.key, entered);
        nextSecrets.add(field.key);
      }
      if (!mountedRef.current) return;
      setSavedSecretKeys(nextSecrets);
      setSecretInputs({});
      setNotice(translate('已保存配置'));
    } catch {
      if (mountedRef.current) setError(translate('保存配置失败。'));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleClearSecret = async (key: string) => {
    if (clearingKey || saving) return;
    setClearingKey(key);
    setError('');
    setNotice('');
    try {
      await removePluginSettingSecret(manifest.id, key);
      if (!mountedRef.current) return;
      setSavedSecretKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setSecretInputs((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch {
      if (mountedRef.current) setError(translate('保存配置失败。'));
    } finally {
      if (mountedRef.current) setClearingKey(null);
    }
  };

  return (
    <div className="plip-set-inset-box plip-plugin-settings-panel mt-3.5 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-[var(--plip-ink)]">
          <Sliders className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          <span className="truncate">{`${displayName} · ${translate('插件配置')}`}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={translate('关闭')}
          className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          <X aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={(event) => void handleSave(event)} className="space-y-4">
        <div className="space-y-3.5">
          {error && (
            <p role="alert" className="rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-[12px] text-[var(--plip-danger)]">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="flex items-center gap-1.5 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-[12px] text-[var(--plip-accent)]">
              <Check className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{notice}</span>
            </p>
          )}

          {loading ? (
            <div className="flex items-center gap-2 py-5 text-[12.5px] text-[var(--plip-ink-muted)]">
              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              <span>{translate('正在加载…')}</span>
            </div>
          ) : (
            fields.map((field) => {
              const label = resolvePluginText(field.label, locale, manifest.locales);
              const placeholder = field.placeholder
                ? resolvePluginText(field.placeholder, locale, manifest.locales)
                : undefined;

              if (field.type === 'boolean') {
                const checked = Boolean(values[field.key] ?? field.default ?? false);
                return (
                  <label
                    key={field.key}
                    className="plip-set-row cursor-pointer py-0.5 select-none"
                    data-nowrap="true"
                  >
                    <span className="plip-set-kv-label min-w-0 flex-1">
                      {label}
                    </span>
                    <Switch
                      checked={checked}
                      aria-label={label}
                      onCheckedChange={(next) => setValues((prev) => ({ ...prev, [field.key]: next }))}
                    />
                  </label>
                );
              }

              if (field.type === 'secret') {
                const hasSaved = savedSecretKeys.has(field.key);
                const revealed = Boolean(revealedSecrets[field.key]);
                return (
                  <div
                    key={field.key}
                    className="plip-plugin-field"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <label
                        htmlFor={`plip-setting-${field.key}`}
                        className="plip-set-kv-label"
                      >
                        {label}
                      </label>
                      {hasSaved && (
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge tone="success">
                            {translate('已配置')}
                          </Badge>
                          <button
                            type="button"
                            disabled={clearingKey !== null || saving}
                            onClick={() => void handleClearSecret(field.key)}
                            className="plip-nav-hit relative cursor-pointer text-[11.5px] font-medium text-[var(--plip-danger)] hover:underline disabled:opacity-50"
                          >
                            {translate('清除密钥')}
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="plip-settings-secret">
                      <input
                        id={`plip-setting-${field.key}`}
                        type={revealed ? 'text' : 'password'}
                        autoComplete="off"
                        spellCheck={false}
                        value={secretInputs[field.key] ?? ''}
                        onChange={(event) =>
                          setSecretInputs((prev) => ({ ...prev, [field.key]: event.target.value }))
                        }
                        placeholder={
                          hasSaved
                            ? translate('已安全保存（留空则保持不变）')
                            : placeholder ?? ''
                        }
                        data-size="lg"
                        className="plip-settings-field pr-[var(--plip-control-h-lg)]"
                      />
                      <button
                        type="button"
                        aria-label={revealed ? translate('隐藏') : translate('显示')}
                        aria-pressed={revealed}
                        onClick={() =>
                          setRevealedSecrets((prev) => ({ ...prev, [field.key]: !prev[field.key] }))
                        }
                        className="w-[var(--plip-control-h-lg)]"
                      >
                        {revealed ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
                      </button>
                    </div>
                  </div>
                );
              }

              if (field.type === 'select') {
                const options = (field.options ?? []).map((opt) => ({
                  value: opt.value,
                  label: resolvePluginText(opt.label, locale, manifest.locales),
                }));
                const currentVal = String(
                  values[field.key] ?? field.default ?? field.options?.[0]?.value ?? '',
                );
                return (
                  <div
                    key={field.key}
                    className="plip-plugin-field"
                  >
                    <label
                      htmlFor={`plip-setting-${field.key}`}
                      className="plip-set-kv-label min-w-0"
                    >
                      {label}
                    </label>
                    <SelectMenu<string>
                      id={`plip-setting-${field.key}`}
                      label={label}
                      size="lg"
                      value={currentVal}
                      options={options}
                      onChange={(nextValue) =>
                        setValues((prev) => ({ ...prev, [field.key]: nextValue }))
                      }
                      className="plip-settings-select plip-provider-select w-full justify-between"
                    />
                  </div>
                );
              }

              if (field.type === 'number') {
                const numVal = values[field.key] ?? field.default ?? '';
                return (
                  <div key={field.key} className="plip-set-row" data-nowrap="true">
                    <label
                      htmlFor={`plip-setting-${field.key}`}
                      className="plip-set-kv-label min-w-0 flex-1"
                    >
                      {label}
                    </label>
                    <input
                      id={`plip-setting-${field.key}`}
                      type="number"
                      min={field.min}
                      max={field.max}
                      value={String(numVal)}
                      placeholder={placeholder}
                      onChange={(event) => {
                        const raw = event.target.value;
                        if (raw === '') {
                          setValues((prev) => {
                            const next = { ...prev };
                            delete next[field.key];
                            return next;
                          });
                          return;
                        }
                        const parsed = Number(raw);
                        if (Number.isFinite(parsed)) {
                          setValues((prev) => ({ ...prev, [field.key]: parsed }));
                        }
                      }}
                      data-size="lg"
                      className="plip-settings-field !w-24 shrink-0 text-center tabular-nums"
                    />
                  </div>
                );
              }

              return (
                <div
                  key={field.key}
                  className="plip-plugin-field"
                >
                  <label
                    htmlFor={`plip-setting-${field.key}`}
                    className="plip-set-kv-label min-w-0"
                  >
                    {label}
                  </label>
                  <input
                    id={`plip-setting-${field.key}`}
                    type={field.type === 'url' ? 'url' : 'text'}
                    spellCheck={false}
                    value={String(values[field.key] ?? field.default ?? '')}
                    placeholder={placeholder}
                    onChange={(event) =>
                      setValues((prev) => ({ ...prev, [field.key]: event.target.value }))
                    }
                    data-size="lg"
                    className="plip-settings-field"
                  />
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            data-variant="ghost"
            data-size="md"
            className="plip-btn plip-nav-hit relative"
          >
            {translate('关闭')}
          </button>
          <button
            type="submit"
            disabled={loading || saving}
            data-variant="primary"
            data-size="md"
            className="plip-btn plip-press-control plip-nav-hit relative gap-1.5 px-4"
          >
            {saving && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
            <span>{translate('保存')}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
