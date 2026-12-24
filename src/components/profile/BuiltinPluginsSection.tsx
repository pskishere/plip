import { translate } from '../../lib/i18n';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import { BUILTIN_PLUGINS } from '../../plugins/builtin';
import { Sliders } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

function SwitchToggle({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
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
  );
}

export function BuiltinPluginsSection({
  prefs,
  onChange,
}: {
  prefs: BuiltinPluginPrefs;
  onChange: (patch: Partial<BuiltinPluginPrefs>) => void;
}) {
  return (
    <SettingsModule
      icon={Sliders}
      label={translate('内置插件')}
      titleId="plip-settings-builtin-plugins"
    >
      <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
        {translate('关闭内置插件仅隐藏界面入口并停用对应工具，不会删除任何已保存的笔记、书签或对话数据。')}
      </p>

      <div className="space-y-2">
        {BUILTIN_PLUGINS.map((plugin) => {
          const Icon = plugin.icon;
          const name = translate(plugin.name);
          return (
            <div
              key={plugin.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <Icon className="mt-0.5 size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold text-[var(--plip-ink)]">{name}</span>
                    <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--plip-ink-muted)]">
                      {plugin.id}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                    {translate(plugin.description)}
                  </p>
                </div>
              </div>
              <SwitchToggle
                checked={prefs[plugin.prefKey]}
                label={name}
                onChange={(enabled) => onChange({ [plugin.prefKey]: enabled })}
              />
            </div>
          );
        })}
      </div>
    </SettingsModule>
  );
}
