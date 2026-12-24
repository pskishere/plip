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
import { Drawer, DrawerHeader } from '../common/Drawer';
import { Check, Loader2, Sliders } from '../icons/IconfontIcons';

export interface PluginSettingsDrawerProps {
  plugin: InstalledPluginInfo;
  onClose: () => void;
}

/**
 * Auto-generated settings drawer for any `.plipx` plugin declaring `manifest.settings`.
 * Non-secret fields persist to isolated plugin KV; `type: "secret"` fields are written
 * straight to the Rust AES-256-GCM vault and never echoed back in plaintext.
 */
export function PluginSettingsDrawer({ plugin, onClose }: PluginSettingsDrawerProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const fields: ReadonlyArray<PluginSettingField> = manifest.settings ?? [];
  const displayName = resolvePluginDisplayName(manifest, locale);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [values, setValues] = useState<PluginSettingValues>({});
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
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
        if (mountedRef.current) setError(translate('保存配置失败。'));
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
    <Drawer label={translate('插件配置')} width="sm:max-w-md" onClose={onClose}>
      <DrawerHeader
        title={`${displayName} · ${translate('插件配置')}`}
        icon={<Sliders className="size-4 text-[var(--plip-accent)]" aria-hidden="true" />}
        onClose={onClose}
      />

      <form onSubmit={(event) => void handleSave(event)} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain p-4 text-xs">
          {error && (
            <p role="alert" className="rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--plip-danger)]">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="flex items-center gap-1.5 rounded-xl bg-[var(--plip-accent-soft)]/60 px-3 py-2 text-[11.5px] text-[var(--plip-accent)]">
              <Check className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{notice}</span>
            </p>
          )}

          {loading ? (
            <div className="flex items-center gap-2 py-6 text-[var(--plip-ink-muted)]">
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              <span>{translate('正在加载…')}</span>
            </div>
          ) : (
            fields.map((field) => {
              const label = resolvePluginText(field.label, locale, manifest.locales);
              const desc = field.description
                ? resolvePluginText(field.description, locale, manifest.locales)
                : undefined;
              const placeholder = field.placeholder
                ? resolvePluginText(field.placeholder, locale, manifest.locales)
                : undefined;

              if (field.type === 'boolean') {
                const checked = Boolean(values[field.key] ?? field.default ?? false);
                return (
                  <div
                    key={field.key}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--plip-ink)]">{label}</div>
                      {desc && <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">{desc}</p>}
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={label}
                      onClick={() => setValues((prev) => ({ ...prev, [field.key]: !checked }))}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                        checked ? 'bg-[var(--plip-accent)]' : 'bg-[var(--plip-border-strong)]/60'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </div>
                );
              }

              if (field.type === 'secret') {
                const hasSaved = savedSecretKeys.has(field.key);
                return (
                  <div key={field.key} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor={`plip-setting-${field.key}`} className="font-medium text-[var(--plip-ink)]">
                        {label}
                      </label>
                      {hasSaved && (
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                            {translate('已配置')}
                          </span>
                          <button
                            type="button"
                            disabled={clearingKey !== null || saving}
                            onClick={() => void handleClearSecret(field.key)}
                            className="cursor-pointer text-[11px] font-medium text-[var(--plip-danger)] hover:underline disabled:opacity-50"
                          >
                            {translate('清除密钥')}
                          </button>
                        </div>
                      )}
                    </div>
                    <input
                      id={`plip-setting-${field.key}`}
                      type="password"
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
                      className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                    />
                    {desc && <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">{desc}</p>}
                  </div>
                );
              }

              if (field.type === 'select') {
                const currentVal = String(
                  values[field.key] ?? field.default ?? field.options?.[0]?.value ?? '',
                );
                return (
                  <div key={field.key} className="space-y-1.5">
                    <label htmlFor={`plip-setting-${field.key}`} className="block font-medium text-[var(--plip-ink)]">
                      {label}
                    </label>
                    <select
                      id={`plip-setting-${field.key}`}
                      value={currentVal}
                      onChange={(event) =>
                        setValues((prev) => ({ ...prev, [field.key]: event.target.value }))
                      }
                      className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)]"
                    >
                      {(field.options ?? []).map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {resolvePluginText(opt.label, locale, manifest.locales)}
                        </option>
                      ))}
                    </select>
                    {desc && <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">{desc}</p>}
                  </div>
                );
              }

              if (field.type === 'number') {
                const numVal = values[field.key] ?? field.default ?? '';
                return (
                  <div key={field.key} className="space-y-1.5">
                    <label htmlFor={`plip-setting-${field.key}`} className="block font-medium text-[var(--plip-ink)]">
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
                      className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                    />
                    {desc && <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">{desc}</p>}
                  </div>
                );
              }

              return (
                <div key={field.key} className="space-y-1.5">
                  <label htmlFor={`plip-setting-${field.key}`} className="block font-medium text-[var(--plip-ink)]">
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
                    className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                  />
                  {desc && <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">{desc}</p>}
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--plip-border)] px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="h-8 cursor-pointer rounded-lg px-3 text-xs font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            {translate('关闭')}
          </button>
          <button
            type="submit"
            disabled={loading || saving}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3.5 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            <span>{translate('保存')}</span>
          </button>
        </div>
      </form>
    </Drawer>
  );
}
