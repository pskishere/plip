import { useCallback, useEffect, useMemo, type MutableRefObject, type RefObject } from 'react';
import { translate } from '../../../lib/i18n';
import { isMobilePerfProfile } from '../../../lib/mobilePerf';
import { stripSpeakerMarker } from '../../../lib/text/cueGroups';
import {
  EMPTY_CHAPTER_ANNOTATIONS,
  annotationBlockKey,
  type BookAnnotationIndex,
  type ChapterAnnotationMap,
} from '../../../lib/reader/annotationIndex';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import type { ReaderBlockDecoratorContribution } from '../../../core/plugins/hostSlots';
import type { BookSearchHit } from '../../../lib/text/librarySearch';
import type {
  Annotation,
  BookBlock,
  ChapterData,
  InlineFootnote,
  ReaderSettings,
} from '../../../types/book';
import { TranslatedParagraph, type BlockFormatting, type ReaderBlockLabels } from '../BlockRenderer';
import { ReaderBlockItem } from '../ReaderBlockItem';
import type { ChapterSegmentsHandle } from '../ChapterSegments';
import { EMPTY_ANNOTATIONS, type ReaderJump } from '../readerParts';

export interface UseReaderBlocksOptions {
  bookId: string;
  isPrivate: boolean;
  allChapters: ChapterData[];
  currentChapter: ChapterData | undefined;
  chapterIndex: number;
  settings: ReaderSettings;
  locale: string;
  notesEnabled: boolean;
  isPaginatedMode: boolean;
  useNativeHighlights: boolean;
  searchQuery: string;
  activeSearchHit: BookSearchHit | null;
  flashingBlock: number | null;
  audioChapterIndex: number | null;
  audioActiveBlockIndex: number | null;
  audioSentenceText: string | null;
  audioSentenceStartOffset: number | null;
  audioTranslationLanguage?: TranslationLanguage | null;
  isAudioPlayingForThisBook: boolean;
  isAudioPausedForThisBook: boolean;
  translationLanguage: TranslationLanguage;
  inlineParagraphs: Record<number, string> | undefined;
  getChapterParagraphs: (chapterIndex: number) => Record<number, string> | undefined;
  bookAnnotationIndex: BookAnnotationIndex;
  chapterAnnotationsByBlock: ChapterAnnotationMap;
  blockDecorators: readonly ReaderBlockDecoratorContribution[];
  segmentWindowTick: number;
  chapterSegmentsRef: RefObject<ChapterSegmentsHandle | null>;
  pendingJumpRef: MutableRefObject<ReaderJump | null>;
  syncSearchHighlights: () => void;
  openImagePreview: (src: string, caption?: string) => void;
  handleClickAnnotation: (annotation: Annotation, rect: DOMRect) => void;
  handleOpenThought: (annotation: Annotation) => void;
  handleClickFootnote: (footnote: InlineFootnote, rect: DOMRect) => void;
}

