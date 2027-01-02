/**
 * App-wide single-source playback coordinator.
 *
 * Enforces the invariant that at most ONE audio/video source can be actively
 * playing across the entire Plip app at any instant (audiobook, TTS voice
 * preview, video book, detached background video, YouTube embed, study
 * sentence audio, phonics breakdown audio, dictionary word pronunciation, or
 * inline EPUB `<video>` / `<audio>`).
 */

export interface GlobalPlaybackSource {
  /** Logical playback owner id (e.g. `'audiobook'`, `'video-playback'`, `'tts-preview'`). */
  id: string;
  /** Synchronously pauses or stops this playback owner when another source claims audio focus. */
  stop: () => void;
  /** Optional DOM media element owned by this source so the DOM media guard will not pause it. */
  keepElement?: HTMLMediaElement | null;
  /** Set true when this source owns `window.speechSynthesis`, avoiding canceling its own utterance. */
  usesSpeechSynthesis?: boolean;
}

const activeSources = new Map<string, GlobalPlaybackSource>();
const passiveStoppers = new Map<string, () => void>();
let domMediaGuardInstalled = false;

function pauseStrayDomMedia(keepElement?: HTMLMediaElement | null): void {
  if (typeof document === 'undefined') return;
  try {
    const mediaNodes = document.querySelectorAll<HTMLMediaElement>('audio, video');
    for (const node of mediaNodes) {
      if (node === keepElement) continue;
      if (!node.paused && !node.ended) {
        try {
          node.pause();
        } catch {
          // Ignore media elements that reject pause during teardown.
        }
      }
    }
  } catch {
    // Ignore DOM query errors in non-browser runtimes.
  }
}

function cancelStraySpeechSynthesis(): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
      window.speechSynthesis.cancel();
    }
  } catch {
    // Ignore WebViews where speechSynthesis throws.
  }
}

/**
 * Claim exclusive global playback focus for `source`, stopping every other
 * currently active playback source across the app first.
 *
 * Re-claiming the same `id` updates the active handler in place without
 * invoking the previous handler for that same `id` (enabling seamless
 * handoffs such as reader video <-> detached background video).
 */
export function claimGlobalPlayback(source: GlobalPlaybackSource): void {
  const others: GlobalPlaybackSource[] = [];
  for (const [id, entry] of activeSources.entries()) {
    if (id !== source.id) {
      others.push(entry);
      activeSources.delete(id);
    }
  }

  // Register the incoming owner before running stop callbacks so re-entrant
  // release calls from stopped owners cannot interfere with the new owner.
  activeSources.set(source.id, source);

  for (const other of others) {
    try {
      other.stop();
    } catch {
      // One misbehaving player must never prevent stopping the remaining sources.
    }
  }

  for (const [id, stop] of passiveStoppers.entries()) {
    if (id === source.id) continue;
    try {
      stop();
    } catch {
      // Never let a passive stopper block playback focus handoff.
    }
  }

  if (!source.usesSpeechSynthesis) {
    cancelStraySpeechSynthesis();
  }
  pauseStrayDomMedia(source.keepElement);
}

/**
 * Register a passive playback stopper for a surface whose playback state may
 * live outside the main document (e.g., an embedded native child WebView).
 * Whenever any other source claims global playback or `stopAllGlobalPlayback`
 * runs, this stopper is invoked automatically even if the surface had not yet
 * reported active playback.
 */
export function registerPassivePlaybackStopper(id: string, stop: () => void): () => void {
  passiveStoppers.set(id, stop);
  return () => {
    if (passiveStoppers.get(id) === stop) {
      passiveStoppers.delete(id);
    }
  };
}

/**
 * Release global playback ownership for `id`.
 * When `expectedStop` is provided, only releases if that exact handler is still
 * the registered owner (prevents an unmounting component from clearing a newer
 * handoff owner sharing the same `id`).
 */
export function releaseGlobalPlayback(id: string, expectedStop?: () => void): void {
  const current = activeSources.get(id);
  if (!current) return;
  if (expectedStop && current.stop !== expectedStop) return;
  activeSources.delete(id);
}

/** Stop every currently playing source across the app (optionally preserving `exceptId`). */
export function stopAllGlobalPlayback(exceptId?: string): void {
  const targets: GlobalPlaybackSource[] = [];
  let keepElement: HTMLMediaElement | null | undefined;
  let keepSpeech = false;
  for (const [id, entry] of activeSources.entries()) {
    if (exceptId && id === exceptId) {
      keepElement = entry.keepElement;
      keepSpeech = Boolean(entry.usesSpeechSynthesis);
      continue;
    }
    targets.push(entry);
    activeSources.delete(id);
  }
  for (const target of targets) {
    try {
      target.stop();
    } catch {}
  }
  for (const [id, stop] of passiveStoppers.entries()) {
    if (exceptId && id === exceptId) continue;
    try {
      stop();
    } catch {}
  }
  if (!keepSpeech) cancelStraySpeechSynthesis();
  pauseStrayDomMedia(keepElement);
}

export function isGlobalPlaybackOwner(id: string): boolean {
  return activeSources.has(id);
}

export function getActiveGlobalPlaybackIds(): string[] {
  return Array.from(activeSources.keys());
}

/**
 * Capture-phase DOM media guard: catches any inline `<video>` or `<audio>`
 * element (such as EPUB embedded media or direct native browser controls) that
 * begins playing without going through a JS controller, and stops all other
 * global playback sources.
 */
export function installGlobalDomMediaGuard(): void {
  if (domMediaGuardInstalled || typeof document === 'undefined') return;
  domMediaGuardInstalled = true;

  document.addEventListener(
    'play',
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLMediaElement)) return;
      const declaredId = target.dataset.plipPlaybackId?.trim();
      if (declaredId) {
        const existing = activeSources.get(declaredId);
        if (existing && (!existing.keepElement || existing.keepElement === target)) {
          // Owner already holds focus; still pause any stray DOM media elements.
          pauseStrayDomMedia(target);
          return;
        }
      }
      const id = declaredId || 'inline-dom-media';
      const stopTarget = () => {
        try {
          if (!target.paused) target.pause();
        } catch {}
      };
      claimGlobalPlayback({
        id,
        keepElement: target,
        stop: stopTarget,
      });
      const onStop = () => {
        releaseGlobalPlayback(id, stopTarget);
      };
      target.addEventListener('pause', onStop, { once: true });
      target.addEventListener('ended', onStop, { once: true });
    },
    true,
  );
}

/** Test-only reset hook. */
export function _resetGlobalPlaybackCoordinatorForTests(): void {
  activeSources.clear();
  passiveStoppers.clear();
}

installGlobalDomMediaGuard();
