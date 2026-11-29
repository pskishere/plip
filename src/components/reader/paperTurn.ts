export type PageCorner = 'top' | 'bottom';
type Direction = 'next' | 'prev';
type Side = 'left' | 'right' | 'full';

function layer(className: string) {
  const element = document.createElement('div');
  element.className = className;
  return element;
}

interface PageImage {
  source: HTMLImageElement;
  left: number;
  width: number;
  height: number;
}

interface PageFace {
  layout: HTMLElement;
  width: number;
  images: PageImage[];
  copyImagesDirectly: boolean;
}

// Keep the browser's text layout and copy pixels only from images intersecting each strip.
function copyContent(node: Node, page: PageFace, pageLeft: number): Node {
  if (node instanceof HTMLImageElement) {
    if (page.copyImagesDirectly) {
      const image = node.cloneNode(false) as HTMLImageElement;
      image.removeAttribute('id');
      image.loading = 'eager';
      return image;
    }
    const rect = node.getBoundingClientRect();
    const slot = document.createElement('span');
    slot.dataset.paperImage = String(page.images.length);
    page.images.push({ source: node, left: rect.left - pageLeft, width: rect.width, height: rect.height });
    slot.className = node.className;
    Object.assign(slot.style, {
      display: 'block', position: 'relative', overflow: 'hidden', width: `${rect.width}px`,
      height: `${rect.height}px`, justifySelf: getComputedStyle(node).justifySelf,
    });
    return slot;
  }
  const copy = node.cloneNode(false);
  if (copy instanceof Element) {
    copy.removeAttribute('id');
    for (const attr of Array.from(copy.attributes)) {
      if (attr.name.startsWith('data-')) copy.removeAttribute(attr.name);
    }
  }
  for (const child of node.childNodes) copy.appendChild(copyContent(child, page, pageLeft));
  return copy;
}

// Column fragments are ordered horizontally, even when one paragraph spans pages.
function* visibleBlocks(track: HTMLElement, left: number, right: number) {
  const blocks = track.children;
  let first = 0, limit = blocks.length;
  while (first < limit) {
    const mid = Math.floor((first + limit) / 2);
    const fragments = blocks[mid].getClientRects();
    if (!fragments.length) break;
    if (fragments[fragments.length - 1].right <= left) first = mid + 1;
    else limit = mid;
  }
  for (let i = first; i < blocks.length; i++) {
    const block = blocks[i];
    const rects = block.getClientRects();
    if (!rects.length) continue;
    if (rects[0].left >= right) break;
    const visible = Array.from(rects).filter(r => r.right > left && r.left < right);
    if (visible.length) yield { block, rects, visible };
  }
}

export function paperContentBounds(viewport: HTMLElement) {
  const bounds = viewport.getBoundingClientRect();
  let top = bounds.bottom, bottom = bounds.top;
  const include = (y: number, h: number) => {
    if (h <= 0 || y >= bounds.bottom || y + h <= bounds.top) return;
    top = Math.min(top, y);
    bottom = Math.max(bottom, y + h);
  };
  const track = viewport.querySelector<HTMLElement>(':scope > .plip-dual-track');
  if (track) {
    for (const { visible } of visibleBlocks(track, bounds.left, bounds.right)) {
      for (const rect of visible) include(rect.top, rect.height);
    }
  } else {
    const spread = viewport.querySelector('[data-pdf-active-spread]');
    for (const element of spread?.querySelectorAll('img, figcaption') ?? []) {
      const rect = element.getBoundingClientRect();
      if (element instanceof HTMLImageElement && element.naturalWidth) {
        // A landscape scan can occupy only the middle of its object-fit box.
        const height = Math.min(rect.height, rect.width * element.naturalHeight / element.naturalWidth);
        include(rect.top + (rect.height - height) / 2, height);
      } else {
        include(rect.top, rect.height);
      }
    }
  }
  return bottom > top ? {
    top: Math.max(0, Math.floor(top - bounds.top)),
    bottom: Math.min(bounds.height, Math.ceil(bottom - bounds.top)),
  } : null;
}

