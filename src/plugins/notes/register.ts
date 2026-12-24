import { createElement, lazy } from 'react';
import { Highlighter } from '../../components/icons/IconfontIcons';
import type { PlipPluginContext } from '../../core/plugins/pluginContext';
import { registerNotesTranslations, translate } from './i18n';

export const NOTES_PLUGIN_ID = 'feature.notes';

const LazyNotesCenterView = lazy(() =>
  import('./components/NotesCenterView').then((module) => ({
    default: module.NotesCenterView,
  })),
);

/**
 * Register the Notes plugin's runtime contributions through `PlipPluginContext`:
 * - agent tools (`search_my_notes` / `create_reading_note`)
 * - `reader.drawer`: notes panel & thought editor overlay
 * - `workspace.page`: Notes Center workspace tab (`notes`)
 * Implementations are lazy-loaded so they stay out of the startup bundle.
 */
export function registerNotesPlugin(ctx: PlipPluginContext): void {
  registerNotesTranslations(ctx);
  ctx.registerAgentTools(async <TTool>() => {
    const { createNotesAgentToolContributions } = await import('./agentTools');
    return createNotesAgentToolContributions<TTool>();
  });
  ctx.registerReaderDrawer(() =>
    import('./readerDrawers').then((module) => module.notesReaderDrawers),
  );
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
      return createElement(LazyNotesCenterView, {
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
