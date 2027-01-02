import type { BookMeta } from '../../types/book';

/**
 * Placeholder card state for a book or media item that is still importing or
 * transcribing on the bookshelf.
 */
export interface PendingBookImport {
  id: string;
  name: string;
  bookId?: string;
  saved?: boolean;
  cover?: Pick<BookMeta, 'title' | 'author' | 'format' | 'coverDataUrl' | 'coverTheme'>;
  progress: number | null;
  status: string;
  /**
   * The book is on the shelf, but its transcript is still being made. The
   * card keeps showing the progress instead of the finished book.
   */
  working?: boolean;
}

/**
 * Host-side collection operations passed to the bookshelf shell.
 * Driven strictly by installed `.plipx` media source plugins — zero concrete
 * video-site or fallback protocol plumbing.
 */
export interface ShelfBatchImportResult {
  readonly imported: number;
  readonly failed: number;
  readonly lastError?: string;
}

export interface ShelfMediaSourceHost {
  readonly importCollectionItems: (
    videoIds: string[],
    collectionId: string,
    onProgress?: (done: number, total: number, failed: number) => void,
  ) => Promise<ShelfBatchImportResult | void>;
  readonly importCollectionVideo: (videoId: string, collectionId: string) => Promise<void>;
  readonly refreshCollection: (collectionId: string) => Promise<void>;
}