function pageFace(viewport: HTMLElement, side: Side, copyImagesDirectly = false, offset = 0) {
  const face = layer('plip-paper-face');
  const bounds = viewport.getBoundingClientRect();
  const left = bounds.left + (side === 'right' ? bounds.width / 2 : 0) + offset;
  const right = left + bounds.width / (side === 'full' ? 1 : 2);
  const page: PageFace = { layout: face, width: right - left, images: [], copyImagesDirectly };
  const intersects = (rect: DOMRect) => rect.right > left && rect.left < right &&
    rect.bottom > bounds.top && rect.top < bounds.bottom;

  const spread = viewport.querySelector<HTMLElement>('[data-pdf-active-spread]');
  if (spread) {
    const grid = layer('plip-pdf-spread');
    grid.style.cssText = spread.style.cssText;
    Object.assign(grid.style, { visibility: 'visible', left: `${bounds.left - left}px`, width: `${bounds.width}px` });
    for (const figure of spread.children) {
      grid.append(intersects(figure.getBoundingClientRect()) ? copyContent(figure, page, left) : document.createElement('div'));
    }
    face.append(grid);
    return page;
  }

  const track = viewport.querySelector<HTMLElement>('.plip-dual-track');
  if (!track) return page;
  const text = track.cloneNode(false) as HTMLElement;
  Object.assign(text.style, {
    position: 'absolute', inset: '0', columnCount: 'auto', columnWidth: 'auto',
    transform: 'none', transition: 'none', willChange: 'auto',
  });
  const gap = getComputedStyle(track).columnGap;
  for (const { block, rects, visible } of visibleBlocks(track, left, right)) {
    const rect = rects[0];
    if (!visible.some(intersects)) continue;
    const copy = copyContent(block, page, left) as HTMLElement;
    copy.style.margin = '0';
    if (rects.length === 1) {
      Object.assign(copy.style, {
        position: 'absolute', left: `${rect.left - left}px`, top: `${rect.top - bounds.top}px`,
        width: `${rect.width}px`,
      });
      text.append(copy);
    } else {
      // Start the paragraph at its original offset so widows and orphans break at the same lines.
      const columns = layer('plip-paper-columns');
      Object.assign(columns.style, {
        left: `${rect.left - left}px`, width: `${rect.width}px`, columnGap: gap,
      });
      const spacer = layer('');
      spacer.style.height = `${Math.max(0, rect.top - bounds.top)}px`;
      columns.append(spacer, copy);
      text.append(columns);
    }
  }
  face.append(text);
  return page;
}

function paintStripImage(slot: HTMLElement, image: PageImage, start: number, end: number) {
  const { source, left, width, height } = image;
  if (end <= left || start >= left + width || !height || !width) return;
  const paint = () => {
    if (!source.naturalWidth || !source.naturalHeight) return;
    // Both the scanned-page grid and inline illustrations use object-fit: contain.
    const fit = Math.min(width / source.naturalWidth, height / source.naturalHeight);
    const inset = (width - source.naturalWidth * fit) / 2;
    const from = Math.max(start - left - 1, inset);
    const to = Math.min(end - left + 1, width - inset);
    if (to <= from) return;
    const canvas = document.createElement('canvas');
    const h = source.naturalHeight * fit;
    const density = Math.min(devicePixelRatio, 1 / fit);
    canvas.width = Math.max(1, Math.ceil((to - from) * density));
    canvas.height = Math.max(1, Math.ceil(h * density));
    Object.assign(canvas.style, {
      position: 'absolute', left: `${from}px`, top: `${(height - h) / 2}px`,
      width: `${to - from}px`, height: `${h}px`,
    });
    canvas.getContext('2d')?.drawImage(source, (from - inset) / fit, 0, (to - from) / fit,
      source.naturalHeight, 0, 0, canvas.width, canvas.height);
    slot.append(canvas);
  };
  if (source.complete) paint();
  else void source.decode().then(() => { if (slot.isConnected) paint(); }, () => {});
}

function renderFace(page: PageFace, offset = 0, width = page.width, back = false) {
  const face = page.layout.cloneNode(true) as HTMLElement;
  face.style.width = `${page.width}px`;
  face.style.left = `${-offset}px`;
  if (back) face.classList.add('plip-paper-back');
  const start = back ? page.width - offset - width : offset;
  for (const slot of face.querySelectorAll<HTMLElement>('[data-paper-image]')) {
    paintStripImage(slot, page.images[Number(slot.dataset.paperImage)], start, start + width);
  }
  return face;
}

