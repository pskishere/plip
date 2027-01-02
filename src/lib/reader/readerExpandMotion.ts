/**
 * Seamless single-flow 3D book-opening / closing transition ("从书展开，跟开页一样").
 *
 * Layered GPU compositor architecture (zero `clip-path`, zero two-stage pause, zero flash):
 *   - `z: 9`  (.plip-book-open-under): subtle shelf scrim + reading-paper leaf
 *             expanding directly from the tapped book cover rect `(left, top, cw, ch)`
 *             to full viewport `(0, 0, vw, vh)`.
 *   - `z: 10` (.plip-reader-screen): live `ReaderView` stays invisible during the
 *             first ~44% while laying out & uploading to GPU, then blooms seamlessly
 *             (`scale(0.86) -> scale(1)`, `opacity: 0 -> 1` anchored to the book)
 *             in lockstep with the expanding paper right underneath it — zero dead
 *             blank-paper pause and zero removal flash when `z: 9` unmounts.
 *   - `z: 15` (.plip-book-open-over): left-spine-welded 3D book cover swinging
 *             cleanly open (`0deg -> -96deg`) and softening out as it turns edge-on
 *             (never flipping to a flat grey backface flash).
 */

import { isMotionReduced } from '../eink';

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BookOpenGeometry {
  /** Cover rect relative to the flight container (px). */
  left: number;
  top: number;
  width: number;
  height: number;
  /** Clamped book center inside container for synchronized ReaderView origin (px). */
  originX: number;
  originY: number;
  /** Non-uniform scale from viewport size (`vw × vh`) down to cover rect (`cw × ch`). */
  paperScaleX: number;
  paperScaleY: number;
  /** Uniform scale from cover size (`cw × ch`) up to full viewport height (`vh / ch`). */
  coverOpenScale: number;
  /** Proportional 3D perspective distance on the cover carrier (px). */
  perspectivePx: number;
}

export interface BookLaunchOrigin {
  bookId: string;
  rect: RectLike;
  coverElement: HTMLElement | null;
  coverClone: HTMLElement | null;
  capturedAt: number;
}

export interface ReaderFlightHandle {
  cancel: () => void;
  finished: Promise<void>;
}

const BOOK_OPEN_EASE = 'cubic-bezier(0.22, 0.82, 0.2, 1)';
const COVER_SWING_OPEN_EASE = 'cubic-bezier(0.22, 0.72, 0.2, 1)';
const READER_BLOOM_EASE = 'cubic-bezier(0.22, 0.84, 0.22, 1)';
const BOOK_CLOSE_EASE = 'cubic-bezier(0.26, 0.78, 0.22, 1)';
const COVER_SWING_CLOSE_EASE = 'cubic-bezier(0.26, 0.68, 0.24, 1)';
const FALLBACK_EASE = 'cubic-bezier(0.22, 0.78, 0.2, 1)';

const OPEN_DURATION_DESKTOP_MS = 390;
const OPEN_DURATION_MOBILE_MS = 355;
const CLOSE_DURATION_DESKTOP_MS = 340;
const CLOSE_DURATION_MOBILE_MS = 310;

const FALLBACK_OPEN_DESKTOP_MS = 340;
const FALLBACK_OPEN_MOBILE_MS = 300;
const FALLBACK_CLOSE_DESKTOP_MS = 260;
const FALLBACK_CLOSE_MOBILE_MS = 230;

const CAPTURE_STALE_MS = 1800;
const MIN_COVER_SIDE_PX = 16;

let lastPointerPos: { x: number; y: number; time: number } | null = null;
let pointerTrackingInstalled = false;

function ensurePointerTracking() {
  if (pointerTrackingInstalled || typeof document === 'undefined') return;
  pointerTrackingInstalled = true;
  const record = (event: PointerEvent) => {
    lastPointerPos = { x: event.clientX, y: event.clientY, time: Date.now() };
  };
  document.addEventListener('pointerdown', record, { capture: true, passive: true });
}

export function isCompactMotionTarget(): boolean {
  if (typeof window === 'undefined') return false;
  if (document.documentElement.hasAttribute('data-ios')) return true;
  return Boolean(window.matchMedia?.('(max-width: 639px), (pointer: coarse)').matches);
}

