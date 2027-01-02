const TRANSLATION_PILL_POS_STORAGE_KEY = 'plip:reader-translation-pill-pos';
export const TRANSLATION_PILL_EDGE_GAP = 8;

/**
 * Saved custom position of the floating translation status pill.
 * Stored as normalized [0, 1] ratios of the pill's draggable travel range
 * inside the reading stage so corner/edge placement survives window resizes,
 * orientation changes, and label width changes (e.g. "正在翻译…" -> "预译后续段落…").
 */
export interface TranslationPillAnchor {
  xRatio: number;
  yRatio: number;
}

export interface TranslationPillPoint {
  left: number;
  top: number;
}

interface TranslationPillInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface TranslationPillBounds {
  width: number;
  height: number;
  insets?: TranslationPillInsets;
}

interface TranslationPillSize {
  width: number;
  height: number;
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function resolveInset(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TRANSLATION_PILL_EDGE_GAP;
  return Math.max(TRANSLATION_PILL_EDGE_GAP, value);
}

function getTranslationPillRange(
  bounds: TranslationPillBounds,
  pill: TranslationPillSize,
): { minLeft: number; maxLeft: number; minTop: number; maxTop: number } {
  const minLeft = resolveInset(bounds.insets?.left);
  const minTop = resolveInset(bounds.insets?.top);
  const rightInset = resolveInset(bounds.insets?.right);
  const bottomInset = resolveInset(bounds.insets?.bottom);
  const safeBoundsWidth = Number.isFinite(bounds.width) ? Math.max(0, bounds.width) : 0;
  const safeBoundsHeight = Number.isFinite(bounds.height) ? Math.max(0, bounds.height) : 0;
  const safePillWidth = Number.isFinite(pill.width) ? Math.max(0, pill.width) : 0;
  const safePillHeight = Number.isFinite(pill.height) ? Math.max(0, pill.height) : 0;
  return {
    minLeft,
    maxLeft: Math.max(minLeft, safeBoundsWidth - safePillWidth - rightInset),
    minTop,
    maxTop: Math.max(minTop, safeBoundsHeight - safePillHeight - bottomInset),
  };
}

export function clampTranslationPillPoint(
  left: number,
  top: number,
  bounds: TranslationPillBounds,
  pill: TranslationPillSize,
): TranslationPillPoint {
  const { minLeft, maxLeft, minTop, maxTop } = getTranslationPillRange(bounds, pill);
  const safeLeft = Number.isFinite(left) ? left : minLeft;
  const safeTop = Number.isFinite(top) ? top : minTop;
  return {
    left: Math.round(Math.max(minLeft, Math.min(maxLeft, safeLeft))),
    top: Math.round(Math.max(minTop, Math.min(maxTop, safeTop))),
  };
}

export function pointToTranslationPillAnchor(
  point: TranslationPillPoint,
  bounds: TranslationPillBounds,
  pill: TranslationPillSize,
): TranslationPillAnchor {
  const { minLeft, maxLeft, minTop, maxTop } = getTranslationPillRange(bounds, pill);
  const clamped = clampTranslationPillPoint(point.left, point.top, bounds, pill);
  const spanX = maxLeft - minLeft;
  const spanY = maxTop - minTop;
  return {
    xRatio: spanX > 0 ? clampUnit((clamped.left - minLeft) / spanX, 0) : 0,
    yRatio: spanY > 0 ? clampUnit((clamped.top - minTop) / spanY, 0) : 0,
  };
}

export function anchorToTranslationPillPoint(
  anchor: TranslationPillAnchor,
  bounds: TranslationPillBounds,
  pill: TranslationPillSize,
): TranslationPillPoint {
  const { minLeft, maxLeft, minTop, maxTop } = getTranslationPillRange(bounds, pill);
  const xRatio = clampUnit(anchor.xRatio, 1);
  const yRatio = clampUnit(anchor.yRatio, 1);
  return {
    left: Math.round(minLeft + xRatio * (maxLeft - minLeft)),
    top: Math.round(minTop + yRatio * (maxTop - minTop)),
  };
}

export function readTranslationPillAnchor(): TranslationPillAnchor | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(TRANSLATION_PILL_POS_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<TranslationPillAnchor>;
    if (typeof data.xRatio !== 'number' || typeof data.yRatio !== 'number') return null;
    if (!Number.isFinite(data.xRatio) || !Number.isFinite(data.yRatio)) return null;
    return {
      xRatio: clampUnit(data.xRatio, 1),
      yRatio: clampUnit(data.yRatio, 1),
    };
  } catch {
    return null;
  }
}

export function writeTranslationPillAnchor(anchor: TranslationPillAnchor): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      TRANSLATION_PILL_POS_STORAGE_KEY,
      JSON.stringify({
        xRatio: clampUnit(anchor.xRatio, 1),
        yRatio: clampUnit(anchor.yRatio, 1),
      }),
    );
  } catch {
    // ignore quota errors
  }
}