interface Band {
  el: HTMLElement;
  start: number;
  end: number;
  offset: number;
  clipWidth: number;
}
interface Sheet {
  bands: Band[];
  shadow: CanvasRenderingContext2D | null;
  width: number;
  height: number;
  source: { top: number; bottom: number };
  maxSweep: number;
  dual: boolean;
  next: boolean;
  corner: PageCorner;
}
const sheets = new WeakMap<HTMLElement, Sheet>();
const fastTurnUntil = new WeakMap<HTMLElement, number>();

interface MobileSheet {
  mask: HTMLElement;
  face: HTMLElement;
  fold: HTMLElement;
  angle: number;
  normalX: number;
  normalY: number;
  extent: number;
  distance: number;
  preview?: HTMLElement;
}

const mobileSheets = new WeakMap<HTMLElement, MobileSheet>();

function mobileCrease(sheet: MobileSheet, distance: number) {
  return `translate3d(${sheet.normalX * distance}px,${sheet.normalY * distance}px,0) rotate(${sheet.angle}rad)`;
}

function mobileFace(sheet: MobileSheet, distance: number) {
  return `translate3d(${-distance}px,0,0) rotate(${-sheet.angle}rad)`;
}

function beginMobilePaperTurn(host: HTMLElement, viewport: HTMLElement, dir: Direction, clientY?: number, pageStep?: number) {
  const { top, width, height } = viewport.getBoundingClientRect();
  if (!width || !height) return;
  const { layout: face } = pageFace(viewport, 'full', true);
  const stage = layer('plip-mobile-paper-turn');
  const mask = layer('plip-mobile-paper-mask');
  const fold = layer('plip-mobile-paper-fold');
  const corner = clientY !== undefined && clientY < top + height / 2 ? 'top' : 'bottom';
  const tilt = Math.atan(width * 0.44 / height);
  const normalX = Math.cos(tilt) * (dir === 'next' ? 1 : -1);
  const normalY = Math.sin(tilt) * (corner === 'bottom' ? 1 : -1);
  const angle = Math.atan2(normalY, normalX);
  const extent = Math.ceil((width * Math.abs(normalX) + height * Math.abs(normalY)) / 2) + 2;
  const halfHeight = Math.ceil((width * Math.abs(normalY) + height * Math.abs(normalX)) / 2) + 2;
  const foldWidth = Math.min(38, Math.max(22, width * 0.085));
  const sheet: MobileSheet = { mask, face, fold, angle, normalX, normalY, extent, distance: extent };

  // Move a straight crease across the corner. The inverse transform keeps the
  // outgoing text and illustrations stationary without repainting polygon clips.
  const crease = mobileCrease(sheet, extent);
  Object.assign(mask.style, {
    left: `${width / 2 - 2 * extent}px`, top: `${height / 2 - halfHeight}px`,
    width: `${2 * extent}px`, height: `${2 * halfHeight}px`, transform: crease,
  });
  Object.assign(face.style, {
    left: `${2 * extent - width / 2}px`, top: `${halfHeight - height / 2}px`,
    width: `${width}px`, height: `${height}px`, transform: mobileFace(sheet, extent),
  });
  Object.assign(fold.style, {
    left: `${width / 2 - foldWidth}px`, top: `${height / 2 - halfHeight}px`,
    width: `${foldWidth}px`, height: `${2 * halfHeight}px`, transform: crease,
  });
  mask.append(face);
  if (pageStep !== undefined) {
    sheet.preview = pageFace(viewport, 'full', true, dir === 'next' ? pageStep : -pageStep).layout;
    stage.append(sheet.preview);
  }
  stage.append(mask, fold);
  mobileSheets.set(stage, sheet);
  host.replaceChildren(stage);
  return stage;
}

