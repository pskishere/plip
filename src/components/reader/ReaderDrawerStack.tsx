import React, { type ReactElement } from 'react';
import { translate } from '../../lib/i18n';
import { MotionPresence } from '../common/MotionPresence';
import { PluginErrorBoundary } from '../common/PluginErrorBoundary';
import {
  AppearancePanel,
  SearchDrawer,
  ShortcutsDrawer,
  TocDrawer,
  type TocTab,
} from './ReaderDrawers';
import { ReaderTranslationPanel } from './ReaderTranslationPanel';
import { WordLookupDrawer } from './WordLookupDrawer';
import type { LoadedReaderDrawer, ReaderDrawerSession } from './readerDrawerSlot';
import type { ActivePanel } from './readerParts';
import type { LookupSession } from './hooks/useReaderAnnotations';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import type { BookSearchHit } from '../../lib/text/librarySearch';
import type { TranslationEngine, TranslationLanguage } from '../../lib/ai/bookTranslation';
import { studyLanguages } from '../../lib/text/selectionLanguage';
import type {
  AiSettings,
  BookMeta,
  Bookmark,
  ChapterData,
  ReaderSettings,
} from '../../types/book';

function ThrowPluginDrawerError({ error }: { error: unknown }): never {
  throw error instanceof Error ? error : new Error(String(error));
}

function renderIsolatedPluginDrawer(
  drawer: { render: (session: ReaderDrawerSession) => ReactElement | null },
  session: ReaderDrawerSession,
): ReactElement | null {
  try {
    return drawer.render(session);
  } catch (error) {
    return <ThrowPluginDrawerError error={error} />;
  }
}

export interface ReaderDrawerStackProps {
  leavingScreen: boolean;
  book: BookMeta;
  allChapters: ChapterData[];
  chapterIndex: number;
  bookmarks: Bookmark[];
  activePanel: ActivePanel;
  tocTab: TocTab | null;
  settings: ReaderSettings;
  aiSettings: AiSettings;
  notesEnabled: boolean;
  aiEnabled: boolean;
  canUseAi: boolean;
  pdfOriginalOpen: boolean;
  comicDirection?: 'ltr' | 'rtl';
  /** Forwarded only while `activePanel === 'translation'` so streaming batches do not re-render closed drawers. */
  translation?: ReturnType<typeof useBookTranslation>;
  translationLanguage: TranslationLanguage;
  translationReady: boolean;
  translationEngine: TranslationEngine;
  audioChapterIndex: number | null;
  audioTranslationLanguage?: TranslationLanguage | null;
  isAudioPlayingForThisBook: boolean;
  searchQuery: string;
  searchHits: BookSearchHit[];
  activeSearchHitIndex: number | null;
  pluginDrawers: readonly LoadedReaderDrawer[];
  drawerSession: ReaderDrawerSession;
  lookup: LookupSession | null;
  onSetActivePanel: (panel: ActivePanel) => void;
  onClosePanel: () => void;
  onSelectChapter: (idx: number) => void;
  onJumpBookmark: (bm: Bookmark) => void;
  onDeleteBookmark: (id: string) => Promise<void>;
  onComicDirectionChange: (direction: 'ltr' | 'rtl') => void;
  onUpdateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
  onClosePdfOriginal: () => void;
  onChooseNarrationLanguage: (lang: TranslationLanguage | null) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectSearchHit: (index: number, hits: BookSearchHit[]) => void;
  onToggleAudioPlay?: () => void;
  onSearchLookupOccurrences: (query: string, limit: number) => BookSearchHit[];
  onJumpFromLookup: (chIdx: number, bIdx: number) => void;
  onSaveLookupTranslation?: (text: string) => Promise<void>;
  onOpenAgentDrawer?: (opts?: {
    prompt?: string;
    quote?: string;
    imageDataUrl?: string;
    bookId?: string;
    autoSend?: boolean;
  }) => void;
  onAskAiFromLookupFallback: (payload: {
    text: string;
    blockIndex: number;
    autoTrigger: boolean;
    prompt: string;
  }) => void;
  onCloseLookup: () => void;
  onToast: (message: string) => void;
}

