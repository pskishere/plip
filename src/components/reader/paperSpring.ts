/**
 * Critically-damped spring physics and single-page curl projection helpers
 * modeled after UIKit / Apple Books (`CASpringAnimation`, ζ = 1.0).
 *
 * Pure math module — zero DOM dependencies so it can be verified directly
 * under Node's test runner and reused across curl, slide, and rebound motion.
 */

export interface SpringState {
  value: number;
  velocity: number;
}

export interface SpringConfig {
  /** Starting value (normalized 0..1 or px). */
  from: number;
  /** Target resting value. */
  to: number;
  /** Initial velocity in units per second (exact C1 continuity on gesture release). */
  velocityPerSec: number;
  /** Apple SwiftUI-style spring response time in seconds (lower = snappier, ~0.32–0.44s). */
  responseSec: number;
}

const TWO_PI = Math.PI * 2;

/**
 * Closed-form critically-damped harmonic spring (ζ = 1.0) at elapsed time `tSec`.
 * Guarantees C1 velocity continuity at t = 0 and crisp non-oscillatory settling.
 */
export function evaluateCriticalSpring(config: SpringConfig, tSec: number): SpringState {
  const t = Math.max(0, tSec);
  const response = Math.max(0.08, config.responseSec);
  const omega = TWO_PI / response;
  const d0 = config.from - config.to;
  const v0 = Number.isFinite(config.velocityPerSec) ? config.velocityPerSec : 0;
  const decay = Math.exp(-omega * t);
  const c2 = v0 + omega * d0;
  const displacement = (d0 + c2 * t) * decay;
  const velocity = (v0 - omega * c2 * t) * decay;
  return {
    value: config.to + displacement,
    velocity,
  };
}

/**
 * Computes when a critically-damped spring settles within `epsilon` of its target.
 * Bounded so rapid flicks finish briskly and gentle drags never hang indefinitely.
 */
export function computeCriticalSpringDurationMs(
  config: SpringConfig,
  options?: { epsilon?: number; minMs?: number; maxMs?: number; stopOnCross?: boolean },
): number {
  const epsilon = options?.epsilon ?? 0.0018;
  const minMs = options?.minMs ?? 190;
  const maxMs = options?.maxMs ?? 540;
  const stopOnCross = options?.stopOnCross ?? false;
  const travelDir = Math.sign(config.to - config.from);
  const stepSec = 0.008;
  const maxSec = maxMs / 1000;
  const startSec = stopOnCross ? stepSec : minMs / 1000;
  for (let t = startSec; t <= maxSec; t += stepSec) {
    const state = evaluateCriticalSpring(config, t);
    if (stopOnCross && travelDir !== 0 && (state.value - config.to) * travelDir >= -epsilon) {
      return Math.round(Math.max(90, t * 1000));
    }
    if (t * 1000 >= minMs && Math.abs(state.value - config.to) <= epsilon && Math.abs(state.velocity) <= epsilon * 12) {
      return Math.round(t * 1000);
    }
  }
  return maxMs;
}

/** Computes a ~120Hz WAAPI keyframe step count so spring motion stays silky on ProMotion displays. */
export function computeSpringStepCount(durationMs: number, minSteps = 28, maxSteps = 64): number {
  return Math.max(minSteps, Math.min(maxSteps, Math.ceil(durationMs / 8)));
}

/**
 * Samples a critically-damped spring into evenly spaced normalized values [0..steps]
 * for GPU-composited Web Animations (`easing: 'linear'`), clamping any extreme
 * high-velocity overshoot cleanly to `[minVal, maxVal]` so sheets never bounce past flat.
 */
export function sampleCriticalSpringValues(
  config: SpringConfig,
  durationMs: number,
  steps = 32,
  clampBounds?: { min: number; max: number },
): number[] {
  const count = Math.max(4, Math.round(steps));
  const durationSec = Math.max(0.05, durationMs / 1000);
  const values: number[] = [];
  for (let i = 0; i <= count; i++) {
    if (i === 0) {
      values.push(config.from);
      continue;
    }
    if (i === count) {
      values.push(config.to);
      continue;
    }
    let v = evaluateCriticalSpring(config, (durationSec * i) / count).value;
    if (clampBounds) {
      v = Math.min(clampBounds.max, Math.max(clampBounds.min, v));
    }
    values.push(v);
  }
  return values;
}

/**
 * Apple Books tap-to-turn easing curve: brief organic lift off the paper stack,
 * swift effortless sweep across the middle, and a long critically-damped landing tail.
 */