function finishMobilePaperTurn(stage: HTMLElement, complete = true) {
  const sheet = mobileSheets.get(stage);
  if (!sheet) return;
  const { mask, face, fold, extent, distance, preview } = sheet;
  if (complete) preview?.remove();
  const end = complete ? -extent : extent;
  const distances = [distance, end];
  const remaining = Math.abs(distance - end) / (2 * extent);
  const duration = complete ? 110 + remaining * 120 : 90 + remaining * 90;
  const timing: KeyframeAnimationOptions = { duration, easing: 'cubic-bezier(.23,.68,.3,1)', fill: 'both' };
  const crease = distances.map(distance => ({ transform: mobileCrease(sheet, distance) }));
  const sweep = mask.animate(crease, timing);
  face.animate(distances.map(distance => ({ transform: mobileFace(sheet, distance) })), timing);
  fold.animate(crease, timing);
  const opacity = Number(fold.style.opacity);
  fold.animate(complete && distance === extent
    ? [{ opacity: 0 }, { opacity: 0.8, offset: 0.24 }, { opacity: 0.45, offset: 0.76 }, { opacity: 0 }]
    : [{ opacity }, { opacity: 0 }], timing);
  void sweep.finished.then(() => stage.remove(), () => stage.remove());
}

export function beginMobilePaperDrag(
  host: HTMLElement, viewport: HTMLElement, dir: Direction, clientY: number, pageStep: number,
) {
  if (host.firstElementChild) return;
  const stage = beginMobilePaperTurn(host, viewport, dir, clientY, pageStep);
  if (!stage) return;
  const sheet = mobileSheets.get(stage)!;
  let frame = 0;
  let pending = 0;
  const paint = () => {
    frame = 0;
    const { mask, face, fold, extent } = sheet;
    // Keep a little paper visible until release, even on long drags.
    const progress = Math.min(0.9, Math.max(0, pending));
    sheet.distance = extent * (1 - 2 * progress);
    mask.style.transform = fold.style.transform = mobileCrease(sheet, sheet.distance);
    face.style.transform = mobileFace(sheet, sheet.distance);
    fold.style.opacity = String(Math.min(progress * 6, 0.78));
  };
  return {
    move(progress: number) {
      pending = progress;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    release(complete: boolean) {
      cancelAnimationFrame(frame);
      if (!stage.isConnected) return false;
      paint();
      if (!complete) finishMobilePaperTurn(stage, false);
      return complete;
    },
  };
}

export function beginPaperTurn(
  host: HTMLElement, viewport: HTMLElement, dir: Direction, dual: boolean, clientY?: number, mobile = false,
) {
  const current = host.firstElementChild as HTMLElement | null;
  const now = performance.now();
  if (mobile && !dual) {
    current?.remove();
    if (now < (fastTurnUntil.get(host) ?? 0)) return;
    fastTurnUntil.set(host, now + 80);
    beginMobilePaperTurn(host, viewport, dir, clientY);
    return;
  }
  if (current || now < (fastTurnUntil.get(host) ?? 0)) {
    // Keep navigation immediate under key repeat. Release the visible sheet from
    // its current pose once, instead of restarting the curl from a flat page.
    fastTurnUntil.set(host, now + 160);
    if (current && !current.hasAttribute('data-retiring')) {
      current.setAttribute('data-retiring', '');
      const fade = current.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, fill: 'forwards' });
      fade.onfinish = () => current.remove();
    }
    return;
  }
  const source = paperContentBounds(viewport);
  if (!source) return;
  const bounds = viewport.getBoundingClientRect();
  const height = source.bottom - source.top;
  const corner = clientY !== undefined && clientY - bounds.top < (source.top + source.bottom) / 2 ? 'top' : 'bottom';
  const stage = layer('plip-paper-stage');
  stage.dataset.direction = dir;
  stage.dataset.spread = dual ? 'dual' : 'single';
  const leaf = layer('plip-paper-leaf');
  const next = dir === 'next';
  if (dual) {
    const stationary = renderFace(pageFace(viewport, next ? 'left' : 'right'));
    stationary.style.removeProperty('left');
    stationary.classList.add('plip-paper-stationary');
    stage.append(stationary);
  }
  const front = pageFace(viewport, dual ? (next ? 'right' : 'left') : 'full');
  const width = bounds.width / (dual ? 2 : 1);
  if (!width || !height) return;
  // The soft shadow needs only a low-resolution silhouette of the raised paper.
  const shadowCanvas = document.createElement('canvas');
  shadowCanvas.className = 'plip-paper-shadow';
  shadowCanvas.width = Math.ceil(2 * width / 4);
  shadowCanvas.height = Math.ceil(height / 4);
  shadowCanvas.style.left = next ? '-100%' : '0';
  const shadow = shadowCanvas.getContext('2d');
  leaf.append(shadowCanvas);
  // Allocate enough source pixels for the taller of the outgoing and incoming pages.
  const maxSweep = Math.min(width * 0.72, bounds.height * 0.82);
  const count = Math.max(14, Math.min(24, Math.ceil(width / 32)));
  const bands: Band[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.round(i * width / count);
    const end = i === count - 1 ? width : Math.round((i + 1) * width / count);
    // Bound the source pixels needed by this facet throughout the diagonal sweep.
    const sourceStart = Math.max(0, start - 1);
    const sourceEnd = Math.min(width, Math.ceil(end + maxSweep + 1));
    const offset = next ? sourceStart : width - sourceEnd;
    const clipWidth = sourceEnd - sourceStart;
    const el = layer('plip-paper-band');
    el.style.width = `${clipWidth}px`;
    el.append(renderFace(front, offset, clipWidth));
    leaf.append(el);
    bands.push({ el, start, end, offset, clipWidth });
  }
  stage.append(leaf);
  const sheet: Sheet = { bands, shadow, width, height, source, maxSweep, dual, next, corner };
  sheets.set(stage, sheet);
  viewport.style.setProperty('--plip-turn-page-height', `${bounds.height}px`);
  setTurnBounds(viewport, source.top, source.bottom);
  bendSheet(sheet, 0);
  host.replaceChildren(stage);
}

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, value));
}

