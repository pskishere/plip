import { translate } from '../../lib/i18n';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import { BUILTIN_PLUGINS } from '../../plugins/builtin';
import { Switch } from '../common/Switch';
import { Sliders } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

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
      <div className="plip-set-list" data-dividers="true" data-inset="icon">
        {BUILTIN_PLUGINS.map((plugin) => {
          const Icon = plugin.icon;
          const name = translate(plugin.name);
          const tone = plugin.id === 'feature.notes' ? 'amber' : 'violet';
          return (
            <label
              key={plugin.id}
              className="plip-set-row cursor-pointer select-none"
              data-nowrap="true"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span className="plip-set-app-ico" data-tone={tone} aria-hidden="true">
                  <Icon className="size-full" />
                </span>
                <span className="min-w-0 flex-1 text-[12.5px] font-medium text-[var(--plip-ink)]">
                  {name}
                </span>
              </div>
              <Switch
                checked={prefs[plugin.prefKey]}
                aria-label={name}
                onCheckedChange={(enabled) => onChange({ [plugin.prefKey]: enabled })}
              />
            </label>
          );
        })}
      </div>
    </SettingsModule>
  );
}
