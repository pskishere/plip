import type { ReaderDrawerContribution } from '../../components/reader/readerDrawerSlot';
import { AiCompanionDrawer } from './components/AiCompanionDrawer';

/** `reader.drawer` contributions of the AI plugin (loaded lazily by the reader). */
export const aiReaderDrawers: ReadonlyArray<ReaderDrawerContribution> = [
  {
    id: 'ai.companion',
    layer: 'panel',
    render: (session) => {
      if (!session.canUseAi || session.activePanel !== 'ai' || !session.currentChapter) return null;
      return (
        <AiCompanionDrawer
          book={session.book}
          currentChapter={session.currentChapter}
          messages={session.aiMessages}
          aiSettings={session.aiSettings}
          onOpenAiSettings={session.onOpenAiSettings}
          pendingQuote={session.pendingAiQuote}
          onClearPendingQuote={session.clearPendingAiQuote}
          onUpdateMessages={session.updateAiMessages}
          onJumpToReference={session.jumpTo}
          onSaveAsThought={session.saveAiAsThought}
          onClose={session.closePanel}
        />
      );
    },
  },
];
