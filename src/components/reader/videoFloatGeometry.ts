/** Persisted floating-video bounds (same pattern as the AI window geometry). */
const FLOAT_BOUNDS_KEY = 'plip.media.floatBounds.v1';

export interface FloatBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

/** The floating video is never smaller than this, nor larger than the viewport. */
export const FLOAT_MIN_WIDTH = 200;
/** Compact minimum width allowed on narrow mobile screens and explicit resize/pinch. */
export const FLOAT_COMPACT_MIN_WIDTH = 140;
export const FLOAT_MIN_HEIGHT = 120;
export const FLOAT_MAX_WIDTH = 1280;
export const FLOAT_MAX_HEIGHT = 800;
/** Width ÷ height used until the media reports its own shape. */
export const DEFAULT_VIDEO_RATIO = 16 / 9;

export function sameFloatBounds(a: FloatBounds, b: FloatBounds): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/**
 * Size the floating window to the video's own shape.
 *
 * The player box is not a free-form panel: whatever size it takes, its width
 * and height stay in the video's proportion so the picture fills it without
 * letterbox bars. Dragging therefore rescales the video rather than
 * stretching the box around it.
 */
function clampFloatSize(
  width: number,
  ratio: number,
  limits?: { minWidth?: number; maxWidth?: number; maxHeight?: number },
): { width: number; height: number } {
  const safeRatio = ratio > 0 && Number.isFinite(ratio) ? ratio : DEFAULT_VIDEO_RATIO;
  const minWidth = Math.max(FLOAT_MIN_WIDTH, FLOAT_MIN_HEIGHT * safeRatio);
  const baseMax = Math.min(FLOAT_MAX_WIDTH, FLOAT_MAX_HEIGHT * safeRatio);
  const maxHeight = limits?.maxHeight ?? FLOAT_MAX_HEIGHT;
  const maxWidth = Math.max(
    80,
    Math.min(baseMax, limits?.maxWidth ?? FLOAT_MAX_WIDTH, maxHeight * safeRatio),
  );
  const floorWidth = Math.min(limits?.minWidth ?? minWidth, maxWidth);
  const clamped = Math.round(Math.min(maxWidth, Math.max(floorWidth, width)));
  return { width: clamped, height: Math.round(clamped / safeRatio) };
}

function defaultFloatBounds(
  ratio = DEFAULT_VIDEO_RATIO,
  viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth,
  viewportHeight = typeof window === 'undefined' ? 0 : window.innerHeight,
): FloatBounds {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    return { left: 16, top: 16, width: 360, height: 203 };
  }
  const narrow = viewportWidth < 640;
  const size = clampFloatSize(narrow ? Math.round(viewportWidth * 0.5) : 360, ratio, narrow ? { minWidth: FLOAT_COMPACT_MIN_WIDTH } : undefined);
  const bottomMargin = narrow ? 184 : 24;
  return {
    left: Math.max(8, viewportWidth - size.width - (narrow ? 12 : 24)),
    top: Math.max(narrow ? 64 : 8, viewportHeight - size.height - bottomMargin),
    width: size.width,
    height: size.height,
  };
}

export function readFloatBounds(ratio = DEFAULT_VIDEO_RATIO): FloatBounds {
  if (typeof window === 'undefined' || !window.localStorage) return defaultFloatBounds(ratio);
  try {
    const raw = window.localStorage.getItem(FLOAT_BOUNDS_KEY);
    if (!raw) return defaultFloatBounds(ratio);
    const data = JSON.parse(raw) as Partial<FloatBounds>;
    const left = Number(data.left);
    const top = Number(data.top);
    const savedWidth = Number(data.width);
    if (![left, top, savedWidth].every(Number.isFinite)) return defaultFloatBounds(ratio);
    if (savedWidth < FLOAT_COMPACT_MIN_WIDTH || savedWidth > FLOAT_MAX_WIDTH) return defaultFloatBounds(ratio);
    // Width is what gets remembered; height follows the video's own shape.
    const narrow = window.innerWidth < 640;
    const { width, height } = clampFloatSize(savedWidth, ratio, narrow ? { minWidth: FLOAT_COMPACT_MIN_WIDTH } : undefined);
    // Drop saved bounds that fell outside a resized viewport.
    if (left > window.innerWidth - 60 || top > window.innerHeight - 60) return defaultFloatBounds(ratio);
    return { left, top, width, height };
  } catch {
    return defaultFloatBounds(ratio);
  }
}

export function writeFloatBounds(bounds: FloatBounds): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(FLOAT_BOUNDS_KEY, JSON.stringify(bounds));
  } catch {
    // ignore quota errors
  }
}

export function fitFloatBoundsToRatio(
  bounds: FloatBounds,
  ratio: number,
  viewportWidth: number,
  viewportHeight: number,
): FloatBounds {
  const { width, height } = clampFloatSize(bounds.width, ratio, {
    minWidth: viewportWidth < 640 ? FLOAT_COMPACT_MIN_WIDTH : undefined,
    maxWidth: Math.max(80, viewportWidth - 16),
    maxHeight: Math.max(60, viewportHeight - 16),
  });
  const left = Math.round(Math.max(8, Math.min(Math.max(8, viewportWidth - width - 8), bounds.left)));
  const top = Math.round(Math.max(8, Math.min(Math.max(8, viewportHeight - height - 8), bounds.top)));
  return { left, top, width, height };
}

