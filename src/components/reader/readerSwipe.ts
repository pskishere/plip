export function readerSwipeDirection(dx: number, dy: number): 'next' | 'prev' | undefined {
  const distance = Math.abs(dx);
  if (distance < 9 || distance < Math.abs(dy) * 1.15) return undefined;
  return dx < 0 ? 'next' : 'prev';
}

export function completedReaderSwipe(dx: number, dy: number, elapsedMs: number) {
  const distance = Math.abs(dx);
  const isFlick = distance >= 18 && distance / Math.max(1, elapsedMs) >= 0.35;
  return distance >= 28 || isFlick ? readerSwipeDirection(dx, dy) : undefined;
}
