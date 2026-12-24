import type { HighlightColor } from '../../../types/book';

export interface NotesFilters {
  bookId: string;
  color: HighlightColor | 'all';
  kind: 'all' | 'thoughts' | 'highlights';
  query: string;
}

export const DEFAULT_NOTES_FILTERS: NotesFilters = { bookId: 'all', color: 'all', kind: 'all', query: '' };