export function prefersReducedMotion(): boolean {
  return isMotionReduced();
}

export function getReaderExitMs(): number {
  if (prefersReducedMotion()) return 0;
  const foldMs = isCompactMotionTarget() ? CLOSE_DURATION_MOBILE_MS : CLOSE_DURATION_DESKTOP_MS;
  // Buffer covers the final 1-rAF live-cover hand-off before unmount.
  return foldMs + 55;
}

/**
 * Compute exact left-spine-welded 3D book-open geometry.
 */
export function computeBookOpenGeometry(
  origin: RectLike,
  container: RectLike,
): BookOpenGeometry | null {
  const vw = container.width;
  const vh = container.height;
  const cw = origin.width;
  const ch = origin.height;
  if (
    !Number.isFinite(vw) || !Number.isFinite(vh)
    || !Number.isFinite(cw) || !Number.isFinite(ch)
    || vw < 64 || vh < 64
    || cw < MIN_COVER_SIDE_PX || ch < MIN_COVER_SIDE_PX
  ) {
    return null;
  }

  const left = origin.left - container.left;
  const top = origin.top - container.top;
  if (left + cw <= 0 || left >= vw || top + ch <= 0 || top >= vh) {
    return null;
  }
  if (cw >= vw * 0.94 && ch >= vh * 0.94) {
    return null;
  }

  const rawOriginX = left + cw / 2;
  const rawOriginY = top + ch / 2;

  return {
    left,
    top,
    width: cw,
    height: ch,
    originX: Math.min(vw * 0.92, Math.max(vw * 0.08, rawOriginX)),
    originY: Math.min(vh * 0.9, Math.max(vh * 0.1, rawOriginY)),
    paperScaleX: cw / vw,
    paperScaleY: ch / vh,
    coverOpenScale: vh / ch,
    perspectivePx: Math.round(Math.max(520, cw * 6.5)),
  };
}

function isCoverElementVisible(
  el: HTMLElement,
  options?: { allowBackstageInert?: boolean; backstageEl?: HTMLElement | null },
): boolean {
  if (!el.isConnected) return false;
  const inertAncestor = el.closest('[inert]');
  if (inertAncestor && !(options?.allowBackstageInert && inertAncestor === options.backstageEl)) {
    return false;
  }
  if (
    el.closest('.plip-reader-screen, .plip-book-open-under, .plip-book-open-over, .plip-motion-overlay, .plip-mini-player, [data-motion-state="closing"], [aria-hidden="true"]')
  ) {
    return false;
  }
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;

  const rect = el.getBoundingClientRect();
  if (rect.width < MIN_COVER_SIDE_PX || rect.height < MIN_COVER_SIDE_PX) return false;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) return false;

  let ancestor = el.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== options?.backstageEl) {
    const overflowY = getComputedStyle(ancestor).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'clip' || overflowY === 'hidden') {
      const aRect = ancestor.getBoundingClientRect();
      if (aRect.width > 0 && aRect.height > 0) {
        const visibleHeight = Math.min(rect.bottom, aRect.bottom) - Math.max(rect.top, aRect.top);
        const visibleWidth = Math.min(rect.right, aRect.right) - Math.max(rect.left, aRect.left);
        if (visibleHeight < rect.height * 0.25 || visibleWidth < rect.width * 0.25) {
          return false;
        }
      }
    }
    ancestor = ancestor.parentElement;
  }
  return true;
}

export function findBookCoverElement(
  bookId: string,
  options?: { allowBackstageInert?: boolean; backstageEl?: HTMLElement | null; preferPointer?: boolean },
): HTMLElement | null {
  if (typeof document === 'undefined' || !bookId) return null;
  const selector = `[data-book-cover-id="${CSS.escape(bookId)}"]`;
  const all = Array.from(document.querySelectorAll<HTMLElement>(selector));
  const candidates = all.filter((el) => isCoverElementVisible(el, options));
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  if (options?.preferPointer && lastPointerPos && Date.now() - lastPointerPos.time < 1000) {
    const { x, y } = lastPointerPos;
    let best = candidates[candidates.length - 1];
    let bestDist = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const r = candidate.getBoundingClientRect();
      const dist = Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y);
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    return best;
  }

  return candidates[candidates.length - 1];
}

