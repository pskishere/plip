import { Highlighter, type PlipPluginContext } from '../../core/plugins/hostSdk';
import { createNotesAgentToolContributions } from './agentTools';
import { registerNotesPluginCore } from './registerCore';
import { notesReaderDrawers } from './readerDrawers';
import { NotesCenterView } from './components/NotesCenterView';
import { ThoughtDrawer } from './components/ThoughtDrawer';
import { DEFAULT_NOTES_FILTERS } from './components/notesFilters';

/**
 * Standalone `.plipx` entry for the Notes feature plugin (`plip.notes`).
 * Uses static imports inside the bundle so the compiled CJS output stays free of `import()`.
 */
export function activate(ctx: PlipPluginContext): void {
  registerNotesPluginCore(ctx, {
    icon: Highlighter,
    loadAgentTools: <TTool,>() => createNotesAgentToolContributions<TTool>(),
    loadReaderDrawers: async () => notesReaderDrawers,
    NotesCenterComponent: NotesCenterView,
  });
}

export { NotesCenterView, ThoughtDrawer, DEFAULT_NOTES_FILTERS };
