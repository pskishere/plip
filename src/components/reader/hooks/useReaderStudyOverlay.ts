import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChapterData, ZhConvertMode } from '../../../types/book';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import type { useBookStudyAnnotations } from '../../../hooks/useBookStudyAnnotations';
import { useSentenceAudioPlayer } from '../../../lib/audio/sentenceAudioPlayer';
import { splitStudySentences } from '../../../lib/text/studySpans';
import { convertZhText } from '../../../lib/text/zhConvert';
import type {
  StudyAudioPlayParams,
  StudyFloatingCardState,
  StudyPopoverState,
  StudyTokenClickPayload,
} from '../studyTypes';

/**
 * Manages close-reading (study) sentence audio playback, floating word/sentence popovers,
 * paragraph study cards, layout cache keys, and lifecycle cleanup on chapter/screen transitions.
 */
export function useReaderStudyOverlay({
  bookId,
  isPrivate,
  chapterIndex,
  currentChapter,
  leavingScreen,
  zhConvert,
  translationLanguage,
  inlineParagraphs,
  study,
  isAudioPlayingForThisBook,
  onToggleAudioPlay,
  onClearOtherPopovers,
  onClearFootnote,
  onToast,
}: {
  bookId: string;
  isPrivate: boolean;
  chapterIndex: number;
  currentChapter: ChapterData | undefined;
  leavingScreen: boolean;
  zhConvert: ZhConvertMode;
  translationLanguage: TranslationLanguage;
  inlineParagraphs: Record<number, string> | undefined;
  study: ReturnType<typeof useBookStudyAnnotations>;
  isAudioPlayingForThisBook: boolean;
  onToggleAudioPlay?: () => void;
  onClearOtherPopovers: () => void;
  onClearFootnote: () => void;
  onToast: (message: string) => void;
}) {
  const {
    activePlayback: activeStudyPlayback,
    playSentence: playStudySentenceRaw,
    stopSentence: stopStudySentence,
  } = useSentenceAudioPlayer({
    onPauseListening: isAudioPlayingForThisBook ? onToggleAudioPlay : undefined,
    onToast,
  });

  const handlePlayStudyAudio = useCallback(
    (params: StudyAudioPlayParams) => {
      void playStudySentenceRaw({ ...params, isPrivate });
    },
    [isPrivate, playStudySentenceRaw],
  );

  const [studyPopover, setStudyPopover] = useState<StudyPopoverState | null>(null);
  const [activeStudyCard, setActiveStudyCard] = useState<StudyFloatingCardState | null>(null);

  const handleToggleStudyCard = useCallback((cardKey: string, rect?: DOMRect) => {
    setStudyPopover(null);
    setActiveStudyCard((prev) => {
      if (prev?.key === cardKey) return null;
      const sep = cardKey.indexOf(':');
      if (sep <= 0) return null;
      const track = cardKey.slice(0, sep) === 'translation' ? 'translation' : 'source';
      const blockIndex = Number(cardKey.slice(sep + 1));
      if (!Number.isInteger(blockIndex) || blockIndex < 0) return null;
      return { key: cardKey, track, blockIndex, rect };
    });
  }, []);

  const handleClickStudyToken = useCallback((payload: StudyTokenClickPayload) => {
    onClearOtherPopovers();
    setActiveStudyCard(null);
    setStudyPopover(payload);
  }, [onClearOtherPopovers]);

  const handleCloseStudyPopover = useCallback(() => {
    setStudyPopover(null);
  }, []);

  const handleCloseStudyCard = useCallback(() => {
    setActiveStudyCard(null);
  }, []);

  const handleInspectStudySentencePopover = useCallback(
    (popover: StudyPopoverState) => {
      onClearFootnote();
      setStudyPopover(popover);
    },
    [onClearFootnote],
  );

  useEffect(() => {
    setStudyPopover(null);
    setActiveStudyCard(null);
    stopStudySentence();
  }, [bookId, chapterIndex, stopStudySentence]);

  useEffect(() => {
    if (leavingScreen) {
      setStudyPopover(null);
      setActiveStudyCard(null);
      stopStudySentence();
    }
  }, [leavingScreen, stopStudySentence]);

  const studyLayoutKey = useMemo(() => {
    if (!study.anyActive) return 'off';
    const prefs = study.preferences;
    return [
      study.pinyinReady ? '1' : '0',
      study.phonicsReady ? '1' : '0',
      prefs.source.enabled ? `s:${prefs.source.pinyin ? prefs.source.pinyinDensity : 0}:${prefs.source.wordTranslations ? 1 : 0}:${prefs.source.difficultWords ? 1 : 0}:${prefs.source.keywords ? 1 : 0}:${prefs.source.grammar ? 1 : 0}:${prefs.source.sentenceAudio ? 1 : 0}` : 's0',
      prefs.translation.enabled ? `t:${prefs.translation.pinyin ? prefs.translation.pinyinDensity : 0}:${prefs.translation.wordTranslations ? 1 : 0}:${prefs.translation.difficultWords ? 1 : 0}:${prefs.translation.keywords ? 1 : 0}:${prefs.translation.grammar ? 1 : 0}:${prefs.translation.sentenceAudio ? 1 : 0}` : 't0',
    ].join('|');
  }, [
    study.anyActive,
    study.phonicsReady,
    study.pinyinReady,
    study.preferences,
  ]);

  const sourceStudyConfig = study.preferences.source.enabled ? study.preferences.source : undefined;
  const translationStudyConfig = study.preferences.translation.enabled ? study.preferences.translation : undefined;

  const canToggleStudyPopoverCard = useMemo(() => {
    if (!studyPopover) return false;
    const config = studyPopover.track === 'source' ? sourceStudyConfig : translationStudyConfig;
    if (!config?.enabled) return false;
    if (config.sentenceAudio) return true;
    const annotation =
      studyPopover.track === 'source'
        ? study.sourceAnnotations?.[studyPopover.blockIndex]
        : study.translationAnnotations?.[studyPopover.blockIndex];
    const hasAiItems =
      ((config.difficultWords || config.wordTranslations) && (annotation?.difficultWords?.length ?? 0) > 0) ||
      (config.keywords && (annotation?.keywords?.length ?? 0) > 0) ||
      (config.grammar && (annotation?.grammar?.length ?? 0) > 0);
    const waitingForAi =
      study.analyzing &&
      (config.wordTranslations || config.difficultWords || config.keywords || config.grammar);
    return hasAiItems || waitingForAi;
  }, [
    sourceStudyConfig,
    study.analyzing,
    study.sourceAnnotations,
    study.translationAnnotations,
    studyPopover,
    translationStudyConfig,
  ]);

  const activeStudyCardData = useMemo(() => {
    if (!activeStudyCard || leavingScreen) return null;
    const { track, blockIndex } = activeStudyCard;
    const config = track === 'source' ? sourceStudyConfig : translationStudyConfig;
    if (!config?.enabled) return null;
    const annotation =
      track === 'source'
        ? study.sourceAnnotations?.[blockIndex]
        : study.translationAnnotations?.[blockIndex];
    const language = track === 'source' ? study.sourceLanguage : translationLanguage;
    let rawText = '';
    if (track === 'source') {
      const blk = currentChapter?.blocks[blockIndex];
      if (blk && 'text' in blk) {
        rawText = convertZhText(blk.text, zhConvert);
      }
    } else {
      rawText = inlineParagraphs?.[blockIndex] ?? '';
    }
    const sentences = rawText ? splitStudySentences(rawText) : [];
    return {
      track,
      blockIndex,
      rect: activeStudyCard.rect ?? null,
      config,
      annotation,
      language,
      sentences,
    };
  }, [
    activeStudyCard,
    currentChapter?.blocks,
    inlineParagraphs,
    leavingScreen,
    sourceStudyConfig,
    study.sourceAnnotations,
    study.sourceLanguage,
    study.translationAnnotations,
    translationLanguage,
    translationStudyConfig,
    zhConvert,
  ]);

  return {
    activeStudyPlayback,
    studyPopover,
    setStudyPopover,
    activeStudyCard,
    setActiveStudyCard,
    studyLayoutKey,
    sourceStudyConfig,
    translationStudyConfig,
    canToggleStudyPopoverCard,
    activeStudyCardData,
    handlePlayStudyAudio,
    handleToggleStudyCard,
    handleClickStudyToken,
    handleCloseStudyPopover,
    handleCloseStudyCard,
    handleInspectStudySentencePopover,
  };
}