/**
 * Isolated drawer stack (TOC, Appearance, Translation, Search, Shortcuts,
 * WordLookup, and plugin panel/overlay drawers). Keeps `ReaderView` lean and
 * isolates drawer rendering behind `React.memo`.
 */
export const ReaderDrawerStack = React.memo(function ReaderDrawerStack({
  leavingScreen,
  book,
  allChapters,
  chapterIndex,
  bookmarks,
  activePanel,
  tocTab,
  settings,
  aiSettings,
  notesEnabled,
  aiEnabled,
  canUseAi,
  pdfOriginalOpen,
  comicDirection,
  translation,
  translationLanguage,
  translationReady,
  translationEngine,
  audioChapterIndex,
  audioTranslationLanguage,
  isAudioPlayingForThisBook,
  searchQuery,
  searchHits,
  activeSearchHitIndex,
  pluginDrawers,
  drawerSession,
  lookup,
  onSetActivePanel,
  onClosePanel,
  onSelectChapter,
  onJumpBookmark,
  onDeleteBookmark,
  onComicDirectionChange,
  onUpdateReaderSettings,
  onUpdateSettings,
  onClosePdfOriginal,
  onChooseNarrationLanguage,
  onSearchQueryChange,
  onSelectSearchHit,
  onToggleAudioPlay,
  onSearchLookupOccurrences,
  onJumpFromLookup,
  onSaveLookupTranslation,
  onOpenAgentDrawer,
  onAskAiFromLookupFallback,
  onCloseLookup,
  onToast,
}: ReaderDrawerStackProps) {
  return (
    <>
      <MotionPresence>
        {!leavingScreen && activePanel !== 'none' && (
          <>
            {tocTab && (
              <TocDrawer
                book={book}
                currentChapterIndex={chapterIndex}
                bookmarks={bookmarks}
                chapters={allChapters}
                tab={tocTab}
                onTabChange={onSetActivePanel}
                onClose={onClosePanel}
                onSelectChapter={onSelectChapter}
                onJumpBookmark={onJumpBookmark}
                onDeleteBookmark={onDeleteBookmark}
                onToast={onToast}
              />
            )}

            {activePanel === 'appearance' && (
              <AppearancePanel
                settings={settings}
                fixedLayout={pdfOriginalOpen}
                notesEnabled={notesEnabled}
                comicDirection={comicDirection}
                onComicDirectionChange={onComicDirectionChange}
                toggleKey="a"
                onChange={onUpdateReaderSettings}
                onClose={onClosePanel}
              />
            )}

            {activePanel === 'translation' && translation && (
              <ReaderTranslationPanel
                bookId={book.id}
                bookTitle={book.title}
                totalChapters={book.totalChapters}
                translation={
                  pdfOriginalOpen
                    ? {
                        ...translation,
                        setVisible: (next: boolean) => {
                          if (next) {
                            onClosePdfOriginal();
                            onToast(translate('已切换至电子书模式以显示对照译文'));
                          }
                          translation.setVisible(next);
                        },
                        setShowSavedTranslations: (next: boolean) => {
                          if (next) onClosePdfOriginal();
                          translation.setShowSavedTranslations(next);
                        },
                      }
                    : translation
                }
                wholeBook={translation.wholeBook}
                onTranslateBook={() => {
                  if (pdfOriginalOpen) onClosePdfOriginal();
                  translation.translateBook();
                }}
                onStopBookTranslation={translation.pauseWholeBook}
                narrationLanguage={audioChapterIndex === null ? undefined : audioTranslationLanguage ?? null}
                canListenToTranslation={
                  translation.hasChapterTranslation || (audioChapterIndex !== null && audioChapterIndex !== chapterIndex)
                }
                onListen={(lang) => {
                  if (pdfOriginalOpen && lang) onClosePdfOriginal();
                  onChooseNarrationLanguage(lang);
                }}
                translationColor={settings.translationTextColor ?? 'default'}
                readerTheme={settings.theme}
                onChangeTranslationColor={(translationTextColor) => onUpdateSettings({ translationTextColor })}
                onClose={onClosePanel}
              />
            )}

            {activePanel === 'search' && (
              <SearchDrawer
                allChapters={allChapters}
                initialQuery={searchQuery}
                hits={searchHits}
                hitsQuery={searchQuery.trim()}
                activeIndex={activeSearchHitIndex}
                onQueryChange={onSearchQueryChange}
                onSelectHit={onSelectSearchHit}
                onClose={onClosePanel}
              />
            )}

            {pluginDrawers
              .filter((drawer) => drawer.layer === 'panel')
              .map((drawer) => {
                const element = renderIsolatedPluginDrawer(drawer, drawerSession);
                return (
                  element && (
                    <PluginErrorBoundary
                      key={drawer.id}
                      pluginId={drawer.pluginId}
                      variant="drawer"
                      resetKey={`${book.id}:${activePanel}`}
                      onClose={onClosePanel}
                    >
                      {element}
                    </PluginErrorBoundary>
                  )
                );
              })}

            {activePanel === 'shortcuts' && (
              <ShortcutsDrawer notesEnabled={notesEnabled} aiEnabled={canUseAi} onClose={onClosePanel} />
            )}
          </>
        )}
      </MotionPresence>

      <MotionPresence>
        {!leavingScreen && lookup && (
          <WordLookupDrawer
            key={lookup.snapshot.sessionId}
            selection={lookup.snapshot}
            sourceLanguage={lookup.sourceLanguage}
            defaultTargetLanguage={translationLanguage}
            translationReady={translationReady}
            engine={translationEngine}
            aiSettings={aiSettings}
            onPauseListening={isAudioPlayingForThisBook ? onToggleAudioPlay : undefined}
            onToast={onToast}
            searchOccurrences={onSearchLookupOccurrences}
            onJump={onJumpFromLookup}
            onSaveNote={notesEnabled && lookup.annotation ? onSaveLookupTranslation : undefined}
            onAskAi={
              !aiEnabled || lookup.snapshot.isPrivate
                ? undefined
                : () => {
                    const { text, blockIndex, bookId } = lookup.snapshot;
                    const prompt = translate('请解释选中文字「{w}」的含义和用法，再用{language}给一个例句。', {
                      w: text,
                      language: studyLanguages[lookup.sourceLanguage],
                    });
                    if (onOpenAgentDrawer) {
                      onOpenAgentDrawer({
                        bookId,
                        quote: text,
                        prompt,
                        autoSend: true,
                      });
                    } else {
                      onAskAiFromLookupFallback({
                        text,
                        blockIndex: lookup.annotation?.blockIndex ?? blockIndex,
                        autoTrigger: true,
                        prompt,
                      });
                    }
                  }
            }
            onTraceInBook={
              !aiEnabled || lookup.snapshot.isPrivate || !onOpenAgentDrawer
                ? undefined
                : () => {
                    onOpenAgentDrawer({
                      bookId: lookup.snapshot.bookId,
                      prompt: translate(
                        '请调用 trace_term_in_book 帮我按章节时间线梳理「{term}」在这本书中的出场、定义与演变脉络，并标注出处。',
                        { term: lookup.snapshot.text.trim() },
                      ),
                      autoSend: true,
                    });
                  }
            }
            onClose={onCloseLookup}
          />
        )}
      </MotionPresence>

      {pluginDrawers
        .filter((drawer) => drawer.layer === 'overlay')
        .map((drawer) => {
          const element = !leavingScreen ? renderIsolatedPluginDrawer(drawer, drawerSession) : null;
          return (
            <MotionPresence key={drawer.id}>
              {element && (
                <PluginErrorBoundary
                  key={drawer.id}
                  pluginId={drawer.pluginId}
                  variant="drawer"
                  resetKey={`${book.id}:${drawerSession.thoughtAnnotation?.id ?? ''}`}
                  onClose={drawerSession.closeThought}
                >
                  {element}
                </PluginErrorBoundary>
              )}
            </MotionPresence>
          );
        })}
    </>
  );
});
