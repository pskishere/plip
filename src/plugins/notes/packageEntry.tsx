import { createElement } from 'react';
import { Highlighter, type PlipPluginContext } from '../../core/plugins/hostSdk';
import { createNotesAgentToolContributions } from './agentTools';
import { registerNotesTranslations, translate } from './i18n';
import { notesReaderDrawers } from './readerDrawers';
import { NotesCenterView } from './components/NotesCenterView';
import { ThoughtDrawer } from './components/ThoughtDrawer';
import { DEFAULT_NOTES_FILTERS } from './components/notesFilters';

/**
 * Standalone `.plipx` entry for the Notes feature plugin (`plip.notes`).
 * Uses static imports inside the bundle so the compiled CJS output stays free of `import()`.
 */
export function activate(ctx: PlipPluginContext): void {
  registerNotesTranslations(ctx);
  ctx.registerAgentTools(<TTool,>() => createNotesAgentToolContributions<TTool>());
  ctx.registerReaderDrawer(async () => notesReaderDrawers);
  ctx.registerWorkspacePage({
    id: 'notes.center',
    tabId: 'notes',
    label: () => translate('笔记'),
    icon: Highlighter,
    order: 40,
    priority: 'secondary',
    allowPrivate: true,
    render: (pageCtx) => {
      if (
        !pageCtx.openBookAtAnnotation
        || !pageCtx.updateAnnotation
        || !pageCtx.deleteAnnotation
        || !pageCtx.exportBookNotes
      ) {
        return null;
      }
      return createElement(NotesCenterView, {
        key: pageCtx.privateLockRevision,
        books: pageCtx.books,
        annotations: pageCtx.annotations,
        onOpenBookAt: pageCtx.openBookAtAnnotation,
        onAskAiAboutNote: pageCtx.askAiAboutNote,
        onUpdateAnnotation: pageCtx.updateAnnotation,
        onDeleteAnnotation: pageCtx.deleteAnnotation,
        onExportBookNotes: pageCtx.exportBookNotes,
        exportTargets: pageCtx.exportTargets,
        onExportBookNotesToPlugin: pageCtx.exportBookNotesToPlugin,
      });
    },
  });
}

export { NotesCenterView, ThoughtDrawer, DEFAULT_NOTES_FILTERS };
