import type { CSSProperties } from 'react';

export interface StudyFloatingInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface StudyFloatingAnchorRect {
  top: number;
  bottom: number;
  left: number;
  width: number;
}

export interface StudyFloatingLayoutOptions {
  viewportWidth: number;
  viewportHeight: number;
  safe: StudyFloatingInsets;
  anchorRect?: StudyFloatingAnchorRect | null;
  preferredWidth: number;
  maxHeightCap: number;
  preferredMinSpace: number;
  gap: number;
  margin?: number;
  compactBottomSheet?: boolean;
}

export type StudyFloatingStyle = CSSProperties & {
  '--plip-popover-offset': string;
};

/**
 * Computes fixed-position geometry for floating reader study popovers/cards so
 * they stay strictly inside the viewport safe frame on all four edges (no
 * bottom/top/horizontal clipping) while remaining anchored close to the tapped
 * word whenever space permits.
 */
export function computeStudyFloatingStyle(
  options: StudyFloatingLayoutOptions,
): StudyFloatingStyle {
  const {
    viewportWidth: vw,
    viewportHeight: vh,
    safe,
    anchorRect,
    preferredWidth,
    maxHeightCap,
    preferredMinSpace,
    gap,
    margin = 12,
    compactBottomSheet = false,
  } = options;

  const minLeft = safe.left + margin;
  const maxRight = Math.max(minLeft, vw - safe.right - margin);
  const minTop = safe.top + margin;
  const maxBottom = Math.max(minTop, vh - safe.bottom - margin);
  const availW = Math.max(0, maxRight - minLeft);
  const availH = Math.max(0, maxBottom - minTop);
  const maxH = Math.max(0, Math.min(maxHeightCap, availH));

  if (compactBottomSheet && vw < 640) {
    return {
      left: `${minLeft}px`,
      right: `${safe.right + margin}px`,
      bottom: `${safe.bottom + margin}px`,
      maxHeight: `${Math.min(Math.round(vh * 0.68), maxH)}px`,
      transformOrigin: '50% bottom',
      '--plip-popover-offset': '6px',
    };
  }

  const clampedWidth = availW > 0 ? Math.min(preferredWidth, availW) : preferredWidth;
  const maxLeft = Math.max(minLeft, maxRight - clampedWidth);
  const idealLeft = anchorRect
    ? anchorRect.left + anchorRect.width / 2 - clampedWidth / 2
    : minLeft + (availW - clampedWidth) / 2;
  const left = Math.max(minLeft, Math.min(maxLeft, idealLeft));
  const originX = anchorRect
    ? Math.min(clampedWidth, Math.max(0, Math.round(anchorRect.left + anchorRect.width / 2 - left)))
    : Math.round(clampedWidth / 2);

  if (!anchorRect) {
    const centeredTop = Math.max(minTop, Math.round(minTop + (availH - maxH) / 2));
    return {
      width: `${clampedWidth}px`,
      left: `${left}px`,
      top: `${centeredTop}px`,
      maxHeight: `${Math.min(maxH, maxBottom - centeredTop)}px`,
      transformOrigin: `${originX}px center`,
      '--plip-popover-offset': '-4px',
    };
  }

  const anchorTop = Math.max(minTop, Math.min(maxBottom, anchorRect.top));
  const anchorBottom = Math.max(minTop, Math.min(maxBottom, anchorRect.bottom));
  const spaceBelow = Math.max(0, maxBottom - (anchorBottom + gap));
  const spaceAbove = Math.max(0, (anchorTop - gap) - minTop);
  const minComfort = Math.min(preferredMinSpace, maxH);
  const minUsable = Math.min(180, maxH);

  // Place below when there is comfortable room, or when below has at least as
  // much room as above and meets the usable scrollable floor.
  if (spaceBelow >= minComfort || (spaceBelow >= spaceAbove && spaceBelow >= minUsable)) {
    const top = Math.min(maxBottom, anchorBottom + gap);
    return {
      width: `${clampedWidth}px`,
      left: `${left}px`,
      top: `${top}px`,
      maxHeight: `${Math.min(maxH, Math.max(0, maxBottom - top))}px`,
      transformOrigin: `${originX}px top`,
      '--plip-popover-offset': '-4px',
    };
  }

  // Otherwise flip above the word, anchored by `bottom` so short cards sit
  // flush above the word and tall cards clamp cleanly at `minTop`.
  if (spaceAbove >= minUsable) {
    const bottomEdge = Math.max(minTop, anchorTop - gap);
    return {
      width: `${clampedWidth}px`,
      left: `${left}px`,
      bottom: `${vh - bottomEdge}px`,
      maxHeight: `${Math.min(maxH, Math.max(0, bottomEdge - minTop))}px`,
      transformOrigin: `${originX}px bottom`,
      '--plip-popover-offset': '4px',
    };
  }

  // Short viewport fallback: neither above nor below has enough room without
  // squishing the card, so fit cleanly inside the full safe frame.
  return {
    width: `${clampedWidth}px`,
    left: `${left}px`,
    top: `${minTop}px`,
    maxHeight: `${maxH}px`,
    transformOrigin: `${originX}px top`,
    '--plip-popover-offset': '-4px',
  };
}
