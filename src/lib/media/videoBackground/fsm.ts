import type { NativeHandoffEvent, NativeHandoffPhase } from './types.ts';

/**
 * Pure state-transition function for a mobile native background video binding.
 * Replaces scattered `armed` / `arming` / `reclaiming` / `unsupported` / `closed` booleans
 * with explicit, illegal-state-free transitions.
 */
export function transitionNativeHandoff(
  phase: NativeHandoffPhase,
  event: NativeHandoffEvent,
): NativeHandoffPhase {
  if (phase === 'closed') return 'closed';
  if (event === 'close') return 'closed';
  if (event === 'mark_unsupported') return 'unsupported';

  switch (phase) {
    case 'idle':
      if (event === 'start_reclaim') return 'reclaiming';
      if (event === 'start_arm') return 'arming';
      return phase;
    case 'reclaiming':
      if (event === 'finish_reclaim') return 'idle';
      return phase;
    case 'arming':
      if (event === 'arm_ok') return 'armed';
      if (event === 'arm_failed') return 'idle';
      return phase;
    case 'armed':
      return phase;
    case 'unsupported':
      return phase;
  }
}

export function canPushNativeSync(phase: NativeHandoffPhase): boolean {
  return phase === 'idle' || phase === 'armed';
}

export function canTakeoverNative(phase: NativeHandoffPhase): boolean {
  return phase === 'armed';
}

export function shouldDetachOnClose(phaseBeforeClose: NativeHandoffPhase, dropped: boolean): 'none' | 'disarm' | 'detach' | 'defer_to_arm' {
  if (dropped) {
    return phaseBeforeClose === 'armed' ? 'disarm' : 'none';
  }
  if (phaseBeforeClose === 'armed') return 'detach';
  if (phaseBeforeClose === 'arming') return 'defer_to_arm';
  return 'none';
}