export function useReaderBlocks({
  bookId,
  isPrivate,
  allChapters,
  currentChapter,
  chapterIndex,
  settings,
  locale,
  notesEnabled,
  isPaginatedMode,
  useNativeHighlights,
  searchQuery,
  activeSearchHit,
  flashingBlock,
  audioChapterIndex,
  audioActiveBlockIndex,
  audioSentenceText,
  audioSentenceStartOffset,
  audioTranslationLanguage,
  isAudioPlayingForThisBook,
  isAudioPausedForThisBook,
  translationLanguage,
  inlineParagraphs,
  getChapterParagraphs,
  bookAnnotationIndex,
  chapterAnnotationsByBlock,
  blockDecorators,
  segmentWindowTick,
  chapterSegmentsRef,
  pendingJumpRef,
  syncSearchHighlights,
  openImagePreview,
  handleClickAnnotation,
  handleOpenThought,
  handleClickFootnote,
}: UseReaderBlocksOptions) {
  const { zhConvert, showInlineThoughts, paragraphSpacing, letterSpacing, textIndent, justify } = settings;
  const blockFormatting = useMemo<BlockFormatting>(
    () => ({
      zhConvert,
      showInlineThoughts: notesEnabled && showInlineThoughts,
      paragraphSpacing,
      letterSpacing,
      textIndent,
      justify,
    }),
    [zhConvert, notesEnabled, showInlineThoughts, paragraphSpacing, letterSpacing, textIndent, justify],
  );

  const blockLabels = useMemo<ReaderBlockLabels>(
    () => ({
      previewImage: translate('双击查看或保存图片'),
      imageLoadFailed: translate('读取图片失败'),
      openFootnote: translate('点击查看注释浮窗'),
      footnote: translate('注'),
      viewThoughts: (length) => translate('查看 {length} 条想法', { length }),
    }),
    [locale],
  );

  const fallbackSearchQuery = useNativeHighlights ? '' : searchQuery;

  const renderBlock = useCallback(
    (
      block: BookBlock,
      bIdx: number,
      isFlashing = false,
      narration?: { language: TranslationLanguage | null; sentence: string | null; startOffset: number | null },
      collapseNewlines = false,
      textOverride?: string,
      skipTranslation = false,
      extraBlockIndices?: number[],
      blockChapterIndex = chapterIndex,
    ) => {
      const blockAnnotations =
        blockChapterIndex === chapterIndex
          ? chapterAnnotationsByBlock
          : (bookAnnotationIndex.get(blockChapterIndex) ?? EMPTY_CHAPTER_ANNOTATIONS);
      return (
        <ReaderBlockItem
          key={`${blockChapterIndex}-${bIdx}`}
          block={block}
          blockIndex={bIdx}
          chapterIndex={blockChapterIndex}
          bookId={bookId}
          isPrivate={isPrivate}
          annotations={blockAnnotations.get(bIdx) ?? EMPTY_ANNOTATIONS}
          translatedText={skipTranslation ? undefined : inlineParagraphs?.[bIdx]}
          translationAnnotations={
            blockAnnotations.get(annotationBlockKey(bIdx, translationLanguage)) ?? EMPTY_ANNOTATIONS
          }
          translationLanguage={translationLanguage}
          blockFormatting={blockFormatting}
          blockLabels={blockLabels}
          isFlashing={isFlashing}
          narrationLanguage={narration ? narration.language : undefined}
          narrationSentence={narration?.sentence}
          narrationStartOffset={narration?.startOffset}
          useNativeHighlights={useNativeHighlights}
          fallbackSearchQuery={fallbackSearchQuery}
          collapseNewlines={collapseNewlines}
          skipTranslation={skipTranslation}
          textOverride={textOverride}
          extraBlockIndices={extraBlockIndices}
          blockDecorators={blockDecorators}
          onClickImage={openImagePreview}
          onClickAnnotation={handleClickAnnotation}
          onOpenThought={handleOpenThought}
          onClickFootnote={handleClickFootnote}
        />
      );
    },
    [
      blockDecorators, blockFormatting, blockLabels, bookAnnotationIndex, bookId, chapterAnnotationsByBlock,
      chapterIndex, fallbackSearchQuery, handleClickAnnotation, handleClickFootnote, handleOpenThought,
      inlineParagraphs, isPrivate, openImagePreview, translationLanguage, useNativeHighlights,
    ],
  );

  const chapterBlocks = currentChapter?.blocks;
  const baseBlocks = useMemo(
    () => chapterBlocks?.map((block, index) => renderBlock(block, index)),
    [chapterBlocks, renderBlock],
  );
  const narratedBlock =
    audioChapterIndex === chapterIndex && (isAudioPlayingForThisBook || isAudioPausedForThisBook)
      ? audioActiveBlockIndex
      : null;

  const renderedBlocks = useMemo(() => {
    const activeDomNarrationBlock = useNativeHighlights ? null : narratedBlock;
    if (!baseBlocks || !chapterBlocks || (activeDomNarrationBlock === null && flashingBlock === null)) return baseBlocks;
    const blocks = baseBlocks.slice();
    // Reuse the other React elements when narration or a jump changes one paragraph.
    for (const index of new Set([activeDomNarrationBlock, flashingBlock])) {
      if (index === null || !chapterBlocks[index]) continue;
      const narration =
        index === activeDomNarrationBlock
          ? { language: audioTranslationLanguage ?? null, sentence: audioSentenceText, startOffset: audioSentenceStartOffset }
          : undefined;
      blocks[index] = renderBlock(chapterBlocks[index], index, index === flashingBlock, narration);
    }
    return blocks;
  }, [
    audioSentenceStartOffset, audioSentenceText, audioTranslationLanguage, baseBlocks, chapterBlocks,
    flashingBlock, narratedBlock, renderBlock, useNativeHighlights,
  ]);

  const segmentSize = isMobilePerfProfile() ? 16 : 24;
  const minBlocksToSegment = isMobilePerfProfile() ? 24 : 48;
  const segmentedBlocks =
    !isPaginatedMode && renderedBlocks && renderedBlocks.length > minBlocksToSegment ? renderedBlocks : null;

  const pinnedSegmentBlocks = useCallback(() => {
    const pinned: number[] = [];
    if (narratedBlock !== null) pinned.push(narratedBlock);
    if (flashingBlock !== null) pinned.push(flashingBlock);
    if (activeSearchHit !== null && activeSearchHit.chapterIndex === chapterIndex) {
      pinned.push(activeSearchHit.blockIndex);
    }
    return pinned;
  }, [activeSearchHit, chapterIndex, flashingBlock, narratedBlock]);

  const jumpSegmentBlock = useCallback(() => pendingJumpRef.current?.blockIndex, [pendingJumpRef]);

  useEffect(() => {
    chapterSegmentsRef.current?.updateWindow();
  }, [chapterSegmentsRef, pinnedSegmentBlocks, segmentWindowTick]);

  // Refresh native CSS Custom Highlights whenever renderedBlocks updates.
  useEffect(() => {
    if (useNativeHighlights) syncSearchHighlights();
  }, [renderedBlocks, syncSearchHighlights, useNativeHighlights]);

  const videoTtsActiveCue = useMemo(
    () =>
      audioChapterIndex !== null && audioActiveBlockIndex !== null
        ? { chapterIndex: audioChapterIndex, blockIndex: audioActiveBlockIndex }
        : null,
    [audioActiveBlockIndex, audioChapterIndex],
  );

  const videoDomNarrationChapter = useNativeHighlights ? null : audioChapterIndex;
  const videoDomNarrationBlock = useNativeHighlights ? null : audioActiveBlockIndex;
  const videoDomNarrationActive = !useNativeHighlights && (isAudioPlayingForThisBook || isAudioPausedForThisBook);
  const videoDomNarrationLanguage = useNativeHighlights ? null : (audioTranslationLanguage ?? null);
  const videoDomNarrationSentence = useNativeHighlights ? null : audioSentenceText;
  const videoDomNarrationOffset = useNativeHighlights ? null : audioSentenceStartOffset;

  const renderVideoCue = useCallback(
    (chapterIdx: number, blockIdx: number, mergedText: string, _isFlashing: boolean, blockIndices?: number[]) => {
      const indices = blockIndices?.length ? blockIndices : [blockIdx];
      const cueBlock = allChapters[chapterIdx]?.blocks[blockIdx];
      if (!cueBlock) return null;
      const narrating =
        videoDomNarrationActive &&
        videoDomNarrationChapter === chapterIdx &&
        indices.includes(videoDomNarrationBlock ?? -1);
      const narration = narrating
        ? { language: videoDomNarrationLanguage, sentence: videoDomNarrationSentence, startOffset: videoDomNarrationOffset }
        : undefined;
      const cueChapter = allChapters[chapterIdx];
      const chapterTranslation =
        cueChapter?.id === currentChapter?.id ? inlineParagraphs : getChapterParagraphs(chapterIdx);
      const rawTranslation = indices
        .map((idx) => chapterTranslation?.[idx])
        .filter((value): value is string => Boolean(value))
        .map((value) => stripSpeakerMarker(value))
        .join(' ')
        .replace(/\s*[\r\n]+\s*/g, ' ')
        .trim();
      return (
        <>
          {renderBlock(cueBlock, blockIdx, false, narration, true, mergedText, true, indices, chapterIdx)}
          {rawTranslation && (
            <TranslatedParagraph
              text={rawTranslation}
              blockIndex={blockIdx}
              language={translationLanguage}
              annotations={
                bookAnnotationIndex.get(chapterIdx)?.get(annotationBlockKey(blockIdx, translationLanguage)) ??
                EMPTY_ANNOTATIONS
              }
              paragraphSpacing={blockFormatting.paragraphSpacing}
              showInlineThoughts={blockFormatting.showInlineThoughts}
              collapseNewlines
              isNarrated={narration?.language === translationLanguage}
              ttsActiveSentenceText={
                narration?.language === translationLanguage ? narration?.sentence ?? null : null
              }
              ttsActiveSentenceOffset={
                narration?.language === translationLanguage ? narration?.startOffset ?? null : null
              }
              labels={blockLabels}
              onClickAnnotation={handleClickAnnotation}
              onOpenThought={handleOpenThought}
            />
          )}
        </>
      );
    },
    [
      allChapters, blockFormatting.paragraphSpacing, blockFormatting.showInlineThoughts, blockLabels,
      bookAnnotationIndex, currentChapter?.id, getChapterParagraphs, handleClickAnnotation, handleOpenThought,
      inlineParagraphs, renderBlock, translationLanguage, videoDomNarrationActive, videoDomNarrationBlock,
      videoDomNarrationChapter, videoDomNarrationLanguage, videoDomNarrationOffset, videoDomNarrationSentence,
    ],
  );

  return {
    blockFormatting,
    blockLabels,
    renderedBlocks,
    segmentSize,
    segmentedBlocks,
    pinnedSegmentBlocks,
    jumpSegmentBlock,
    videoTtsActiveCue,
    renderVideoCue,
  };
}
