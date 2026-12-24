export const LISTENING_SAVE_INTERVAL_SECONDS = 15;

export class PlaybackClock {
  private playingSince: number | null = null;
  private unsavedMs = 0;
  private sleepRemainingMs: number | null = null;
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  start() {
    this.playingSince ??= this.now();
  }

  pause() {
    this.advance();
    this.playingSince = null;
  }

  setSleepSeconds(seconds: number | null) {
    this.advance();
    this.sleepRemainingMs = seconds === null ? null : seconds * 1000;
  }

  clearReadingRemainder() {
    this.unsavedMs = 0;
  }

  get volume() {
    return this.sleepRemainingMs === null ? 1 : Math.min(1, Math.max(0.08, this.sleepRemainingMs / 10_000));
  }

  read(flush = false) {
    this.advance();
    const seconds = Math.floor(this.unsavedMs / 1000);
    const sleepExpired = this.sleepRemainingMs === 0;
    const readingSeconds = flush || sleepExpired || seconds >= LISTENING_SAVE_INTERVAL_SECONDS ? seconds : 0;
    this.unsavedMs -= readingSeconds * 1000;
    return {
      readingSeconds,
      sleepRemainingSeconds: this.sleepRemainingMs === null ? null : Math.ceil(this.sleepRemainingMs / 1000),
      sleepExpired,
    };
  }

  private advance() {
    if (this.playingSince === null) return;
    const now = this.now();
    const elapsed = now - this.playingSince;
    this.playingSince = now;
    this.unsavedMs += elapsed;
    if (this.sleepRemainingMs !== null) {
      this.sleepRemainingMs = Math.max(0, this.sleepRemainingMs - elapsed);
    }
  }
}