export function cloneBookCoverSnapshot(coverEl: HTMLElement): HTMLElement {
  const clone = coverEl.cloneNode(true) as HTMLElement;
  clone.removeAttribute('id');
  clone.removeAttribute('data-book-cover-id');
  clone.removeAttribute('data-book-cover-flight');
  clone.setAttribute('aria-hidden', 'true');
  for (const bar of clone.querySelectorAll('[role="progressbar"]')) {
    bar.parentElement?.remove();
  }
  for (const img of clone.querySelectorAll('img')) {
    img.loading = 'eager';
    img.decoding = 'sync';
    img.alt = '';
  }
  Object.assign(clone.style, {
    width: '100%',
    height: '100%',
    margin: '0',
    transform: 'none',
    transition: 'none',
    boxShadow: 'none',
    pointerEvents: 'none',
  });
  return clone;
}

/**
 * Call synchronously when `openBook(book)` begins, before any async DB read,
 * to record the tapped book cover's geometry and visual snapshot.
 */
export function captureBookLaunchOrigin(
  bookId: string,
  backstageEl?: HTMLElement | null,
): BookLaunchOrigin | null {
  ensurePointerTracking();
  const coverEl = findBookCoverElement(bookId, { backstageEl, preferPointer: true });
  if (!coverEl) return null;
  const raw = coverEl.getBoundingClientRect();
  if (raw.width < MIN_COVER_SIDE_PX || raw.height < MIN_COVER_SIDE_PX) return null;
  return {
    bookId,
    rect: { left: raw.left, top: raw.top, width: raw.width, height: raw.height },
    coverElement: coverEl,
    coverClone: cloneBookCoverSnapshot(coverEl),
    capturedAt: Date.now(),
  };
}

function resolveContainerRect(screenEl: HTMLElement): RectLike {
  const parent = screenEl.offsetParent as HTMLElement | null;
  if (parent) {
    const r = parent.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return {
        left: r.left,
        top: r.top,
        width: screenEl.offsetWidth || r.width,
        height: screenEl.offsetHeight || r.height,
      };
    }
  }
  return {
    left: 0,
    top: 0,
    width: screenEl.offsetWidth || window.innerWidth,
    height: screenEl.offsetHeight || window.innerHeight,
  };
}

interface BookStageElements {
  under: HTMLDivElement;
  over: HTMLDivElement;
  scrim: HTMLDivElement;
  paper: HTMLDivElement;
  spineShadow: HTMLDivElement;
  coverCarrier: HTMLDivElement;
  coverFlap: HTMLDivElement;
  remove: () => void;
}

function buildBookStage(
  host: HTMLElement,
  screenEl: HTMLElement,
  geometry: BookOpenGeometry,
  coverClone: HTMLElement,
): BookStageElements {
  const under = document.createElement('div');
  under.className = 'plip-book-open-under';
  under.setAttribute('aria-hidden', 'true');

  const over = document.createElement('div');
  over.className = 'plip-book-open-over';
  over.setAttribute('aria-hidden', 'true');

  // Mirror the reader's paper theme, texture, and custom tokens so the expanding
  // paper leaf behind ReaderView matches 100% seamlessly.
  const paperTheme = screenEl.dataset.paper;
  const paperTexture = screenEl.dataset.paperTexture;
  const darkPaper = screenEl.dataset.darkPaper;
  if (paperTheme) under.dataset.paper = paperTheme;
  if (paperTexture) under.dataset.paperTexture = paperTexture;
  if (darkPaper) under.dataset.darkPaper = darkPaper;
  const inlinePaper = screenEl.style.getPropertyValue('--plip-paper');
  const inlineInk = screenEl.style.getPropertyValue('--plip-ink');
  if (inlinePaper) under.style.setProperty('--plip-paper', inlinePaper);
  if (inlineInk) under.style.setProperty('--plip-ink', inlineInk);

  const scrim = document.createElement('div');
  scrim.className = 'plip-book-open-scrim';

  const paper = document.createElement('div');
  paper.className = 'plip-book-open-paper plip-paper-surface';
  const computedPaperBg = getComputedStyle(screenEl).backgroundColor;
  if (computedPaperBg && computedPaperBg !== 'rgba(0, 0, 0, 0)' && computedPaperBg !== 'transparent') {
    paper.style.backgroundColor = computedPaperBg;
  }

  const spineShadow = document.createElement('div');
  spineShadow.className = 'plip-book-open-spine';
  paper.append(spineShadow);
  under.append(scrim, paper);

  const coverCarrier = document.createElement('div');
  coverCarrier.className = 'plip-book-open-cover-carrier';
  Object.assign(coverCarrier.style, {
    width: `${geometry.width.toFixed(2)}px`,
    height: `${geometry.height.toFixed(2)}px`,
    perspective: `${geometry.perspectivePx}px`,
  });

  const coverFlap = document.createElement('div');
  coverFlap.className = 'plip-book-open-cover-flap';

  const coverFront = document.createElement('div');
  coverFront.className = 'plip-book-open-cover-front';
  coverFront.append(coverClone);

  coverFlap.append(coverFront);
  coverCarrier.append(coverFlap);
  over.append(coverCarrier);

  host.append(under, over);

  return {
    under,
    over,
    scrim,
    paper,
    spineShadow,
    coverCarrier,
    coverFlap,
    remove: () => {
      under.remove();
      over.remove();
    },
  };
}

