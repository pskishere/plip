export const DISMISS_PRIORITY = {
  popover: 40,
  selection: 30,
  drawer: 20,
  mode: 10,
  exit: 0,
} as const;

export type DismissPriorityName = keyof typeof DISMISS_PRIORITY;

interface DismissEntry {
  readonly id: number;
  readonly priority: number;
  readonly close: () => void;
}

/**
 * Deterministic priority + LIFO dismiss stack for Escape, Android Back, and iOS swipe-back.
 * Higher priority closes first; within the same priority, the most recently pushed item closes first.
 */
export class DismissStack {
  private nextId = 1;
  private entries: DismissEntry[] = [];

  push(close: () => void, priority: number | DismissPriorityName = 'drawer'): () => void {
    const level = typeof priority === 'number' ? priority : DISMISS_PRIORITY[priority];
    const entry: DismissEntry = { id: this.nextId++, priority: level, close };
    this.entries.push(entry);
    this.entries.sort((a, b) => (a.priority !== b.priority ? b.priority - a.priority : b.id - a.id));
    return () => {
      this.entries = this.entries.filter((item) => item.id !== entry.id);
    };
  }

  dismissTop(): boolean {
    const top = this.entries[0];
    if (!top) return false;
    this.entries = this.entries.slice(1);
    top.close();
    return true;
  }

  get size(): number {
    return this.entries.length;
  }
}
