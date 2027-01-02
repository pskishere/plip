import type { CSSProperties } from 'react';
import { translate } from '../../lib/i18n';
import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { StudyTrack, StudyTrackConfig } from '../../lib/ai/studyAnnotations';
import type { useBookStudyAnnotations } from '../../hooks/useBookStudyAnnotations';
import { triggerHaptic } from '../../lib/native/haptics';
import {
  READER_CONTROL_BODY,
  READER_CONTROL_SECTION,
  READER_CONTROL_TITLE,
} from './ReaderControlDrawer';
import { Switch } from '../common/Switch';
import { BookOpen, Languages, RefreshCw, Volume2 } from '../icons/IconfontIcons';
import {
  actionButton,
  CONTROL_GRID_CLASS,
  CONTROL_LABEL_CLASS,
  SEGMENTED_BUTTON_ACTIVE_CLASS,
  SEGMENTED_BUTTON_BASE_CLASS,
  SEGMENTED_BUTTON_INACTIVE_CLASS,
  SEGMENTED_TRACK_CLASS,
  studyProblems,
  SWITCH_ROW_CLASS,
} from './readerTranslationStyles';

function StudyTrackCard({
  track,
  title,
  languageBadge,
  config,
  isChinese,
  isEnglish,
  disabled,
  inactiveHint,
  inactiveActionLabel,
  onInactiveAction,
  onUpdate,
}: {
  track: StudyTrack;
  title: string;
  languageBadge?: string;
  config: StudyTrackConfig;
  isChinese: boolean;
  isEnglish: boolean;
  disabled: boolean;
  inactiveHint?: string;
  inactiveActionLabel?: string;
  onInactiveAction?: () => void;
  onUpdate: (patch: Partial<StudyTrackConfig>) => void;
}) {
  const toggleChip = () => 'plip-chip plip-press-control plip-nav-hit relative h-8.5 pointer-coarse:h-9 w-full text-[12.5px]';

  return (
    <section className={READER_CONTROL_SECTION}>
      <label className={SWITCH_ROW_CLASS}>
        <span className={READER_CONTROL_TITLE}>
          {track === 'source' ? (
            <BookOpen className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          ) : (
            <Languages className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          )}
          <span className="truncate">{title}</span>
          {languageBadge && (
            <span className="shrink-0 rounded-[6px] bg-[var(--plip-ctrl-fill)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-[var(--plip-ink-soft)]">
              {languageBadge}
            </span>
          )}
        </span>
        <Switch
          checked={config.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => onUpdate({ enabled })}
        />
      </label>

      {config.enabled && (
        <div className="space-y-3">
          {inactiveHint && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2 text-[11.5px] text-[var(--plip-ink-soft)]">
              <span className="min-w-0 flex-1 leading-relaxed">{inactiveHint}</span>
              {inactiveActionLabel && onInactiveAction && (
                <button
                  type="button"
                  onClick={onInactiveAction}
                  data-variant="soft"
                  data-size="sm"
                  className={`${actionButton} shrink-0`}
                >
                  {inactiveActionLabel}
                </button>
              )}
            </div>
          )}

          <div
            role="group"
            aria-label={title}
            className="grid grid-cols-2 gap-2"
          >
            <button
              type="button"
              aria-pressed={config.pinyin}
              onClick={() => { triggerHaptic('selection'); onUpdate({ pinyin: !config.pinyin }); }}
              className={toggleChip()}
            >
              <span>{translate(isChinese ? '汉字拼音' : isEnglish ? '自然拼读 / 音标' : '音标 / 注音')}</span>
            </button>
            <button
              type="button"
              aria-pressed={config.wordTranslations}
              onClick={() => { triggerHaptic('selection'); onUpdate({ wordTranslations: !config.wordTranslations }); }}
              className={toggleChip()}
            >
              <span>{translate('词语翻译')}</span>
            </button>
            <button
              type="button"
              aria-pressed={config.difficultWords}
              onClick={() => { triggerHaptic('selection'); onUpdate({ difficultWords: !config.difficultWords }); }}
              className={toggleChip()}
            >
              <span>{translate('难词释义')}</span>
            </button>
            <button
              type="button"
              aria-pressed={config.keywords}
              onClick={() => { triggerHaptic('selection'); onUpdate({ keywords: !config.keywords }); }}
              className={toggleChip()}
            >
              <span>{translate('关键词')}</span>
            </button>
            <button
              type="button"
              aria-pressed={config.grammar}
              onClick={() => { triggerHaptic('selection'); onUpdate({ grammar: !config.grammar }); }}
              className={toggleChip()}
            >
              <span>{translate('语法拆解')}</span>
            </button>
            <button
              type="button"
              aria-pressed={config.sentenceAudio}
              onClick={() => { triggerHaptic('selection'); onUpdate({ sentenceAudio: !config.sentenceAudio }); }}
              className={toggleChip()}
            >
              <Volume2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{translate('逐句朗读')}</span>
            </button>
          </div>

          {config.pinyin && (isChinese || isEnglish) && (
            <div className={CONTROL_GRID_CLASS}>
              <span className={CONTROL_LABEL_CLASS}>
                {translate('注音范围')}
              </span>
              <div
                role="group"
                aria-label={translate(track === 'source' ? '原文注音范围' : '译文注音范围')}
                className={`${SEGMENTED_TRACK_CLASS} min-w-[186px] grid-cols-2`}
              >
                <button
                  type="button"
                  aria-pressed={config.pinyinDensity === 'rare'}
                  onClick={() => { triggerHaptic('selection'); onUpdate({ pinyinDensity: 'rare' }); }}
                  className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                    config.pinyinDensity === 'rare'
                      ? SEGMENTED_BUTTON_ACTIVE_CLASS
                      : SEGMENTED_BUTTON_INACTIVE_CLASS
                  }`}
                >
                  <span className="truncate">{translate(isChinese ? '仅生僻字' : '仅难词')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={config.pinyinDensity === 'all'}
                  onClick={() => { triggerHaptic('selection'); onUpdate({ pinyinDensity: 'all' }); }}
                  className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                    config.pinyinDensity === 'all'
                      ? SEGMENTED_BUTTON_ACTIVE_CLASS
                      : SEGMENTED_BUTTON_INACTIVE_CLASS
                  }`}
                >
                  <span className="truncate">{translate(isChinese ? '全部汉字' : '全部单词')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function ReaderStudyTabContent({
  study,
  language,
  translationVisible,
  bodyScrolled,
  onBodyScrolledChange,
  onEnableTranslation,
}: {
  study: ReturnType<typeof useBookStudyAnnotations>;
  language: TranslationLanguage;
  translationVisible: boolean;
  bodyScrolled: boolean;
  onBodyScrolledChange: (scrolled: boolean) => void;
  onEnableTranslation: () => void;
}) {
  const sourceLanguageLabel = study.sourceLanguage
    ? (study.sourceLanguage === 'zh'
        ? translate('中文')
        : study.sourceLanguage === 'zh_hant'
          ? translate('繁體中文')
          : Object.hasOwn(translationLanguages, study.sourceLanguage)
            ? translationLanguages[study.sourceLanguage as TranslationLanguage]
            : study.sourceLanguage.toUpperCase())
    : undefined;
  const hasStudyCache = Boolean(
    (study.sourceAnnotations && Object.keys(study.sourceAnnotations).length > 0) ||
      (study.translationAnnotations && Object.keys(study.translationAnnotations).length > 0),
  );

  return (
    <>
      <div
        data-scrolled={bodyScrolled ? 'true' : undefined}
        style={{ '--plip-mask-bottom': '20px' } as CSSProperties}
        className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
      >
        <div
          onScroll={(event) => {
            onBodyScrolledChange(event.currentTarget.scrollTop > 4);
          }}
          className={`${READER_CONTROL_BODY} space-y-1`}
        >
          <StudyTrackCard
            track="source"
            title={translate('原文精读')}
            languageBadge={sourceLanguageLabel}
            config={study.preferences.source}
            isChinese={study.sourceIsChinese}
            isEnglish={study.sourceIsEnglish}
            disabled={!study.ready}
            onUpdate={(patch) => study.updateTrack('source', patch)}
          />

          <StudyTrackCard
            track="translation"
            title={translate('译文精读')}
            languageBadge={translationLanguages[language]}
            config={study.preferences.translation}
            isChinese={study.translationIsChinese}
            isEnglish={study.translationIsEnglish}
            disabled={!study.ready}
            inactiveHint={
              !translationVisible
                ? translate('当前未显示译文，开启对照翻译后会自动对译文生效。')
                : undefined
            }
            inactiveActionLabel={!translationVisible ? translate('开启边读边译') : undefined}
            onInactiveAction={!translationVisible ? onEnableTranslation : undefined}
            onUpdate={(patch) => study.updateTrack('translation', patch)}
          />
        </div>
      </div>

      <div className="shrink-0 space-y-2 bg-[var(--plip-surface)] px-5 pt-2.5 pb-[max(0.875rem,var(--plip-safe-bottom))] sm:pb-3.5">
        {study.analyzing && (
          <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5">
            <p role="status" className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--plip-accent)]">
              <RefreshCw aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />
              <span className="truncate">{translate('正在生成精读解析…')}</span>
            </p>
            <button
              type="button"
              onClick={study.stopAnalysis}
              data-variant="secondary"
              data-size="xs"
              className={`${actionButton} shrink-0`}
            >
              {translate('停止')}
            </button>
          </div>
        )}
        {study.problem && (
          <div role="alert" className="space-y-0.5 text-[11px] leading-relaxed">
            <p className="text-[var(--plip-ink-soft)]">{translate(studyProblems[study.problem])}</p>
            {study.problem === 'engine' && study.problemDetail && (
              <p className="break-words text-[var(--plip-ink-muted)]">{study.problemDetail}</p>
            )}
          </div>
        )}
        {(study.problem && study.problem !== 'private') || (study.anyActive && !study.analyzing && hasStudyCache) ? (
          <div className="flex items-center gap-2">
            {study.problem && study.problem !== 'private' && (
              <button type="button" onClick={study.retry} data-variant="soft" data-size="sm" className={`${actionButton} flex-1`}>
                {translate('重试')}
              </button>
            )}
            {study.anyActive && !study.analyzing && hasStudyCache && (
              <button
                type="button"
                onClick={() => study.reanalyzeChapter()}
                data-variant="secondary"
                data-size="sm"
                className={`${actionButton} flex-1`}
              >
                {translate('重新分析本章')}
              </button>
            )}
          </div>
        ) : null}
        <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
          {translate('原文与译文可独立开关。中文拼音与英文自然拼读离线本地生成，难词、关键词与语法分析由当前在线 AI 服务生成并缓存到本机。')}
        </p>
      </div>
    </>
  );
}