function setTurnBounds(viewport: HTMLElement, top: number, bottom: number) {
  viewport.style.setProperty('--plip-turn-top', `${top}px`);
  viewport.style.setProperty('--plip-turn-end', `${bottom}px`);
}

function bendSheet(sheet: Sheet, phase: number) {
  const { bands, width, height, maxSweep, next, corner } = sheet;
  const direction = next ? 1 : -1;
  const vertical = corner === 'bottom' ? 1 : -1;
  const hinge = next ? 0 : width;
  const cornerY = corner === 'bottom' ? height : 0;

  // An oblique cylinder first touches only the chosen corner. Its axis
  // straightens as it reaches the binding, which stays pinned as the leaf lands.
  const straighten = clampUnit((phase - 0.24) / 0.31);
  const sweep = Math.min(maxSweep, height * 0.82) * (1 - straighten * straighten * (3 - 2 * straighten));
  const tilt = vertical * sweep / height;
  const nx = 1 / Math.hypot(1, tilt);
  const span = width * (0.25 + 0.55 * Math.sin(Math.PI * phase));
  const crease = (1 - phase) * width - phase * span;
  const radius = span * nx / Math.PI;
  const edgeAt = (u: number) => {
    const angle = Math.PI * clampUnit((u - crease) / span);
    // Integrate the tangent around the cylinder, continuing flat on its back.
    const shift = radius * (Math.sin(angle) - angle) - 2 * nx * Math.max(0, u - crease - span);
    return { angle, shift, depth: radius * (1 - Math.cos(angle)) };
  };
  const root = edgeAt(0);
  const edge = (u: number) => {
    const point = edgeAt(u);
    const shift = point.shift - root.shift;
    const depth = point.depth - root.depth;
    const dx = direction * nx * shift;
    const dy = tilt * nx * shift - vertical * depth * 0.22;
    const shadowX = hinge + direction * u + dx + direction * 0.27 * depth;
    const shadowY = cornerY + tilt * nx * shift + vertical * 0.06 * depth;
    const normal = point.angle;
    const diffuse = 0.25 * Math.sin(normal) ** 2;
    const glint = 0.27 * Math.exp(-(((normal - 2.19) / 0.31) ** 2)) * Math.sin(normal);
    const light = glint - diffuse;
    const ink = light > 0 ? `rgb(255 255 255 / ${light})` : `rgb(0 0 0 / ${-light})`;
    return { dx, dy, depth, shadowX, shadowY, ink };
  };
  const gradientAngle = Math.atan2(direction, -tilt);
  let inner = edge(0);
  const shadow = sheet.shadow;
  if (shadow) {
    const sx = shadow.canvas.width / (2 * width);
    const sy = shadow.canvas.height / height;
    shadow.setTransform(sx, 0, 0, sy, next ? width * sx : 0, 0);
    shadow.clearRect(next ? -width : 0, 0, 2 * width, height);
  }
  // v runs along each diagonal from the grabbed edge to the far edge.
  // Near the outer corner, that diagonal exits through the side of the page.
  const lengthAt = (u: number) => sweep ? height * Math.min(1, (width - u) / sweep) : height;
  let peakDepth = 0;
  for (const { el, start, end, offset, clipWidth } of bands) {
    const outer = edge(end);
    // Displacement is constant along a ruling. Interpolating between two
    // shared rulings gives an affine map, including the text and illustrations.
    const dx = (outer.dx - inner.dx) / (end - start);
    const dy = (outer.dy - inner.dy) / (end - start);
    const localU = direction * (offset - hinge) - tilt * cornerY - start;
    const a = 1 + direction * dx, b = direction * dy;
    const c = tilt * dx, d = 1 + tilt * dy;
    el.style.transform = `matrix(${a},${b},${c},${d},${offset + inner.dx + dx * localU},${inner.dy + dy * localU})`;
    el.toggleAttribute('data-back', a * d - b * c < 0);

    // Clip in original page coordinates. The first facet also holds the
    // untouched triangular area near the spine. A subpixel bleed seals joins.
    const x = (u: number) => hinge + direction * u - offset;
    const near = x(start - 0.55), far = x(end + 0.55);
    const topShift = direction * tilt * cornerY;
    const bottomShift = direction * tilt * (cornerY - height);
    const clippedNear = (shift: number) => start === 0 ? x(0) : near + shift;
    el.style.clipPath = `polygon(${clippedNear(topShift)}px 0, ${far + topShift}px 0, ${far + bottomShift}px 100%, ${clippedNear(bottomShift)}px 100%)`;
    const minU = (next ? offset : width - offset - clipWidth) - sweep;
    el.style.setProperty('--plip-face-light', `linear-gradient(${gradientAngle}rad, ${inner.ink} ${(start - minU) * nx}px, ${outer.ink} ${(end - minU) * nx}px)`);
    if (shadow && (outer.depth > 0.1 || inner.depth > 0.1)) {
      const plot = (u: number, v: number) => {
        const fraction = (u - start) / (end - start);
        shadow.lineTo(inner.shadowX + fraction * (outer.shadowX - inner.shadowX) + direction * sweep * v / height,
          inner.shadowY + fraction * (outer.shadowY - inner.shadowY) - vertical * v);
      };
      shadow.beginPath();
      shadow.moveTo(inner.shadowX, inner.shadowY);
      plot(end, 0);
      plot(end, lengthAt(end));
      if (start < width - sweep && width - sweep < end) plot(width - sweep, height);
      plot(start, lengthAt(start));
      shadow.fill();
    }
    peakDepth = Math.max(peakDepth, outer.depth);
    inner = outer;
  }
  if (shadow) shadow.canvas.style.opacity = String(0.24 * Math.min(1, peakDepth / (width * 0.35)));
}