export function appleTapCurlEase(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  // Blend a smooth quadratic lift into a C1-continuous critically-damped tail (ζ = 1)
  // that carries the exact lift exit velocity into a smooth asymptotic landing.
  const split = 0.22;
  const liftY = 0.14;
  if (u < split) {
    const r = u / split;
    return r * r * liftY;
  }
  const span = 1 - split;
  const dt = u - split;
  const v0 = (2 * liftY) / split;
  const d0 = liftY - 1;
  const omega = 7.8;
  const c2 = v0 + omega * d0;
  const evalTail = (tau: number) => 1 + (d0 + c2 * tau) * Math.exp(-omega * tau);
  const raw = evalTail(dt);
  const end = evalTail(span);
  return liftY + (1 - liftY) * ((raw - liftY) / (end - liftY));
}

/**
 * Cylinder roll width fraction at bend `phase` (0..1).
 * Tuned to Apple Books' crisp, realistic paper bend radius (tighter than a floppy foil).
 */
export function curlCylinderSpan(phase: number): number {
  const p = Math.min(1, Math.max(0, phase));
  return 0.19 + 0.34 * Math.sin(Math.PI * p);
}

/**
 * Exact normalized travel (0..1) of the curling leaf's outer edge across a 2*width
 * full spread turn (used for dual-page spread 1:1 pointer tracking).
 */
export function outerEdgeTravelAtPhase(phase: number): number {
  const p = Math.min(1, Math.max(0, phase));
  const span = curlCylinderSpan(p);
  const crease = (1 - p) - p * span;
  const radius = span / Math.PI;
  const shiftAt = (u: number) => {
    const t = Math.min(1, Math.max(0, (u - crease) / span));
    const angle = Math.PI * t;
    return radius * (Math.sin(angle) - angle) - 2 * Math.max(0, u - crease - span);
  };
  return Math.min(1, Math.max(0, -(shiftAt(1) - shiftAt(0)) / 2));
}

/**
 * Normalized rightmost visible edge position (1 at right edge, 0 at left hinge)
 * of a single-page curling leaf. Accounts for the rolling cylinder crest once the
 * leaf folds past 90° so single-page drag & reverse-unroll map 1:1 across 100%
 * of the viewport with zero dead offscreen time.
 */
export function singlePageVisibleEdgeAtPhase(phase: number): number {
  const p = Math.min(1, Math.max(0, phase));
  const span = curlCylinderSpan(p);
  const crease = (1 - p) - p * span;
  const radius = span / Math.PI;
  const xAt = (u: number) => {
    const t = Math.min(1, Math.max(0, (u - crease) / span));
    const angle = Math.PI * t;
    const shift = radius * (Math.sin(angle) - angle) - 2 * Math.max(0, u - crease - span);
    return u + shift;
  };
  // Maximum X occurs either at the page edge u = 1 (before 90° fold) or at the
  // cylinder crest u = crease + span / 2 (angle = π/2) once folded past 90°.
  const uCrest = Math.min(1, Math.max(0, crease + span * 0.5));
  return Math.max(xAt(1), xAt(uCrest));
}

/**
 * The phase at which a single-page curling sheet completely clears the hinge edge
 * (plus a tiny margin for the soft curl shadow so it exits cleanly offscreen).
 */
export const SINGLE_PAGE_EXIT_PHASE = (() => {
  let lo = 0.5;
  let hi = 1.0;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) * 0.5;
    // Clear past -0.025 so the subtle curl edge shadow exits the viewport completely.
    if (singlePageVisibleEdgeAtPhase(mid) > -0.025) lo = mid;
    else hi = mid;
  }
  return Number(hi.toFixed(4));
})();

/**
 * Invert curl geometry so dragging `travel` (0..1 of the viewport width) keeps
 * the curled edge / fold crest locked 1:1 under the user's finger.
 */
export function phaseForCurlDragTravel(travel: number, dual: boolean): number {
  const target = Math.min(1, Math.max(0, travel));
  if (target <= 0) return 0;
  if (dual) {
    if (target >= 1) return 1;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) * 0.5;
      if (outerEdgeTravelAtPhase(mid) < target) lo = mid;
      else hi = mid;
    }
    return (lo + hi) * 0.5;
  }
  // Single page: visible edge moves from 1.0 (right edge) down to 0.0 (left edge).
  if (target >= 1) return SINGLE_PAGE_EXIT_PHASE;
  const wantedX = 1 - target;
  let lo = 0;
  let hi = SINGLE_PAGE_EXIT_PHASE;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) * 0.5;
    if (singlePageVisibleEdgeAtPhase(mid) > wantedX) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}