/**
 * Open a book in one continuous flow: the front cover hinges open around its
 * left spine while the reading paper expands out from the book rect, and the
 * live ReaderView blooms seamlessly onto the expanding paper in lockstep.
 */
export function playReaderExpand(
  screenEl: HTMLElement,
  options: {
    bookId: string;
    launchOrigin: BookLaunchOrigin | null;
    backstageEl?: HTMLElement | null;
    flightHostEl?: HTMLElement | null;
  },
): ReaderFlightHandle | null {
  if (prefersReducedMotion() || typeof screenEl.animate !== 'function') return null;

  const host = options.flightHostEl ?? null;
  const backstageEl = options.backstageEl ?? null;
  const container = resolveContainerRect(screenEl);
  let originRect: RectLike | null = null;
  let coverEl: HTMLElement | null = null;
  let coverClone: HTMLElement | null = null;

  const captured = options.launchOrigin && options.launchOrigin.bookId === options.bookId
    ? options.launchOrigin
    : null;

  if (captured?.coverElement && isCoverElementVisible(captured.coverElement, { allowBackstageInert: true, backstageEl })) {
    coverEl = captured.coverElement;
    // Prefer captured rect if fresh (preserves exact click-frame geometry before `:hover` drops on inert).
    originRect = Date.now() - captured.capturedAt < 400
      ? captured.rect
      : (() => {
          const raw = coverEl.getBoundingClientRect();
          return { left: raw.left, top: raw.top, width: raw.width, height: raw.height };
        })();
    coverClone = captured.coverClone ?? cloneBookCoverSnapshot(coverEl);
  } else if (captured && Date.now() - captured.capturedAt < CAPTURE_STALE_MS) {
    originRect = captured.rect;
    coverClone = captured.coverClone;
  } else {
    const liveCover = findBookCoverElement(options.bookId, { allowBackstageInert: true, backstageEl });
    if (liveCover) {
      coverEl = liveCover;
      const raw = liveCover.getBoundingClientRect();
      originRect = { left: raw.left, top: raw.top, width: raw.width, height: raw.height };
      coverClone = cloneBookCoverSnapshot(liveCover);
    }
  }

  const geometry = host && originRect ? computeBookOpenGeometry(originRect, container) : null;
  const veilClone = coverClone ? (coverClone.cloneNode(true) as HTMLElement) : null;

  const compact = isCompactMotionTarget();
  const animations: Animation[] = [];
  let stage: BookStageElements | null = null;
  let rafId = 0;
  let cleaned = false;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const releaseBackstageHold = () => {
    if (backstageEl) delete backstageEl.dataset.readerBackstageHold;
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    for (const anim of animations) anim.cancel();
    stage?.remove();
    stage = null;
    screenEl.style.removeProperty('opacity');
    screenEl.style.removeProperty('transform');
    screenEl.style.removeProperty('transform-origin');
    delete screenEl.dataset.readerFlight;
    if (coverEl) delete coverEl.dataset.bookCoverFlight;
    releaseBackstageHold();
    resolveFinished();
  };

  screenEl.dataset.readerFlight = 'open';

  if (host && geometry && veilClone) {
    const duration = compact ? OPEN_DURATION_MOBILE_MS : OPEN_DURATION_DESKTOP_MS;
    const bloomDelay = Math.round(duration * 0.42);
    const bloomDuration = duration - bloomDelay;

    stage = buildBookStage(host, screenEl, geometry, veilClone);

    const paperClosed = `translate3d(${geometry.left.toFixed(2)}px, ${geometry.top.toFixed(2)}px, 0px) scale(${geometry.paperScaleX.toFixed(5)}, ${geometry.paperScaleY.toFixed(5)})`;
    const paperOpen = 'translate3d(0px, 0px, 0px) scale(1, 1)';
    const coverClosed = `translate3d(${geometry.left.toFixed(2)}px, ${geometry.top.toFixed(2)}px, 0px) scale(1)`;
    const coverOpen = `translate3d(0px, 0px, 0px) scale(${geometry.coverOpenScale.toFixed(5)})`;

    // Hide the shelf cover immediately on Frame 0 so removing `:hover` on
    // inert backstage never produces a 3px double-cover jitter underneath.
    if (coverEl) coverEl.dataset.bookCoverFlight = '';
    if (backstageEl) backstageEl.dataset.readerBackstageHold = '';

    // Prime Frame 0 cleanly: closed book sits at exact cover rect while live
    // ReaderView stays invisible at `z: 10` uploading its GPU layer.
    screenEl.style.opacity = '0';
    screenEl.style.transformOrigin = `${geometry.originX.toFixed(1)}px ${geometry.originY.toFixed(1)}px`;
    screenEl.style.transform = 'translate3d(0, 0, 0) scale(0.86)';
    stage.scrim.style.opacity = '0';
    stage.paper.style.transform = paperClosed;
    stage.coverCarrier.style.transform = coverClosed;
    stage.coverFlap.style.transform = 'rotateY(0deg)';

    // Single-rAF launch: responsive tap feel with zero 2-frame dead freeze,
    // while giving ReaderView ~165ms to finish rasterizing before its bloom starts.
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      if (cleaned || !stage?.under.isConnected) {
        cleanup();
        return;
      }

      const scrimAnim = stage.scrim.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: Math.round(duration * 0.65), easing: 'ease-out', fill: 'both' },
      );
      const paperAnim = stage.paper.animate(
        [{ transform: paperClosed }, { transform: paperOpen }],
        { duration, easing: BOOK_OPEN_EASE, fill: 'both' },
      );
      const spineAnim = stage.spineShadow.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { delay: Math.round(duration * 0.16), duration: Math.round(duration * 0.54), easing: 'ease-out', fill: 'both' },
      );
      const carrierAnim = stage.coverCarrier.animate(
        [{ transform: coverClosed }, { transform: coverOpen }],
        { duration, easing: BOOK_OPEN_EASE, fill: 'both' },
      );
      // Swing cover cleanly open to edge-on (-88deg) so it never crosses 90deg
      // into a hard backface-visibility cutoff, dissolving smoothly off to the left.
      const flapSwingAnim = stage.coverFlap.animate(
        [{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(-88deg)' }],
        { duration: Math.round(duration * 0.86), easing: COVER_SWING_OPEN_EASE, fill: 'both' },
      );
      const flapFadeAnim = stage.coverFlap.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { delay: Math.round(duration * 0.3), duration: Math.round(duration * 0.5), easing: 'ease-out', fill: 'both' },
      );

      // Single continuous bloom: ReaderView (z: 10, above paper z: 9) glides
      // through the final 14% scale in lockstep with paper while clarifying
      // smoothly onto the opened page.
      const readerScaleAnim = screenEl.animate(
        [
          { transform: 'translate3d(0, 0, 0) scale(0.86)' },
          { transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { delay: bloomDelay, duration: bloomDuration, easing: READER_BLOOM_EASE, fill: 'both' },
      );
      const readerOpacityAnim = screenEl.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { delay: bloomDelay, duration: Math.round(bloomDuration * 0.88), easing: 'ease-out', fill: 'both' },
      );

      animations.push(
        scrimAnim,
        paperAnim,
        spineAnim,
        carrierAnim,
        flapSwingAnim,
        flapFadeAnim,
        readerScaleAnim,
        readerOpacityAnim,
      );

      // Clear priming inline styles now that WAAPI `fill: 'both'` owns them.
      stage.scrim.style.removeProperty('opacity');
      stage.paper.style.removeProperty('transform');
      stage.coverCarrier.style.removeProperty('transform');
      stage.coverFlap.style.removeProperty('transform');
      screenEl.style.removeProperty('opacity');
      screenEl.style.removeProperty('transform');

      void Promise.allSettled(animations.map((anim) => anim.finished)).then(() => {
        cleanup();
      });
    });

    return { cancel: cleanup, finished };
  }

  // Fallback when opened without a visible book cover (Command Palette, AI, etc.).
  const duration = compact ? FALLBACK_OPEN_MOBILE_MS : FALLBACK_OPEN_DESKTOP_MS;
  screenEl.style.transform = 'translate3d(0, 0, 0) scale(0.9)';
  screenEl.style.opacity = '0';
  rafId = window.requestAnimationFrame(() => {
    rafId = 0;
    if (cleaned || !screenEl.isConnected) {
      cleanup();
      return;
    }
    const scaleAnim = screenEl.animate(
      [
        { transform: 'translate3d(0, 0, 0) scale(0.9)' },
        { transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration, easing: FALLBACK_EASE, fill: 'both' },
    );
    const opacityAnim = screenEl.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: Math.round(duration * 0.5), easing: 'ease-out', fill: 'both' },
    );
    animations.push(scaleAnim, opacityAnim);
    screenEl.style.removeProperty('transform');
    screenEl.style.removeProperty('opacity');
    void Promise.allSettled(animations.map((anim) => anim.finished)).then(() => {
      cleanup();
    });
  });

  return { cancel: cleanup, finished };
}

