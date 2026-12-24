import { translate } from '../../lib/i18n';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import { Bot, Highlighter, Sliders } from '../icons/IconfontIcons';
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
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <Highlighter className="mt-0.5 size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-[var(--plip-ink)]">{translate('笔记')}</span>
                <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--plip-ink-muted)]">
                  feature.notes
                </span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('划线、想法、笔记中心与 AI 笔记工具；关闭后保留所有本地与云端笔记。')}
              </p>
            </div>
          </div>
          <SwitchToggle
            checked={prefs.notes}
            label={translate('笔记')}
            onChange={(notes) => onChange({ notes })}
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <Bot className="mt-0.5 size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-[var(--plip-ink)]">{translate('AI 助手')}</span>
                <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--plip-ink-muted)]">
                  feature.ai
                </span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('AI 对话、阅读问书与上下文解读；关闭后隐藏相关入口并保留模型配置。')}
              </p>
            </div>
          </div>
          <SwitchToggle
            checked={prefs.ai}
            label={translate('AI 助手')}
            onChange={(ai) => onChange({ ai })}
          />
        </div>
      </div>
    </SettingsModule>
  );
}
