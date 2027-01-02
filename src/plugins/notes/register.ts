import { createElement, lazy } from 'react';
import { Highlighter } from '../../components/icons/IconfontIcons';
import { localizeLabel, translate } from '../../lib/i18n';
import type { PlipPluginContext } from '../../core/plugins/pluginContext';

export const NOTES_PLUGIN_ID = 'feature.notes';
const NOTES_KNOWLEDGE_PROVIDER_ID = 'notes.annotations';

/**
 * Register the Notes plugin's runtime contributions through `PlipPluginContext`:
 * - agent tools (`search_my_notes` / `create_reading_note`)
 * - `knowledge.provider`: `notes.annotations` (public-only highlights & thoughts search)
 * - `reader.drawer`: notes panel & thought editor overlay
 * - `workspace.page`: Notes Center workspace tab (`notes`)
 *
 * All implementations (including Notes i18n, knowledge provider, agent tools,
 * and UI components) load lazily on first use so `hostSdk` & `zod` stay out
 * of the initial startup bundle.
 */
export function registerNotesPlugin(ctx: PlipPluginContext): void {
  let translationsLoaded = false;
  const ensureTranslations = async () => {
    if (translationsLoaded) return;
    translationsLoaded = true;
    const { registerNotesTranslations } = await import('./i18n');
    registerNotesTranslations(ctx);
  };

  const LazyNotesCenterView = lazy(async () => {
    const [, mod] = await Promise.all([
      ensureTranslations(),
      import('./components/NotesCenterView'),
    ]);
    return { default: mod.NotesCenterView };
  });

  ctx.registerAgentTools(async <TTool>() => {
    const [, { createNotesAgentToolContributions }] = await Promise.all([
      ensureTranslations(),
      import('./agentTools'),
    ]);
    return createNotesAgentToolContributions<TTool>();
  });

  ctx.registerKnowledgeProvider({
    id: NOTES_KNOWLEDGE_PROVIDER_ID,
    label: () => localizeLabel('想法与划线'),
    order: 20,
    privacy: 'public-only',
    search: async (query) => {
      const [, { createNotesKnowledgeProvider }] = await Promise.all([
        ensureTranslations(),
        import('./knowledgeProvider'),
      ]);
      return createNotesKnowledgeProvider().search(query);
    },
  });

  ctx.registerReaderDrawer(
    async () => {
      const [, mod] = await Promise.all([
        ensureTranslations(),
        import('./readerDrawers'),
      ]);
      return mod.notesReaderDrawers;
    },
    { panels: ['notes', 'thought'] },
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