/**
 * Close a book in one continuous flow: ReaderView softens into the shrinking
 * paper leaf underneath while the book cover swings smoothly shut onto the shelf.
 */
export function playReaderCollapse(
  screenEl: HTMLElement,
  options: {
    bookId: string;
    backstageEl?: HTMLElement | null;
    flightHostEl?: HTMLElement | null;
    fromTransform?: string;
    durationOverrideMs?: number;
  },
): ReaderFlightHandle | null {
  if (prefersReducedMotion() || typeof screenEl.animate !== 'function') return null;

  const host = options.flightHostEl ?? null;
  const coverEl = !options.fromTransform
    ? findBookCoverElement(options.bookId, {
        allowBackstageInert: true,
        backstageEl: options.backstageEl,
      })
    : null;
  const targetRect = coverEl ? coverEl.getBoundingClientRect() : null;
  const container = resolveContainerRect(screenEl);
  const geometry = host && targetRect
    ? computeBookOpenGeometry(
        { left: targetRect.left, top: targetRect.top, width: targetRect.width, height: targetRect.height },
        container,
      )
    : null;

  const compact = isCompactMotionTarget();
  const animations: Animation[] = [];
  let stage: BookStageElements | null = null;
  let settleRaf = 0;
  let cleaned = false;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const releaseHiddenCover = () => {
    if (coverEl) delete coverEl.dataset.bookCoverFlight;
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (settleRaf) {
      window.cancelAnimationFrame(settleRaf);
      settleRaf = 0;
    }
    for (const anim of animations) anim.cancel();
    stage?.remove();
    stage = null;
    screenEl.style.removeProperty('opacity');
    screenEl.style.removeProperty('transform');
    screenEl.style.removeProperty('transform-origin');
    delete screenEl.dataset.readerFlight;
    releaseHiddenCover();
    resolveFinished();
  };

  screenEl.dataset.readerFlight = 'close';

  if (host && geometry && coverEl) {
    const foldMs = options.durationOverrideMs ?? (compact ? CLOSE_DURATION_MOBILE_MS : CLOSE_DURATION_DESKTOP_MS);
    const readerFadeMs = Math.round(foldMs * 0.36);
    const coverClone = cloneBookCoverSnapshot(coverEl);
    coverEl.dataset.bookCoverFlight = '';

    stage = buildBookStage(host, screenEl, geometry, coverClone);

    const paperClosed = `translate3d(${geometry.left.toFixed(2)}px, ${geometry.top.toFixed(2)}px, 0px) scale(${geometry.paperScaleX.toFixed(5)}, ${geometry.paperScaleY.toFixed(5)})`;
    const paperOpen = 'translate3d(0px, 0px, 0px) scale(1, 1)';
    const coverClosed = `translate3d(${geometry.left.toFixed(2)}px, ${geometry.top.toFixed(2)}px, 0px) scale(1)`;
    const coverOpen = `translate3d(0px, 0px, 0px) scale(${geometry.coverOpenScale.toFixed(5)})`;

    screenEl.style.transformOrigin = `${geometry.originX.toFixed(1)}px ${geometry.originY.toFixed(1)}px`;

    // Live ReaderView (z: 10) softens directly into the shrinking paper leaf (z: 9).
    const readerScaleAnim = screenEl.animate(
      [
        { transform: 'translate3d(0, 0, 0) scale(1)' },
        { transform: 'translate3d(0, 0, 0) scale(0.84)' },
      ],
      { duration: readerFadeMs, easing: 'ease-out', fill: 'forwards' },
    );
    const readerFadeAnim = screenEl.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: readerFadeMs, easing: 'ease-out', fill: 'forwards' },
    );

    const scrimAnim = stage.scrim.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: Math.round(foldMs * 0.85), easing: 'ease-out', fill: 'forwards' },
    );
    const paperFoldAnim = stage.paper.animate(
      [{ transform: paperOpen }, { transform: paperClosed }],
      { duration: foldMs, easing: BOOK_CLOSE_EASE, fill: 'forwards' },
    );
    const spineAnim = stage.spineShadow.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: Math.round(foldMs * 0.58), easing: 'ease-in', fill: 'forwards' },
    );
    const carrierFoldAnim = stage.coverCarrier.animate(
      [{ transform: coverOpen }, { transform: coverClosed }],
      { duration: foldMs, easing: BOOK_CLOSE_EASE, fill: 'forwards' },
    );
    const flapCloseAnim = stage.coverFlap.animate(
      [{ transform: 'rotateY(-88deg)' }, { transform: 'rotateY(0deg)' }],
      { duration: foldMs, easing: COVER_SWING_CLOSE_EASE, fill: 'forwards' },
    );
    const flapFadeInAnim = stage.coverFlap.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: Math.round(foldMs * 0.45), easing: 'ease-out', fill: 'forwards' },
    );

    animations.push(
      readerScaleAnim,
      readerFadeAnim,
      scrimAnim,
      paperFoldAnim,
      spineAnim,
      carrierFoldAnim,
      flapCloseAnim,
      flapFadeInAnim,
    );

    void Promise.allSettled(animations.map((anim) => anim.finished)).then(() => {
      if (cleaned) return;
      // Restore live shelf cover underneath the landed book, then wait 1 frame
      // so the live cover paints before removing the closed-book overlay.
      releaseHiddenCover();
      settleRaf = window.requestAnimationFrame(() => {
        settleRaf = 0;
        if (cleaned) return;
        stage?.remove();
        stage = null;
        resolveFinished();
      });
    });

    return { cancel: cleanup, finished };
  }

  // Fallback for swipe-back finish or offscreen cover.
  const duration = options.durationOverrideMs ?? (compact ? FALLBACK_CLOSE_MOBILE_MS : FALLBACK_CLOSE_DESKTOP_MS);
  const fromTransform = options.fromTransform ?? 'translate3d(0, 0, 0) scale(1)';
  const toTransform = options.fromTransform
    ? 'translate3d(16%, 0, 0) scale(0.76)'
    : 'translate3d(0, 0, 0) scale(0.9)';
  const scaleAnim = screenEl.animate(
    [{ transform: fromTransform }, { transform: toTransform }],
    { duration, easing: FALLBACK_EASE, fill: 'forwards' },
  );
  const opacityAnim = screenEl.animate(
    [{ opacity: 1 }, { opacity: 0 }],
    { duration: Math.round(duration * 0.85), easing: 'ease-out', fill: 'forwards' },
  );
  animations.push(scaleAnim, opacityAnim);

  void Promise.allSettled(animations.map((anim) => anim.finished)).then(() => {
    resolveFinished();
  });
  return { cancel: cleanup, finished };
}

ensurePointerTracking();
