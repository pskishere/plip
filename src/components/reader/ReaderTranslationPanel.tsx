import { translate, useLocale } from '../../lib/i18n';
import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { SelectMenu } from '../common/SelectMenu';
import { FileText, Headphones, RefreshCw, Type } from '../icons/IconfontIcons';

const languageOptions = (Object.keys(translationLanguages) as TranslationLanguage[]).map(value => ({
  value, label: translationLanguages[value], lang: value,
}));
const settingRow = 'flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1';
const settingLabel = 'plip-settings-module-title plip-settings-row-label min-w-0';
const actionButton = 'plip-settings-action min-h-8 rounded-lg px-2.5 text-xs font-medium enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-10';
const problems = {
  same: '原文已是所选语言，请选择其他目标语言。',
  unknown: '无法识别原文语言。',
  unsupported: '本机翻译暂不支持这个语言组合。',
  download: '语言包下载失败。请检查网络后重试。',
  engine: '翻译中断。已翻译的段落会保留，可以重试。',
} as const;

export function ReaderTranslationPanel({
  translation, narrationLanguage, canListenToTranslation, onListen, onClose,
}: {
  translation: ReturnType<typeof useBookTranslation>;
  narrationLanguage?: TranslationLanguage | null;
  canListenToTranslation: boolean;
  onListen?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
}) {
  useLocale();
  const { ready, language, visible, running, problem } = translation;

  return (
    <Drawer label={translate("阅读翻译")} width="sm:max-w-sm" compact onClose={onClose}>
      <DrawerHeader title={translate("阅读翻译")} onClose={onClose} />
      <div className="plip-settings-stage min-h-0 space-y-2.5 overflow-y-auto overscroll-contain p-3">
        <div className="plip-settings-card py-1.5">
          <div className={settingRow}>
            <span className={settingLabel}>
              <Type className="plip-settings-row-icon" aria-hidden="true" />{translate("目标语言")}
            </span>
            <SelectMenu<TranslationLanguage> label={translate("目标语言")} value={language}
              options={languageOptions} disabled={!ready} onChange={translation.changeLanguage}
              chevronDirection="right" className="plip-settings-language ml-auto w-28 justify-end" />
          </div>
          <label className={`${settingRow} cursor-pointer`}>
            <span className={settingLabel}>
              <FileText className="plip-settings-row-icon" aria-hidden="true" />{translate("边读边译")}
            </span>
            <input type="checkbox" role="switch" checked={visible} disabled={!ready}
              onChange={event => translation.setVisible(event.target.checked)}
              className="plip-setting-switch shrink-0 disabled:opacity-50" />
          </label>
          {onListen && (
            <div className={settingRow}>
              <span className={settingLabel}>
                <Headphones className="plip-settings-row-icon" aria-hidden="true" />{translate("朗读内容")}
              </span>
              <div role="group" aria-label={translate("朗读内容")}
                className="plip-chat-config plip-chat-connection-modes ml-auto">
                <button type="button" onClick={() => onListen(null)} aria-pressed={narrationLanguage == null}>
                  {translate("听原文")}
                </button>
                <button type="button" onClick={() => onListen(language)}
                  aria-pressed={narrationLanguage === language} disabled={!canListenToTranslation}>
                  {translate("听译文")}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="plip-settings-card space-y-2.5 py-3">
          <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {translate("阅读时在本机翻译可见段落。首次使用语言组合时需下载语言包。")}
          </p>
          {running && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-[var(--plip-accent)]">
              <RefreshCw aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              {translate("正在翻译当前段落…")}
            </p>
          )}
          {visible && problem && (
            <p role="alert" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate(problems[problem])}
            </p>
          )}
          {visible && (problem === 'download' || problem === 'engine') && (
            <button type="button" onClick={translation.retry}
              className={`${actionButton} bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)]`}>
              {translate("重试")}
            </button>
          )}
        </div>
      </div>
    </Drawer>
  );
}
