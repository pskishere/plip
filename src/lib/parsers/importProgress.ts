// The optional fraction describes completed parsing work, before the book is saved.
export type BookParseProgress = (status: string, fraction?: number) => void;

// Bound UI updates for books with thousands of pages or spine entries.
export function shouldReportReadProgress(completed: number, total: number): boolean {
  return completed === total || completed % Math.max(1, Math.ceil(total / 100)) === 0;
}
