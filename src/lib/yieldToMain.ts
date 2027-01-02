interface SchedulerWithYield {
  yield?: () => Promise<void>;
}

/**
 * Yield to the main thread so pending user interactions and paints can run
 * before continuing long-running loops (INP optimization).
 * Uses `scheduler.yield()` when available to keep continuation priority,
 * falling back to a macrotask timer on older runtimes.
 */
export function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: SchedulerWithYield }).scheduler;
  if (typeof scheduler?.yield === 'function') {
    return scheduler.yield();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
