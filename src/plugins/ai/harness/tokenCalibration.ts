import { estimateTokens } from './compaction.ts';

/** Minimum accepted provider-tokens / estimated-tokens ratio. */
export const MIN_PLAUSIBLE_RATIO = 0.3;

/** Maximum accepted provider-tokens / estimated-tokens ratio. */
export const MAX_PLAUSIBLE_RATIO = 3.0;

/** Minimum accumulated estimated tokens required before adjusting the scale factor. */
export const MIN_CALIBRATION_TOKENS = 256;

export interface TokenCalibrationRoundSample {
  /** Provider-reported prompt token count for this round. */
  promptTokens: number;
  /** Number of messages sent to the provider in this round. */
  sentMessageCount: number;
  /** Estimated token count of the newly appended text since the previous round. */
  appendedTextCharsOrTokens: number;
  /** Stable signature of the active tool schema list for this round. */
  toolSignature: string;
  /** Monotonic counter incremented whenever prior context is compacted or rewritten. */
  contextRewrites: number;
  /** True when the round includes image inputs whose token cost is non-textual. */
  hasImages: boolean;
}

export interface TokenCalibrationStats {
  scale: number;
  calibrated: boolean;
  providerTokenSum: number;
  estimatedTokenSum: number;
  acceptedSamples: number;
  rejectedSamples: number;
  skippedSamples: number;
  totalRounds: number;
  lastPromptTokens: number;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1.0;
  return Math.min(MAX_PLAUSIBLE_RATIO, Math.max(MIN_PLAUSIBLE_RATIO, value));
}

/**
 * Online per-session token calibration (inspired by WeKnora's calibration.go).
 *
 * Compares provider-reported prompt token deltas across clean consecutive rounds
 * against Plip's local `estimateTokens` heuristic, gradually calibrating a bounded
 * scale factor without relying on provider-specific tokenizer binaries.
 */
export class TokenCalibrator {
  private scale: number;
  private calibrated: boolean;
  private providerSum: number;
  private estimatedSum: number;
  private acceptedSamples: number;
  private rejectedSamples: number;
  private skippedSamples: number;
  private totalRounds: number;
  private prevPrompt: number;
  private prevSent: number;
  private prevToolSignature: string;
  private prevRewrites: number;

  constructor(initialScale = 1.0) {
    this.scale = clampRatio(initialScale);
    this.calibrated = false;
    this.providerSum = 0;
    this.estimatedSum = 0;
    this.acceptedSamples = 0;
    this.rejectedSamples = 0;
    this.skippedSamples = 0;
    this.totalRounds = 0;
    this.prevPrompt = 0;
    this.prevSent = 0;
    this.prevToolSignature = '';
    this.prevRewrites = 0;
  }

  /**
   * Records provider usage for a completed round and returns the current scale factor.
   *
   * Only compares consecutive rounds when the prefix is stable (no context rewrite,
   * unchanged tool schema signature, strictly growing message count and prompt tokens,
   * and no image attachments) and the observed ratio lies within `[0.3, 3.0]`.
   */
  recordRoundUsage(sample: TokenCalibrationRoundSample): number {
    this.totalRounds += 1;

    if (!Number.isFinite(sample.promptTokens) || sample.promptTokens <= 0) {
      this.skippedSamples += 1;
      // Clear baseline so a missing-usage round cannot distort the next round's delta.
      this.prevPrompt = 0;
      this.prevSent = 0;
      this.prevToolSignature = '';
      this.prevRewrites = sample.contextRewrites;
      return this.scale;
    }

    const appendedEstimatedTokens = sample.appendedTextCharsOrTokens;
    const canCompare =
      this.prevPrompt > 0 &&
      sample.promptTokens > this.prevPrompt &&
      sample.contextRewrites === this.prevRewrites &&
      sample.toolSignature === this.prevToolSignature &&
      sample.sentMessageCount > this.prevSent &&
      !sample.hasImages &&
      Number.isFinite(appendedEstimatedTokens) &&
      appendedEstimatedTokens > 0;

    if (canCompare) {
      const counted = sample.promptTokens - this.prevPrompt;
      const ratio = counted / appendedEstimatedTokens;
      if (ratio >= MIN_PLAUSIBLE_RATIO && ratio <= MAX_PLAUSIBLE_RATIO) {
        this.providerSum += counted;
        this.estimatedSum += appendedEstimatedTokens;
        this.acceptedSamples += 1;
        if (this.estimatedSum >= MIN_CALIBRATION_TOKENS) {
          this.scale = clampRatio(this.providerSum / this.estimatedSum);
          this.calibrated = true;
        }
      } else {
        this.rejectedSamples += 1;
      }
    } else {
      this.skippedSamples += 1;
    }

    this.prevPrompt = sample.promptTokens;
    this.prevSent = sample.sentMessageCount;
    this.prevToolSignature = sample.toolSignature;
    this.prevRewrites = sample.contextRewrites;

    return this.scale;
  }

  /** Estimates tokens for `text` using Plip's heuristic scaled by the calibrated ratio. */
  estimateScaledTokens(text: string): number {
    if (!text) return 0;
    const base = estimateTokens(text);
    return Math.ceil(base * this.scale);
  }

  getScale(): number {
    return this.scale;
  }

  getStats(): TokenCalibrationStats {
    return {
      scale: this.scale,
      calibrated: this.calibrated,
      providerTokenSum: this.providerSum,
      estimatedTokenSum: this.estimatedSum,
      acceptedSamples: this.acceptedSamples,
      rejectedSamples: this.rejectedSamples,
      skippedSamples: this.skippedSamples,
      totalRounds: this.totalRounds,
      lastPromptTokens: this.prevPrompt,
    };
  }

  reset(initialScale = 1.0): void {
    this.scale = clampRatio(initialScale);
    this.calibrated = false;
    this.providerSum = 0;
    this.estimatedSum = 0;
    this.acceptedSamples = 0;
    this.rejectedSamples = 0;
    this.skippedSamples = 0;
    this.totalRounds = 0;
    this.prevPrompt = 0;
    this.prevSent = 0;
    this.prevToolSignature = '';
    this.prevRewrites = 0;
  }
}

export function createTokenCalibrator(initialScale?: number): TokenCalibrator {
  return new TokenCalibrator(initialScale);
}
