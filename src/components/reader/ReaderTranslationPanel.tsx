import { translate, useLocale } from '../../lib/i18n';
import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import { Drawer, DrawerHeader } from '../common/Drawer';

export function ReaderTranslationPanel({
  translation, narrationLanguage, canListenToTranslation, onListen, onClose, onOpenAiSettings,
}: {
  translation: ReturnType<typeof useBookTranslation>;
  narrationLanguage?: TranslationLanguage | null;
  canListenToTranslation: boolean;
  onListen?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
  onOpenAiSettings: () => void;
}) {
  useLocale();
  const { ready, language, visible, progress, status } = translation;
  const running = status === 'running';

  return (
    <Drawer label={translate("整本翻译")} width="sm:max-w-sm" onClose={onClose}>
      <DrawerHeader title={translate("整本翻译")} onClose={onClose} />
      <div className="min-h-0 space-y-4 overflow-y-auto p-4">
        <label className="flex items-center justify-between gap-3 text-sm">
          <span>{translate("目标语言")}</span>
          <select value={language} disabled={!ready || running}
            onChange={event => translation.changeLanguage(event.target.value as TranslationLanguage)}
            className="min-h-10 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-sm">
            {Object.entries(translationLanguages).map(([key, label]) => (
              <option key={key} value={key} lang={key}>{label}</option>
            ))}
          </select>
        </label>
        <label className="flex min-h-10 items-center justify-between gap-3 text-sm">
          <span>{translate("显示段落译文")}</span>
          <input type="checkbox" checked={visible} disabled={!ready}
            onChange={event => translation.setVisible(event.target.checked)}
            className="size-5 accent-[var(--plip-accent)]" />
        </label>
        {onListen && (
          <div className="flex min-h-10 items-center justify-between gap-3 text-sm">
            <span>{translate("朗读内容")}</span>
            <div role="group" aria-label={translate("朗读内容")} className="flex gap-1">
              <button type="button" onClick={() => onListen(null)} aria-pressed={narrationLanguage === null}
                className="min-h-9 rounded-lg px-2.5 text-sm aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)]">
                {translate("听原文")}
              </button>
              <button type="button" onClick={() => onListen(language)}
                aria-pressed={narrationLanguage === language} disabled={!canListenToTranslation}
                className="min-h-9 rounded-lg px-2.5 text-sm aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)] disabled:opacity-45">
                {translate("听译文")}
              </button>
            </div>
          </div>
        )}
        <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
          {translate("原文会发送到当前 AI 接口，译文保存在本机。")}
        </p>
        {progress.total > 0 && (
          <div role="status" className="space-y-1.5 text-xs text-[var(--plip-ink-soft)]">
            <progress max={progress.total} value={progress.completed} className="h-2 w-full accent-[var(--plip-accent)]"
              aria-label={translate("翻译进度")} />
            <p>{translate("已翻译 {completed}/{total} 章", progress)}</p>
          </div>
        )}
        {status === 'error' && (
          <p role="alert" className="text-sm text-[var(--plip-ink-soft)]">
            {translate("翻译中断。请检查 AI 设置后继续，已完成的章节会保留。")}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {status !== 'complete' && (
            <button type="button" disabled={!ready} onClick={running ? translation.stop : translation.start}
              className="min-h-10 rounded-lg bg-[var(--plip-accent-soft)] px-3 text-sm font-medium text-[var(--plip-accent)] disabled:opacity-50">
              {translate(running ? "暂停翻译" : progress.completed > 0 ? "继续翻译" : "翻译全书")}
            </button>
          )}
          <button type="button" onClick={onOpenAiSettings}
            className="min-h-10 rounded-lg px-3 text-sm text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]">
            {translate("AI 设置")}
          </button>
        </div>
      </div>
    </Drawer>
  );
}