export function finishPaperTurn(host: HTMLElement, viewport: HTMLElement) {
  const stage = host.firstElementChild as HTMLElement | null;
  if (!stage || stage.dataset.playing || stage.hasAttribute('data-retiring')) return;
  if (stage.classList.contains('plip-mobile-paper-turn')) {
    stage.dataset.playing = 'true';
    finishMobilePaperTurn(stage);
    return;
  }
  const sheet = sheets.get(stage);
  if (!sheet) return;
  stage.dataset.playing = 'true';
  const { dual, next } = sheet;
  const source = sheet.source;
  const target = paperContentBounds(viewport) ?? source;
  if (dual) {
    const page = pageFace(viewport, next ? 'left' : 'right');
    for (const band of sheet.bands) band.el.append(renderFace(page, band.offset, band.clipWidth, true));
  }
  let start: number | undefined;
  const frame = (now: number) => {
    if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
    start ??= now;
    const time = Math.min(1, (now - start) / 540);
    if (time >= 1) {
      stage.remove();
      return;
    }
    const progress = time * time * (3 - 2 * time);
    if (source.top !== target.top || source.bottom !== target.bottom) {
      const top = source.top + (target.top - source.top) * progress;
      const bottom = source.bottom + (target.bottom - source.bottom) * progress;
      sheet.height = bottom - top;
      setTurnBounds(viewport, top, bottom);
    }
    bendSheet(sheet, progress);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
