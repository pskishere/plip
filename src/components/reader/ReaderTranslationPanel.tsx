import { formatNumber, translate, useLocale } from '../../lib/i18n';
import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { SelectMenu } from '../common/SelectMenu';
import { BookOpen, FileText, Headphones, RefreshCw, Type } from '../icons/IconfontIcons';

const languageOptions = (Object.keys(translationLanguages) as TranslationLanguage[]).map(value => ({
  value, label: translationLanguages[value], lang: value,
}));
const settingRow = 'flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1';
const settingLabel = 'plip-settings-module-title plip-settings-row-label min-w-0';
const actionButton = 'plip-settings-action min-h-[1.875rem] rounded-lg px-2.5 text-xs font-medium enabled:cursor-pointer disabled:opacity-50';
const primaryAction = `${actionButton} bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)]`;
const problems = {
  same: '原文已是所选语言，请选择其他目标语言。',
  unknown: '无法识别原文语言。',
  unsupported: '本机翻译暂不支持这个语言组合。',
  download: '语言包下载失败。请检查网络后重试。',
  ai_unconfigured: '尚未配置对话大模型。请先在「设置 → 对话模型」中连接账号或填写 API，或切换为本地离线翻译。',
  hy_mt_not_ready: '混元 Hy-MT3-1.8B 本地翻译模型尚未下载。请先下载离线模型（约 1.35 GB），或切换其他翻译引擎。',
  engine: '翻译中断。已翻译的段落会保留，可以重试。',
} as const;

const wholeBookStatus = {
  running: '正在翻译整本书…',
  paused: '整本翻译已暂停',
  completed: '整本翻译已完成',
  error: '整本翻译已中断',
} as const;

