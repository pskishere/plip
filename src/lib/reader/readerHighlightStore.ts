export type ReaderHighlightLayer = 'search' | 'search-active' | 'tts';

export type ReaderHighlightChangeTarget = ReaderHighlightLayer | 'all';

type ReaderHighlightListener = (target: ReaderHighlightChangeTarget) => void;

const EMPTY_GROUPS: readonly (readonly Range[])[] = [];

/**
 * Per-reader reactive store for non-destructive tight highlight layers
 * (search matches, active jumped search match, and TTS narrated sentence).
 *
 * Keeps DOM text nodes untouched so active text selection and character offsets
 * are never disrupted, while letting the tight overlay hook paint glyph-height
 * rects without WebKit's full-line-height `::highlight(...)` bleed.
 */
export class ReaderHighlightStore {
  private readonly layers = new Map<ReaderHighlightLayer, readonly (readonly Range[])[]>();
  private readonly listeners = new Set<ReaderHighlightListener>();

  setGroups(layer: ReaderHighlightLayer, groups: readonly (readonly Range[])[]): void {
    const nonEmpty = groups.filter((group) => group.length > 0);
    if (nonEmpty.length === 0) {
      if (!this.layers.has(layer)) return;
      this.layers.delete(layer);
    } else {
      this.layers.set(layer, nonEmpty);
    }
    this.emit(layer);
  }

  clear(layer: ReaderHighlightLayer): void {
    if (!this.layers.has(layer)) return;
    this.layers.delete(layer);
    this.emit(layer);
  }

  clearAll(): void {
    if (this.layers.size === 0) return;
    this.layers.clear();
    this.emit('all');
  }

  getGroups(layer: ReaderHighlightLayer): readonly (readonly Range[])[] {
    return this.layers.get(layer) ?? EMPTY_GROUPS;
  }

  hasAny(): boolean {
    return this.layers.size > 0;
  }

  notifyLayout(): void {
    this.emit('all');
  }

  subscribe(listener: ReaderHighlightListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(target: ReaderHighlightChangeTarget): void {
    for (const listener of this.listeners) {
      listener(target);
    }
  }
}
