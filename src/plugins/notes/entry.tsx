import { deferredTab } from '../../components/common/deferredTab';

/**
 * Public surface of the built-in Notes plugin (`feature.notes`). The host imports only
 * from this entry; everything under `./components` is plugin-internal.
 */
export const [NotesCenterView, notesTabFallback] = deferredTab(() =>
  import('./components/NotesCenterView').then((module) => ({
    default: module.NotesCenterView,
  })),
);

export { ThoughtDrawer } from './components/ThoughtDrawer';
export { DEFAULT_NOTES_FILTERS, type NotesFilters } from './components/notesFilters';