export function ReaderTranslationPanel({
  translation, narrationLanguage, canListenToTranslation, onListen, onClose,
  wholeBook, onTranslateBook, onStopBookTranslation,
}: {
  translation: ReturnType<typeof useBookTranslation>;
  narrationLanguage?: TranslationLanguage | null;
  canListenToTranslation: boolean;
  onListen?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
  wholeBook?: {
    phase: keyof typeof wholeBookStatus;
    completed: number;
    total: number;
    waiting?: 'offline' | 'background';
  };
  onTranslateBook?: () => void;
  onStopBookTranslation?: () => void;
}) {
  useLocale();
  const {
    ready, language, engine, autoTranslate, showSavedTranslations, running, problem, wholeBookProblem,
    localMtStatus, localMtProgress, localMtError,
  } = translation;
  const hunyuanUnavailable = engine === 'hy_mt' && localMtStatus?.supported === false;
  const desktopApp = isTauriApp() && !isIosDevice() && !/Android/i.test(navigator.userAgent);
  const wholeBookRunning = wholeBook?.phase === 'running';
  const translationSettingsDisabled = !ready || wholeBookRunning;

  return (
    <Drawer
      label={translate("阅读翻译")}
      placement={desktopApp ? 'side' : 'responsive'}
      width={desktopApp ? 'max-w-[380px]' : 'sm:max-w-[380px]'}
      onClose={onClose}
    >
      <DrawerHeader title={translate("阅读翻译")} onClose={onClose} />
      <div className="plip-settings-stage min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-3">
        <div className="plip-settings-card py-1.5">
          <div className={settingRow}>
            <span className={settingLabel}>
              <FileText className="plip-settings-row-icon" aria-hidden="true" />{translate("翻译引擎")}
            </span>
            <div role="group" aria-label={translate("翻译引擎")}
              className="plip-chat-config plip-chat-connection-modes ml-auto">
              <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('llm')} aria-pressed={engine === 'llm'}>
                {translate("AI 大模型")}
              </button>
              {localMtStatus?.supported && (
                <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('hy_mt')} aria-pressed={engine === 'hy_mt'}>
                  {translate("混元本地")}
                </button>
              )}
              <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('local')} aria-pressed={engine === 'local'}>
                {translate("本地离线")}
              </button>
            </div>
          </div>
          <div className={settingRow}>
            <span className={settingLabel}>
              <Type className="plip-settings-row-icon" aria-hidden="true" />{translate("目标语言")}
            </span>
            <SelectMenu<TranslationLanguage> label={translate("目标语言")} value={language}
              options={languageOptions} disabled={translationSettingsDisabled} onChange={translation.changeLanguage}
              chevronDirection="right"
              className="plip-settings-language ml-auto -mr-2 max-w-[55%] !px-2 !min-h-8 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]" />
          </div>
          <label className={`${settingRow} cursor-pointer`}>
            <span className={settingLabel}>
              <FileText className="plip-settings-row-icon" aria-hidden="true" />{translate("边读边译")}
            </span>
            <input type="checkbox" role="switch" checked={autoTranslate} disabled={!ready}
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

        {onTranslateBook && (
          <div className="plip-settings-card space-y-2.5 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <span className={settingLabel}>
                <BookOpen className="plip-settings-row-icon" aria-hidden="true" />
                {translate('整本翻译')}
              </span>
              {wholeBookRunning && onStopBookTranslation && (
                <button type="button" onClick={onStopBookTranslation}
                  className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
                  {translate('暂停翻译')}
                </button>
              )}
              {!wholeBookRunning && wholeBook?.phase !== 'completed' && (
                <button type="button" disabled={!ready || hunyuanUnavailable} onClick={onTranslateBook} className={primaryAction}>
                  {translate(wholeBook?.phase === 'paused' ? '继续翻译' : wholeBook?.phase === 'error' ? '重试' : '翻译整本书')}
                </button>
              )}
            </div>
            {wholeBook ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-[var(--plip-ink-soft)]">
                  <p role="status" className={wholeBookRunning ? 'text-[var(--plip-accent)]' : undefined}>
                    {translate(
                      wholeBook.phase === 'running'
                        ? wholeBook.waiting === 'offline'
                          ? '网络恢复后将自动继续翻译…'
                          : wholeBook.waiting === 'background'
                            ? '返回应用后将自动继续翻译…'
                            : '正在后台翻译整本书…'
                        : wholeBookStatus[wholeBook.phase],
                    )}
                  </p>
                  {wholeBook.total > 0 && (
                    <span>
                      {translate('已完成 {completed}/{total} 章', {
                        completed: formatNumber(wholeBook.completed),
                        total: formatNumber(wholeBook.total),
                      })}
                    </span>
                  )}
                </div>
                {wholeBookRunning && !wholeBook.waiting && (
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate('离开当前书籍或切换应用后，翻译仍会在后台继续。')}
                  </p>
                )}
                {wholeBook.total > 0 && (
                  <div role="progressbar" aria-label={translate('整本翻译')}
                    aria-valuemin={0} aria-valuemax={wholeBook.total} aria-valuenow={wholeBook.completed}
                    className="h-1.5 overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                    <div className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                      style={{ width: `${wholeBook.completed / wholeBook.total * 100}%` }} />
                  </div>
                )}
                {wholeBook.phase === 'error' && (
                  <p role="alert" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate(problems[wholeBookProblem ?? 'engine'])}
                  </p>
                )}
              </>
            ) : (
              <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                {translate(engine === 'llm'
                  ? '待译原文会发送到当前 AI 接口，译文保存在本机。'
                  : '逐章翻译，已翻译的段落会保存在本机。')}
              </p>
            )}
            {showSavedTranslations !== undefined && !autoTranslate && (
              <label className={`${settingRow} cursor-pointer`}>
                <span className={settingLabel}>{translate('显示已存译文')}</span>
                <input type="checkbox" role="switch" checked={showSavedTranslations}
                  onChange={event => translation.setShowSavedTranslations(event.target.checked)}
                  className="plip-setting-switch shrink-0" />
              </label>
            )}
          </div>
        )}

        <div className="plip-settings-card space-y-2.5 py-3">
          <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {engine === 'llm'
              ? translate("使用已配置的对话大模型翻译可见段落，译文更自然连贯，并自动缓存。")
              : engine === 'hy_mt'
                ? hunyuanUnavailable
                  ? translate("当前设备暂不支持混元本地翻译。可切换到「本地离线」。")
                  : translate("使用腾讯混元 Hy-MT3-1.8B 在本机翻译可见段落，译文自动缓存。")
                : translate("阅读时在本机翻译可见段落。首次使用语言组合时需下载语言包。")}
          </p>
          {engine === 'hy_mt' && localMtStatus?.supported && !localMtStatus.ready && (
            <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/60 p-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium text-[var(--plip-ink)]">{translate("腾讯混元 Hy-MT3-1.8B")}</p>
                  <p className="text-[11px] text-[var(--plip-ink-soft)]">
                    {localMtProgress?.message || translate("首次下载约 1.35 GB 模型，下载完成后可离线翻译。")}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={localMtStatus.installing}
                  onClick={() => void translation.installLocalMtModel()}
                  className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                >
                  {localMtStatus.installing ? translate("正在下载…") : translate("下载混元翻译模型")}
                </button>
              </div>
              {localMtProgress && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                  <div
                    className="h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
                    style={{ width: `${Math.max(4, Math.round(localMtProgress.progress * 100))}%` }}
                  />
                </div>
              )}
              {localMtError && (
                <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">{localMtError}</p>
              )}
            </div>
          )}
          {running && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-[var(--plip-accent)]">
              <RefreshCw aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              {translate("正在翻译当前段落…")}
            </p>
          )}
          {autoTranslate && problem && !(problem === 'hy_mt_not_ready' && engine === 'hy_mt' && !localMtStatus?.ready) && (
            <p role="alert" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate(problems[problem])}
            </p>
          )}
          {autoTranslate && (problem === 'download' || problem === 'engine' || problem === 'ai_unconfigured') && (
            <button type="button" onClick={translation.retry} className={primaryAction}>
              {translate("重试")}
            </button>
          )}
          {autoTranslate && !running && !wholeBookRunning && !problem && translation.hasChapterTranslation && (
            <button type="button" onClick={translation.retranslateChapter}
              className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
              {translate("重新翻译本章")}
            </button>
          )}
        </div>
      </div>
    </Drawer>
  );
}
