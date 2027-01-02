import { createElement, type ComponentType } from 'react';
import type { PlipPluginContext } from '../../core/plugins/hostSdk';
import type { NotesCenterViewProps } from './components/NotesCenterView';
import { registerNotesTranslations, translate } from './i18n';
import { createNotesKnowledgeProvider } from './knowledgeProvider';

export interface NotesPluginRegistrationDeps {
  icon: ComponentType<{ className?: string }>;
  loadAgentTools: Parameters<PlipPluginContext['registerAgentTools']>[0];
  loadReaderDrawers: Parameters<PlipPluginContext['registerReaderDrawer']>[0];
  NotesCenterComponent: ComponentType<NotesCenterViewProps>;
}

/**
 * Shared runtime registration for the Notes feature plugin, used by both
 * built-in lazy registration (`register.ts`) and standalone `.plipx` CJS
 * packaging (`packageEntry.tsx`) so slot metadata and props never drift.
 */
export function registerNotesPluginCore(
  ctx: PlipPluginContext,
  {
    icon,
    loadAgentTools,
    loadReaderDrawers,
    NotesCenterComponent,
  }: NotesPluginRegistrationDeps,
): void {
  registerNotesTranslations(ctx);
  ctx.registerAgentTools(loadAgentTools);
  ctx.registerKnowledgeProvider(createNotesKnowledgeProvider());
  ctx.registerReaderDrawer(loadReaderDrawers, { panels: ['notes', 'thought'] });
  ctx.registerWorkspacePage({
    id: 'notes.center',
    tabId: 'notes',
    label: () => translate('笔记'),
    icon,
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
      return createElement(NotesCenterComponent, {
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
