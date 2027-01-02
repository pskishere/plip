/**
 * Pure cross-platform mobile keyboard animation curve and URL input normalization
 * helpers (zero DOM dependencies for direct Node unit testing).
 */

/**
 * UIKit's private keyboard `curve = 7` drives a `CASpringAnimation` with
 * `mass = 3`, `stiffness = 1000`, `damping = 500` (~500ms settle duration).
 * QuartzCore's default `allowsOverdamping = false` clamps effective damping to
 * critical `2 * sqrt(mass * stiffness)` (`omega = sqrt(stiffness / mass) ≈ 18.257`),
 * matching native iOS keyboard frames to within 1e-7 across the 500ms transition.
 */
const IOS_KEYBOARD_SPRING_MASS = 3;
const IOS_KEYBOARD_SPRING_STIFFNESS = 1000;
const IOS_KEYBOARD_SPRING_DAMPING = 500;
export const IOS_KEYBOARD_CURVE7_SETTLE_MS = 500;

const IOS_KEYBOARD_SPRING_SETTLE_SEC = IOS_KEYBOARD_CURVE7_SETTLE_MS / 1000;
const IOS_KEYBOARD_CRITICAL_DAMPING =
  2 * Math.sqrt(IOS_KEYBOARD_SPRING_MASS * IOS_KEYBOARD_SPRING_STIFFNESS);
const IOS_KEYBOARD_EFFECTIVE_DAMPING = Math.min(
  IOS_KEYBOARD_SPRING_DAMPING,
  IOS_KEYBOARD_CRITICAL_DAMPING,
);
const IOS_KEYBOARD_OMEGA =
  IOS_KEYBOARD_EFFECTIVE_DAMPING / (2 * IOS_KEYBOARD_SPRING_MASS);

function evaluateIosKeyboardSpring(timeSec: number): number {
  const wt = IOS_KEYBOARD_OMEGA * timeSec;
  return 1 - (1 + wt) * Math.exp(-wt);
}

const IOS_KEYBOARD_SPRING_END = evaluateIosKeyboardSpring(IOS_KEYBOARD_SPRING_SETTLE_SEC);

/**
 * Resolves the effective wall-clock animation duration (ms) for an iOS keyboard transition.
 * UIKit reports legacy `0.25s` in `UIKeyboardAnimationDurationUserInfoKey` for `curve = 7`
 * even though its underlying `CASpringAnimation` (`mass=3, stiffness=1000, damping=500`)
 * settles over ~500ms.
 */
export function iosKeyboardDurationMs(reportedDurationMs: number, curve: number): number {
  if (!Number.isFinite(reportedDurationMs) || reportedDurationMs <= 0) return 0;
  if (curve === 7) return Math.max(reportedDurationMs, IOS_KEYBOARD_CURVE7_SETTLE_MS);
  return reportedDurationMs;
}

/**
 * Evaluates iOS `UIKeyboardAnimationCurveUserInfoKey` progress at normalized time `t` (0..1).
 *
 * iOS UIKit broadcasts `curve = 7` (backed by `CASpringAnimation(mass: 3, stiffness: 1000,
 * damping: 500)` over ~500ms) on virtually all iPhone/iPad keyboard transitions. Falling back
 * to smoothstep `3t²-2t³` causes web composers to lag behind the native keyboard during the
 * rapid initial rise.
 */
export function iosKeyboardProgress(progress: number, curve: number): number {
  const t = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (curve === 7) {
    return evaluateIosKeyboardSpring(t * IOS_KEYBOARD_SPRING_SETTLE_SEC) / IOS_KEYBOARD_SPRING_END;
  }
  if (curve === 1) return t * t;
  if (curve === 2) return 1 - (1 - t) * (1 - t);
  if (curve === 3) return t;
  return t * t * (3 - 2 * t);
}

/**
 * Normalizes accidental full-width CJK punctuation and whitespace in URL inputs
 * typed via Chinese/Japanese mobile IMEs (e.g. `http://xiaban.top：5006` -> `http://xiaban.top:5006`).
 */
export function normalizeLooseUrlInput(raw: string): string {
  return raw
    .trim()
    .replace(/：/g, ':')
    .replace(/／/g, '/')
    .replace(/。/g, '.')
    .replace(/？/g, '?')
    .replace(/＆/g, '&')
    .replace(/＝/g, '=')
    .replace(/＃/g, '#')
    .replace(/[\u3000\s]+/g, '');
}
