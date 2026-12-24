import { registerAgentToolProvider } from '../../core/plugins/agentTools';
import { registerReaderDrawerProvider } from '../../components/reader/readerDrawerSlot';

export const NOTES_PLUGIN_ID = 'feature.notes';

/**
 * Register the Notes plugin's runtime contributions:
 * - agent tools (`search_my_notes` / `create_reading_note`)
 * - `reader.drawer`: the thought editor overlay
 * Implementations are lazy-loaded so they stay out of the startup bundle.
 */
export function registerNotesPlugin(): () => void {
  const disposers = [
    registerAgentToolProvider({
      pluginId: NOTES_PLUGIN_ID,
      load: async <TTool>() => {
        const { createNotesAgentToolContributions } = await import('./agentTools');
        return createNotesAgentToolContributions<TTool>();
      },
    }),
    registerReaderDrawerProvider({
      pluginId: NOTES_PLUGIN_ID,
      load: () => import('./readerDrawers').then((module) => module.notesReaderDrawers),
    }),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
