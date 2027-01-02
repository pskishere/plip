export const DESKTOP_TRAY_POS_STORAGE_KEY = 'plip:desktop-tasks-tray-pos';
export const DESKTOP_TRAY_EDGE_GAP = 8;

/**
 * Saved custom position of the floating desktop tasks tray.
 * Stored as normalized [0, 1] ratios of the tray's draggable travel range
 * inside the viewport so corner/edge/interior placement survives expanding
 * and collapsing the tray, switching pages, reloading, and window resizes.
 */
export interface DesktopTrayAnchor {
  xRatio: number;
  yRatio: number;
}

export interface DesktopTrayPoint {
  left: number;
  top: number;
}

export interface DesktopTrayBounds {
  width: number;
  height: number;
  edgeGap?: number;
}

export interface DesktopTraySize {
  width: number;
  height: number;
}

export type StoredDesktopTrayPosition =
  | { kind: 'anchor'; anchor: DesktopTrayAnchor }
  | { kind: 'legacy'; point: DesktopTrayPoint };

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function resolveGap(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DESKTOP_TRAY_EDGE_GAP;
  return Math.max(0, value);
}

function getDesktopTrayRange(
  bounds: DesktopTrayBounds,
  tray: DesktopTraySize,
): { minLeft: number; maxLeft: number; minTop: number; maxTop: number } {
  const gap = resolveGap(bounds.edgeGap);
  const safeBoundsWidth = Number.isFinite(bounds.width) ? Math.max(0, bounds.width) : 0;
  const safeBoundsHeight = Number.isFinite(bounds.height) ? Math.max(0, bounds.height) : 0;
  const safeTrayWidth = Number.isFinite(tray.width) ? Math.max(0, tray.width) : 0;
  const safeTrayHeight = Number.isFinite(tray.height) ? Math.max(0, tray.height) : 0;
  return {
    minLeft: gap,
    maxLeft: Math.max(gap, safeBoundsWidth - safeTrayWidth - gap),
    minTop: gap,
    maxTop: Math.max(gap, safeBoundsHeight - safeTrayHeight - gap),
  };
}

export function clampDesktopTrayPoint(
  left: number,
  top: number,
  bounds: DesktopTrayBounds,
  tray: DesktopTraySize,
): DesktopTrayPoint {
  const { minLeft, maxLeft, minTop, maxTop } = getDesktopTrayRange(bounds, tray);
  const safeLeft = Number.isFinite(left) ? left : minLeft;
  const safeTop = Number.isFinite(top) ? top : minTop;
  return {
    left: Math.round(Math.max(minLeft, Math.min(maxLeft, safeLeft))),
    top: Math.round(Math.max(minTop, Math.min(maxTop, safeTop))),
  };
}

export function pointToDesktopTrayAnchor(
  point: DesktopTrayPoint,
  bounds: DesktopTrayBounds,
  tray: DesktopTraySize,
): DesktopTrayAnchor {
  const { minLeft, maxLeft, minTop, maxTop } = getDesktopTrayRange(bounds, tray);
  const clamped = clampDesktopTrayPoint(point.left, point.top, bounds, tray);
  const spanX = maxLeft - minLeft;
  const spanY = maxTop - minTop;
  return {
    xRatio: spanX > 0 ? clampUnit((clamped.left - minLeft) / spanX, 1) : 1,
    yRatio: spanY > 0 ? clampUnit((clamped.top - minTop) / spanY, 1) : 1,
  };
}

export function anchorToDesktopTrayPoint(
  anchor: DesktopTrayAnchor,
  bounds: DesktopTrayBounds,
  tray: DesktopTraySize,
): DesktopTrayPoint {
  const { minLeft, maxLeft, minTop, maxTop } = getDesktopTrayRange(bounds, tray);
  const xRatio = clampUnit(anchor.xRatio, 1);
  const yRatio = clampUnit(anchor.yRatio, 1);
  return {
    left: Math.round(minLeft + xRatio * (maxLeft - minLeft)),
    top: Math.round(minTop + yRatio * (maxTop - minTop)),
  };
}

export function parseStoredDesktopTrayPosition(raw: string | null): StoredDesktopTrayPosition | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Partial<DesktopTrayAnchor & DesktopTrayPoint>;
    if (
      typeof data.xRatio === 'number'
      && typeof data.yRatio === 'number'
      && Number.isFinite(data.xRatio)
      && Number.isFinite(data.yRatio)
    ) {
      return {
        kind: 'anchor',
        anchor: {
          xRatio: clampUnit(data.xRatio, 1),
          yRatio: clampUnit(data.yRatio, 1),
        },
      };
    }
    if (
      typeof data.left === 'number'
      && typeof data.top === 'number'
      && Number.isFinite(data.left)
      && Number.isFinite(data.top)
    ) {
      return {
        kind: 'legacy',
        point: { left: data.left, top: data.top },
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function readDesktopTrayPosition(): StoredDesktopTrayPosition | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    return parseStoredDesktopTrayPosition(window.localStorage.getItem(DESKTOP_TRAY_POS_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeDesktopTrayAnchor(anchor: DesktopTrayAnchor): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      DESKTOP_TRAY_POS_STORAGE_KEY,
      JSON.stringify({
        xRatio: clampUnit(anchor.xRatio, 1),
        yRatio: clampUnit(anchor.yRatio, 1),
      }),
    );
  } catch {
    // ignore quota errors
  }
}