export function reflowFloatBoundsForViewport(
  bounds: FloatBounds,
  preferredWidth: number,
  ratio: number,
  viewportWidth: number,
  viewportHeight: number,
  preservePreferred = false,
): FloatBounds {
  const narrow = viewportWidth < 640;
  // On narrow windows keep the initial video compact so it doesn't bury the subtitle text beneath it.
  // Once the user explicitly pinched or resized on this screen, preserve their chosen size within viewport bounds.
  const maxWidth = narrow
    ? Math.max(150, Math.min(300, Math.round(viewportWidth * 0.5)))
    : Math.min(FLOAT_MAX_WIDTH, Math.round(viewportWidth * 0.6));
  const maxHeight = narrow
    ? Math.max(90, Math.min(220, Math.round(viewportHeight * 0.32)))
    : Math.min(FLOAT_MAX_HEIGHT, Math.round(viewportHeight * 0.55));
  const limits = {
    maxWidth: Math.max(80, viewportWidth - 16),
    maxHeight: Math.max(60, viewportHeight - 16),
    minWidth: narrow ? FLOAT_COMPACT_MIN_WIDTH : undefined,
  };
  const { width, height } = clampFloatSize(preferredWidth, ratio, limits);
  const fitted =
    !preservePreferred && (width > maxWidth || height > maxHeight)
      ? clampFloatSize(Math.min(width, maxWidth, maxHeight * ratio), ratio, limits)
      : { width, height };
  const left = Math.round(Math.max(8, Math.min(Math.max(8, viewportWidth - fitted.width - 8), bounds.left)));
  const top = Math.round(Math.max(8, Math.min(Math.max(8, viewportHeight - fitted.height - 8), bounds.top)));
  return { left, top, width: fitted.width, height: fitted.height };
}

export function resizeFloatBoundsFromCorner(
  origin: FloatBounds,
  corner: ResizeCorner,
  dx: number,
  dy: number,
  ratio: number,
  viewportWidth: number,
  viewportHeight: number,
): FloatBounds {
  const growRight = corner === 'ne' || corner === 'se';
  const growBottom = corner === 'sw' || corner === 'se';
  const widthFromX = growRight ? origin.width + dx : origin.width - dx;
  const heightFromY = growBottom ? origin.height + dy : origin.height - dy;
  const desiredWidth = Math.abs(dx) >= Math.abs(dy) ? widthFromX : heightFromY * ratio;
  const { width, height } = clampFloatSize(desiredWidth, ratio, {
    maxWidth: Math.max(80, viewportWidth - 16),
    maxHeight: Math.max(60, viewportHeight - 16),
    minWidth: 140,
  });
  const anchorRight = origin.left + origin.width;
  const anchorBottom = origin.top + origin.height;
  let left = growRight ? origin.left : anchorRight - width;
  let top = growBottom ? origin.top : anchorBottom - height;
  left = Math.round(Math.max(8, Math.min(viewportWidth - width - 8, left)));
  top = Math.round(Math.max(8, Math.min(viewportHeight - height - 8, top)));
  return { left, top, width: Math.round(width), height: Math.round(height) };
}

export function zoomFloatBounds(
  bounds: FloatBounds,
  factor: number,
  ratio: number,
  viewportWidth: number,
  viewportHeight: number,
): FloatBounds {
  const { width, height } = clampFloatSize(bounds.width * factor, ratio, {
    maxWidth: Math.max(80, viewportWidth - 16),
    maxHeight: Math.max(60, viewportHeight - 16),
    minWidth: FLOAT_COMPACT_MIN_WIDTH,
  });
  const centreX = bounds.left + bounds.width / 2;
  const centreY = bounds.top + bounds.height / 2;
  const left = Math.max(8, Math.min(viewportWidth - width - 8, Math.round(centreX - width / 2)));
  const top = Math.max(8, Math.min(viewportHeight - height - 8, Math.round(centreY - height / 2)));
  return { left, top, width, height };
}

/**
 * Scale and pan the floating video box around the two-finger pinch midpoint.
 * Keeping the normalized anchor under the moving midpoint makes mobile pinch
 * feel directly attached to the user's fingers while staying inside the viewport.
 */
export function pinchFloatBounds(
  origin: FloatBounds,
  startMid: { x: number; y: number },
  currentMid: { x: number; y: number },
  scale: number,
  ratio: number,
  viewportWidth: number,
  viewportHeight: number,
): FloatBounds {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const { width, height } = clampFloatSize(origin.width * safeScale, ratio, {
    maxWidth: Math.max(80, viewportWidth - 16),
    maxHeight: Math.max(60, viewportHeight - 16),
    minWidth: FLOAT_COMPACT_MIN_WIDTH,
  });
  const anchorX = origin.width > 0 ? Math.max(0, Math.min(1, (startMid.x - origin.left) / origin.width)) : 0.5;
  const anchorY = origin.height > 0 ? Math.max(0, Math.min(1, (startMid.y - origin.top) / origin.height)) : 0.5;
  const rawLeft = currentMid.x - anchorX * width;
  const rawTop = currentMid.y - anchorY * height;
  const left = Math.round(Math.max(8, Math.min(Math.max(8, viewportWidth - width - 8), rawLeft)));
  const top = Math.round(Math.max(8, Math.min(Math.max(8, viewportHeight - height - 8), rawTop)));
  return { left, top, width, height };
}
