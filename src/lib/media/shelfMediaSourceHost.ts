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
