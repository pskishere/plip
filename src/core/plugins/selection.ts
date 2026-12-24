export type SelectionSource = 'reflow' | 'pdf' | 'media-cue' | 'ios-native';

/**
 * Immutable snapshot captured before clearing DOM Selection or starting async actions
 * (word lookup, translation, notes, or AI queries).
 */
export interface SelectionSnapshot {
  readonly sessionId: string;
  readonly bookId: string;
  readonly isPrivate: boolean;
  readonly chapterIndex: number;
  readonly blockIndex: number;
  readonly endBlockIndex?: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly language?: string;
  readonly source: SelectionSource;
}

/**
 * Read-only search occurrence passed from the Reader host to word-lookup or
 * plugin drawers without exposing raw `ChapterData[]` internals.
 */
export interface ReaderSearchHit {
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly blockIndex: number;
  readonly textOffset: number;
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

let selectionSeq = 0;

export function createSelectionSessionId(): string {
  selectionSeq += 1;
  return `sel_${Date.now().toString(36)}_${selectionSeq.toString(36)}`;
}

export function freezeSelectionSnapshot(snapshot: SelectionSnapshot): Readonly<SelectionSnapshot> {
  return Object.freeze({ ...snapshot });
}

export function captureSelectionSnapshot(
  input: Omit<SelectionSnapshot, 'sessionId'> & { sessionId?: string },
): Readonly<SelectionSnapshot> {
  const startOffset = Number.isFinite(input.startOffset) ? Math.max(0, Math.floor(input.startOffset)) : 0;
  const endOffset = Number.isFinite(input.endOffset)
    ? Math.max(startOffset, Math.floor(input.endOffset))
    : startOffset;
  return freezeSelectionSnapshot({
    sessionId: input.sessionId || createSelectionSessionId(),
    bookId: input.bookId,
    isPrivate: Boolean(input.isPrivate),
    chapterIndex: Math.max(0, Math.floor(input.chapterIndex)),
    blockIndex: Math.max(0, Math.floor(input.blockIndex)),
    ...(input.endBlockIndex !== undefined ? { endBlockIndex: Math.max(0, Math.floor(input.endBlockIndex)) } : {}),
    text: input.text,
    startOffset,
    endOffset,
    ...(input.language ? { language: input.language } : {}),
    source: input.source,
  });
}
