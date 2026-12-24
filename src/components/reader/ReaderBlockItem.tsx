import React from 'react';
import type { Annotation, BookBlock, InlineFootnote } from '../../types/book';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { ReaderBlockDecoratorContribution } from '../../core/plugins/hostSlots';
import {
  BlockRenderer,
  ReaderImage,
  ReaderVideo,
  TranslatedParagraph,
  type BlockFormatting,
  type ReaderBlockLabels,
} from './BlockRenderer';

export interface ReaderBlockItemProps {
  block: BookBlock;
  blockIndex: number;
  chapterIndex: number;
  bookId: string;
  isPrivate: boolean;
  annotations: Annotation[];
  translatedText?: string;
  translationAnnotations: Annotation[];
  translationLanguage: TranslationLanguage;
  blockFormatting: BlockFormatting;
  blockLabels: ReaderBlockLabels;
  isFlashing: boolean;
  /** `undefined` when not narrated; `null` when narrating source text; language tag when narrating translation. */
  narrationLanguage?: TranslationLanguage | null;
  narrationSentence?: string | null;
  narrationStartOffset?: number | null;
  useNativeHighlights: boolean;
  fallbackSearchQuery: string;
  collapseNewlines?: boolean;
  skipTranslation?: boolean;
  textOverride?: string;
  extraBlockIndices?: number[];
  blockDecorators: ReadonlyArray<ReaderBlockDecoratorContribution>;
  onClickImage: (src: string, caption?: string) => void;
  onClickAnnotation: (annotation: Annotation, anchorRect: DOMRect) => void;
  onOpenThought: (annotation: Annotation) => void;
  onClickFootnote: (footnote: InlineFootnote, anchorRect: DOMRect) => void;
}

/**
 * Memoized single-block wrapper for chapter text, inline translation, and
 * plugin block decorators. Because `annotations` arrays are structurally shared
 * by `buildBookAnnotationIndex` and `translatedText` / narration fields are flat
 * primitives, streaming translation batches and single-highlight edits only
 * re-render the specific block that changed.
 */
export const ReaderBlockItem = React.memo(function ReaderBlockItem({
  block,
  blockIndex,
  chapterIndex,
  bookId,
  isPrivate,
  annotations,
  translatedText,
  translationAnnotations,
  translationLanguage,
  blockFormatting,
  blockLabels,
  isFlashing,
  narrationLanguage,
  narrationSentence,
  narrationStartOffset,
  useNativeHighlights,
  fallbackSearchQuery,
  collapseNewlines = false,
  skipTranslation = false,
  textOverride,
  extraBlockIndices,
  blockDecorators,
  onClickImage,
  onClickAnnotation,
  onOpenThought,
  onClickFootnote,
}: ReaderBlockItemProps) {
  const effectiveBlock =
    textOverride !== undefined && 'text' in block
      ? ({ ...block, text: textOverride } as BookBlock)
      : block;

  if (effectiveBlock.type === 'image') {
    return (
      <ReaderImage
        block={effectiveBlock}
        blockIndex={blockIndex}
        isFlashing={isFlashing}
        previewLabel={blockLabels.previewImage}
        failedLabel={blockLabels.imageLoadFailed}
        onClickImage={onClickImage}
      />
    );
  }

  if (effectiveBlock.type === 'video') {
    return (
      <ReaderVideo
        block={effectiveBlock}
        blockIndex={blockIndex}
        isFlashing={isFlashing}
      />
    );
  }

  const displayedTranslation = skipTranslation ? undefined : translatedText;
  const highlightsSource = narrationLanguage === null;
  const highlightsTranslation = narrationLanguage === translationLanguage;

  return (
    <>
      <BlockRenderer
        block={effectiveBlock}
        blockIndex={blockIndex}
        annotations={annotations}
        settings={blockFormatting}
        labels={blockLabels}
        isTtsActive={highlightsSource && !useNativeHighlights}
        ttsActiveSentenceText={highlightsSource && !useNativeHighlights ? narrationSentence ?? null : null}
        ttsActiveSentenceOffset={highlightsSource && !useNativeHighlights ? narrationStartOffset ?? null : null}
        isFlashing={isFlashing}
        hasTranslation={skipTranslation || Boolean(displayedTranslation)}
        forceLeftAlign={skipTranslation}
        searchHighlight={fallbackSearchQuery}
        extraBlockIndices={extraBlockIndices}
        onClickAnnotation={onClickAnnotation}
        onOpenThought={onOpenThought}
        onClickFootnote={onClickFootnote}
      />
      {displayedTranslation && (
        <TranslatedParagraph
          text={displayedTranslation}
          blockIndex={blockIndex}
          language={translationLanguage}
          annotations={translationAnnotations}
          paragraphSpacing={blockFormatting.paragraphSpacing}
          showInlineThoughts={blockFormatting.showInlineThoughts}
          collapseNewlines={collapseNewlines}
          isNarrated={highlightsTranslation && !useNativeHighlights}
          ttsActiveSentenceText={highlightsTranslation && !useNativeHighlights ? narrationSentence ?? null : null}
          ttsActiveSentenceOffset={highlightsTranslation && !useNativeHighlights ? narrationStartOffset ?? null : null}
          labels={blockLabels}
          onClickAnnotation={onClickAnnotation}
          onOpenThought={onOpenThought}
        />
      )}
      {blockDecorators.length > 0 && (() => {
        const plainText = 'text' in effectiveBlock ? effectiveBlock.text : '';
        const decoratorCtx = {
          bookId,
          chapterIndex,
          blockIndex,
          blockType: effectiveBlock.type,
          plainText,
          isPrivate,
        };
        return blockDecorators.map((decorator) => {
          if (!decorator.renderAfter) return null;
          try {
            const node = decorator.renderAfter(decoratorCtx);
            if (!node) return null;
            return (
              <div key={decorator.id} data-ignore-offset="true" data-block-decorator={decorator.id}>
                {node}
              </div>
            );
          } catch (error) {
            console.error(`Reader block decorator "${decorator.id}" failed:`, error);
            return null;
          }
        });
      })()}
    </>
  );
});
