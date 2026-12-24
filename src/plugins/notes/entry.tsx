import { deferredTab } from '../../components/common/deferredTab';

export const [NotesCenterView, notesTabFallback] = deferredTab(() =>
  import('../../components/notes/NotesCenterView').then((module) => ({
    default: module.NotesCenterView,
  })),
);
