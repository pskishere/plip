export type PageCorner = 'top' | 'bottom';
export interface PaperChapterHint {
  label: string;
  title: string;
}
type Direction = 'next' | 'prev';

function layer(className: string) {
  const element = document.createElement('div');
  element.className = className;
  return element;
}

function createChapterHintFace(hint?: PaperChapterHint) {
  const face = layer('plip-paper-face');
  if (hint) {
    const inner = layer('plip-paper-chapter-hint');
    const label = document.createElement('div');
    label.className = 'plip-paper-chapter-hint-label';
    label.textContent = hint.label;
    const title = document.createElement('div');
    title.className = 'plip-paper-chapter-hint-title';
    title.textContent = hint.title;
    inner.append(label, title);
    face.append(inner);
  }
  return face;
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
function copyContent(node: Node, page: PageFace, faceLeft: number): Node {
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
    page.images.push({ source: node, left: rect.left - faceLeft, width: rect.width, height: rect.height });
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
  for (const child of node.childNodes) copy.appendChild(copyContent(child, page, faceLeft));
  return copy;
}

function sanitizeClonedNode(node: Element) {
  node.removeAttribute('id');
  for (const attr of Array.from(node.attributes)) {
    if (attr.name.startsWith('data-')) node.removeAttribute(attr.name);
  }
  for (const child of node.children) sanitizeClonedNode(child);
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

interface ChromeSnapshot {
  source: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface LayoutSnapshot {
  sheetBounds: DOMRect;
  vpBounds: DOMRect;
  columnGap: string;
  track: HTMLElement | null;
  spread: HTMLElement | null;
  chrome: ChromeSnapshot[];
}

function captureLayoutSnapshot(sheet: HTMLElement, viewport: HTMLElement): LayoutSnapshot {
  const sheetBounds = sheet.getBoundingClientRect();
  const vpBounds = viewport.getBoundingClientRect();
  const live = sheet.querySelector<HTMLElement>('[data-paper-live]') ?? sheet;
  const chrome: ChromeSnapshot[] = [];
  for (const el of live.querySelectorAll<HTMLElement>('[data-paper-chrome]')) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    chrome.push({ source: el, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  const spread = viewport.querySelector<HTMLElement>('[data-pdf-active-spread]');
  const track = spread ? null : viewport.querySelector<HTMLElement>('.plip-dual-track');
  const columnGap = track ? getComputedStyle(track).columnGap : '0px';
  return { sheetBounds, vpBounds, columnGap, track, spread, chrome };
}

function appendPaperChrome(face: HTMLElement, snap: LayoutSnapshot, faceLeft: number) {
  for (const item of snap.chrome) {
    const copy = item.source.cloneNode(true) as HTMLElement;
    sanitizeClonedNode(copy);
    Object.assign(copy.style, {
      position: 'absolute',
      left: `${item.left - faceLeft}px`,
      top: `${item.top - snap.sheetBounds.top}px`,
      width: `${item.width}px`,
      height: `${item.height}px`,
      margin: '0',
      pointerEvents: 'none',
    });
    face.append(copy);
  }
}

function pageFaceSlice(
  sheet: HTMLElement,
  viewport: HTMLElement,
  faceLeft: number,
  faceWidth: number,
  copyImagesDirectly = false,
  offset = 0,
  snapshot?: LayoutSnapshot,
) {
  const snap = snapshot ?? captureLayoutSnapshot(sheet, viewport);
  const { sheetBounds, vpBounds } = snap;
  const face = layer('plip-paper-face');
  const page: PageFace = { layout: face, width: faceWidth, images: [], copyImagesDirectly };

  appendPaperChrome(face, snap, faceLeft);

  const clipLeft = Math.max(vpBounds.left, faceLeft);
  const clipRight = Math.min(vpBounds.right, faceLeft + faceWidth);
  if (clipRight <= clipLeft) return page;

  const queryLeft = clipLeft + offset;
  const queryRight = clipRight + offset;
  const imageOrigin = faceLeft + offset;
  const intersects = (rect: DOMRect) => rect.right > queryLeft && rect.left < queryRight &&
    rect.bottom > vpBounds.top && rect.top < vpBounds.bottom;

  const contentLayer = layer('plip-paper-viewport');
  Object.assign(contentLayer.style, {
    position: 'absolute',
    left: `${clipLeft - faceLeft}px`,
    width: `${clipRight - clipLeft}px`,
    top: `${vpBounds.top - sheetBounds.top}px`,
    height: `${vpBounds.height}px`,
    overflow: 'hidden',
  });

  const spread = snap.spread;
  if (spread) {
    const grid = layer('plip-pdf-spread');
    grid.style.cssText = spread.style.cssText;
    Object.assign(grid.style, { visibility: 'visible', left: `${vpBounds.left - queryLeft}px`, width: `${vpBounds.width}px` });
    for (const figure of spread.children) {
      grid.append(intersects(figure.getBoundingClientRect()) ? copyContent(figure, page, imageOrigin) : document.createElement('div'));
    }
    contentLayer.append(grid);
    face.append(contentLayer);
    return page;
  }

  const track = snap.track;
  if (!track) {
    face.append(contentLayer);
    return page;
  }
  const text = track.cloneNode(false) as HTMLElement;
  Object.assign(text.style, {
    position: 'absolute', inset: '0', columnCount: 'auto', columnWidth: 'auto',
    transform: 'none', transition: 'none', willChange: 'auto',
  });
  const gap = snap.columnGap;
  for (const { block, rects, visible } of visibleBlocks(track, queryLeft, queryRight)) {
    const rect = rects[0];
    if (!visible.some(intersects)) continue;
    const copy = copyContent(block, page, imageOrigin) as HTMLElement;
    copy.style.margin = '0';
    if (rects.length === 1) {
      Object.assign(copy.style, {
        position: 'absolute', left: `${rect.left - queryLeft}px`, top: `${rect.top - vpBounds.top}px`,
        width: `${rect.width}px`,
      });
      text.append(copy);
    } else {
      // Start the paragraph at its original offset so widows and orphans break at the same lines.
      const columns = layer('plip-paper-columns');
      Object.assign(columns.style, {
        left: `${rect.left - queryLeft}px`, width: `${rect.width}px`, columnGap: gap,
      });
      const spacer = layer('');
      spacer.style.height = `${Math.max(0, rect.top - vpBounds.top)}px`;
      columns.append(spacer, copy);
      text.append(columns);
    }
  }
  contentLayer.append(text);
  face.append(contentLayer);
  return page;
}

function fullPageFace(
  sheet: HTMLElement,
  viewport: HTMLElement,
  copyImagesDirectly = false,
  offset = 0,
  snapshot?: LayoutSnapshot,
) {
  const snap = snapshot ?? captureLayoutSnapshot(sheet, viewport);
  return pageFaceSlice(sheet, viewport, snap.sheetBounds.left, snap.sheetBounds.width, copyImagesDirectly, offset, snap);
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

export interface PaperDragController {
  move(progress: number, clientY?: number): void;
  release(complete: boolean, velocity?: number): boolean;
  progress(): number;
}

interface Band {
  el: HTMLElement;
  start: number;
  end: number;
  offset: number;
  clipWidth: number;
  lastTransform: string;
  lastClip: string;
  lastLight: string;
  lastBack: boolean;
}
interface Sheet {
  bands: Band[];
  shadow: CanvasRenderingContext2D | null;
  shadowHasInk: boolean;
  isDarkPaper: boolean;
  width: number;
  height: number;
  top: number;
  maxSweep: number;
  dual: boolean;
  next: boolean;
  corner: PageCorner;
  cornerStrength: number;
  spineX: number;
  currentPhase: number;
  releaseVelocity: number;
  preview?: HTMLElement;
  backAttached: boolean;
}
interface SlideSheet {
  outgoing: HTMLElement;
  incoming: HTMLElement;
  dir: Direction;
  width: number;
  progress: number;
  releaseVelocity: number;
}
const sheets = new WeakMap<HTMLElement, Sheet>();
const slideSheets = new WeakMap<HTMLElement, SlideSheet>();
const fastTurnUntil = new WeakMap<HTMLElement, number>();
const liveSlideAnimations = new WeakMap<HTMLElement, Animation>();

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

function beginMobilePaperTurn(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  clientY?: number,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
) {
  const { top, width, height } = sheetEl.getBoundingClientRect();
  if (!width || !height) return;
  const { layout: face } = fullPageFace(sheetEl, viewport, true);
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
  // outgoing header, margins, text, illustrations and footer stationary without repainting polygon clips.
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
    sheet.preview = fullPageFace(sheetEl, viewport, true, dir === 'next' ? pageStep : -pageStep).layout;
    stage.append(sheet.preview);
  } else if (chapterHint) {
    sheet.preview = createChapterHintFace(chapterHint);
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

function clearInterruptibleStage(host: HTMLElement): boolean {
  const current = host.firstElementChild as HTMLElement | null;
  if (!current) return true;
  if (current.hasAttribute('data-retiring') || current.dataset.playing === 'true') {
    host.replaceChildren();
    return true;
  }
  return false;
}

export function beginMobilePaperDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  clientY: number,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
): PaperDragController | undefined {
  if (!clearInterruptibleStage(host)) return;
  const stage = beginMobilePaperTurn(host, sheetEl, viewport, dir, clientY, pageStep, chapterHint);
  if (!stage) return;
  const sheet = mobileSheets.get(stage)!;
  let frame = 0;
  let pending = 0;
  let current = 0;
  const paint = () => {
    frame = 0;
    const { mask, face, fold, extent } = sheet;
    // Keep a little paper visible until release, even on long drags.
    current = Math.min(0.94, Math.max(0, pending));
    sheet.distance = extent * (1 - 2 * current);
    mask.style.transform = fold.style.transform = mobileCrease(sheet, sheet.distance);
    face.style.transform = mobileFace(sheet, sheet.distance);
    fold.style.opacity = String(Math.min(current * 6, 0.78));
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
    progress() {
      return current;
    },
  };
}

function beginPaperSlideDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
): PaperDragController | undefined {
  cancelPaperSlide(sheetEl);
  if (!clearInterruptibleStage(host)) return;
  const bounds = sheetEl.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const width = bounds.width;
  const incoming = pageStep !== undefined
    ? fullPageFace(sheetEl, viewport, true, dir === 'next' ? pageStep : -pageStep).layout
    : createChapterHintFace(chapterHint);
  const outgoing = fullPageFace(sheetEl, viewport, true, 0).layout;
  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  const outSign = dir === 'next' ? -1 : 1;
  const inSign = dir === 'next' ? 1 : -1;
  incoming.style.transform = `translate3d(${inSign * width}px,0,0)`;
  outgoing.style.transform = 'translate3d(0,0,0)';
  stage.append(incoming, outgoing);
  const slide: SlideSheet = { outgoing, incoming, dir, width, progress: 0, releaseVelocity: 0 };
  slideSheets.set(stage, slide);
  host.replaceChildren(stage);

  let frame = 0;
  let pending = 0;
  const paint = () => {
    frame = 0;
    const p = Math.min(0.98, Math.max(0, pending));
    slide.progress = p;
    outgoing.style.transform = `translate3d(${outSign * p * width}px,0,0)`;
    incoming.style.transform = `translate3d(${inSign * (1 - p) * width}px,0,0)`;
  };
  return {
    move(progress: number) {
      pending = progress;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    release(complete: boolean, velocity = 0) {
      cancelAnimationFrame(frame);
      if (!stage.isConnected) return false;
      paint();
      slide.releaseVelocity = Math.max(0, velocity);
      if (!complete) {
        stage.dataset.playing = 'true';
        const p = slide.progress;
        const duration = Math.round(95 + p * 145);
        const timing: KeyframeAnimationOptions = { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' };
        const a1 = outgoing.animate(
          [{ transform: `translate3d(${outSign * p * width}px,0,0)` }, { transform: 'translate3d(0,0,0)' }],
          timing,
        );
        const a2 = incoming.animate(
          [{ transform: `translate3d(${inSign * (1 - p) * width}px,0,0)` }, { transform: `translate3d(${inSign * width}px,0,0)` }],
          timing,
        );
        void Promise.allSettled([a1.finished, a2.finished]).then(() => stage.remove());
        return false;
      }
      return true;
    },
    progress() {
      return slide.progress;
    },
  };
}

function cornerMetrics(top: number, height: number, clientY?: number): { corner: PageCorner; strength: number } {
  if (clientY === undefined || height <= 0) return { corner: 'bottom', strength: 0.78 };
  const rel = clampUnit((clientY - top) / height);
  const corner: PageCorner = rel < 0.5 ? 'top' : 'bottom';
  // Pulling near the top/bottom corners creates a steeper diagonal curl; pulling near the middle rolls more squarely.
  const distFromCenter = Math.abs(rel - 0.5) * 2;
  const strength = 0.24 + 0.76 * Math.pow(distFromCenter, 0.75);
  return { corner, strength };
}

function createCurlStage(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  dual: boolean,
  clientY?: number,
  pageStep?: number,
  blankPreviewFallback = false,
  chapterHint?: PaperChapterHint,
) {
  const snap = captureLayoutSnapshot(sheetEl, viewport);
  const bounds = snap.sheetBounds;
  const vpBounds = snap.vpBounds;
  const height = bounds.height;
  const next = dir === 'next';
  const spineX = dual ? vpBounds.left + vpBounds.width / 2 : bounds.left;
  const leftWidth = dual ? Math.max(0, spineX - bounds.left) : bounds.width;
  const rightWidth = dual ? Math.max(0, bounds.right - spineX) : bounds.width;
  const width = dual ? (next ? rightWidth : leftWidth) : bounds.width;
  if (!width || !height) return null;

  const { corner, strength: cornerStrength } = cornerMetrics(bounds.top, height, clientY);
  const stage = layer('plip-paper-stage');
  stage.dataset.direction = dir;
  stage.dataset.spread = dual ? 'dual' : 'single';

  let preview: HTMLElement | undefined;
  const signedStep = pageStep !== undefined ? (next ? pageStep : -pageStep) : undefined;
  if (signedStep !== undefined) {
    if (dual) {
      const previewLeft = next ? spineX : bounds.left;
      preview = pageFaceSlice(sheetEl, viewport, previewLeft, width, true, signedStep, snap).layout;
      preview.style.left = `${previewLeft - bounds.left}px`;
      preview.style.width = `${width}px`;
    } else {
      preview = fullPageFace(sheetEl, viewport, true, signedStep, snap).layout;
    }
    stage.append(preview);
  } else if (blankPreviewFallback) {
    preview = createChapterHintFace(chapterHint);
    if (dual) {
      const previewLeft = next ? spineX : bounds.left;
      preview.style.left = `${previewLeft - bounds.left}px`;
      preview.style.width = `${width}px`;
    }
    stage.append(preview);
  }

  const leaf = layer('plip-paper-leaf');
  if (dual) {
    const stationaryLeft = next ? bounds.left : spineX;
    const stationaryWidth = next ? leftWidth : rightWidth;
    const stationary = renderFace(pageFaceSlice(sheetEl, viewport, stationaryLeft, stationaryWidth, false, 0, snap));
    stationary.style.left = `${stationaryLeft - bounds.left}px`;
    stationary.style.width = `${stationaryWidth}px`;
    stationary.classList.add('plip-paper-stationary');
    stage.append(stationary);
    leaf.style.left = `${next ? leftWidth : 0}px`;
    leaf.style.width = `${width}px`;
  }

  const frontLeft = dual ? (next ? spineX : bounds.left) : bounds.left;
  const front = pageFaceSlice(sheetEl, viewport, frontLeft, width, false, 0, snap);
  const backPage = dual && signedStep !== undefined
    ? pageFaceSlice(sheetEl, viewport, next ? spineX - width : spineX, width, false, signedStep, snap)
    : null;

  // The soft shadow needs only a low-resolution silhouette of the raised paper.
  const shadowCanvas = document.createElement('canvas');
  shadowCanvas.className = 'plip-paper-shadow';
  shadowCanvas.width = Math.max(1, Math.ceil(2 * width / 6));
  shadowCanvas.height = Math.max(1, Math.ceil(height / 6));
  shadowCanvas.style.left = next ? '-100%' : '0';
  const shadow = shadowCanvas.getContext('2d');
  leaf.append(shadowCanvas);

  const maxSweep = Math.min(width * 0.72, height * 0.82);
  // 12..16 facets balance silky cylindrical curvature with minimal first-frame DOM cloning & GPU layers.
  const count = Math.max(12, Math.min(16, Math.ceil(width / 52)));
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
    if (backPage) {
      el.append(renderFace(backPage, offset, clipWidth, true));
    } else if (!dual) {
      // Real book paper shows a faint reverse ink bleed-through on the back of a single leaf.
      const bleed = renderFace(front, offset, clipWidth, true);
      bleed.classList.add('plip-paper-back-bleed');
      el.append(bleed);
    }
    leaf.append(el);
    bands.push({
      el, start, end, offset, clipWidth,
      lastTransform: '', lastClip: '', lastLight: '', lastBack: false,
    });
  }
  stage.append(leaf);
  const isDarkPaper = document.documentElement.dataset.paper === 'dark' ||
    Boolean(sheetEl.closest('[data-paper="dark"]'));
  const sheet: Sheet = {
    bands,
    shadow,
    shadowHasInk: false,
    isDarkPaper,
    width,
    height,
    top: bounds.top,
    maxSweep,
    dual,
    next,
    corner,
    cornerStrength,
    spineX,
    currentPhase: 0,
    releaseVelocity: 0,
    preview,
    backAttached: Boolean(backPage) || !dual,
  };
  sheets.set(stage, sheet);
  bendSheet(sheet, 0);
  host.replaceChildren(stage);
  return { stage, sheet };
}

// Exact normalized travel (0..1) of the curling leaf's outer edge for a given bend phase.
function outerEdgeTravelAtPhase(phase: number): number {
  const span = 0.24 + 0.52 * Math.sin(Math.PI * phase);
  const crease = (1 - phase) - phase * span;
  const radius = span / Math.PI;
  const shiftAt = (u: number) => {
    const t = clampUnit((u - crease) / span);
    const angle = Math.PI * t;
    return radius * (Math.sin(angle) - angle) - 2 * Math.max(0, u - crease - span);
  };
  return clampUnit(-(shiftAt(1) - shiftAt(0)) / 2);
}

// Invert outerEdgeTravelAtPhase so dragging dx pixels moves the curled outer edge 1:1 under the pointer.
function phaseForOuterTravel(travel: number): number {
  const target = clampUnit(travel);
  if (target <= 0) return 0;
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

function beginDesktopCurlDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  dual: boolean,
  clientY: number,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
): PaperDragController | undefined {
  cancelPaperSlide(sheetEl);
  if (!clearInterruptibleStage(host)) return;
  const created = createCurlStage(host, sheetEl, viewport, dir, dual, clientY, pageStep, true, chapterHint);
  if (!created) return;
  const { stage, sheet } = created;
  let frame = 0;
  let pending = 0;
  let currentVisual = 0;
  let pendingY: number | undefined = clientY;
  // Continuous signed vertical bias (-1 = top corner, 0 = flat center, +1 = bottom corner) for smooth cursor tracking.
  let cornerBias = (sheet.corner === 'bottom' ? 1 : -1) * sheet.cornerStrength;
  const paint = () => {
    frame = 0;
    if (pendingY !== undefined && sheet.height > 0) {
      const relY = clampUnit((pendingY - sheet.top) / sheet.height);
      const targetBias = (relY - 0.5) * 2;
      cornerBias += (targetBias - cornerBias) * 0.35;
      sheet.corner = cornerBias >= 0 ? 'bottom' : 'top';
      sheet.cornerStrength = Math.abs(cornerBias);
    }
    currentVisual = clampUnit(pending);
    // Dual leaf spans half the spread so 2*leafWidth = spreadWidth (1:1); single leaf spans full width so 2*leafWidth = 2*sheetWidth.
    const edgeTravel = dual ? currentVisual : currentVisual * 0.5;
    const p = Math.min(0.96, phaseForOuterTravel(edgeTravel));
    bendSheet(sheet, p);
  };
  return {
    move(progress: number, nextClientY?: number) {
      pending = progress;
      if (nextClientY !== undefined) pendingY = nextClientY;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    release(complete: boolean, velocity = 0) {
      cancelAnimationFrame(frame);
      if (!stage.isConnected) return false;
      paint();
      sheet.releaseVelocity = Math.max(0, velocity);
      if (!complete) {
        stage.dataset.playing = 'true';
        const from = sheet.currentPhase;
        if (from <= 0.005) {
          stage.remove();
          return false;
        }
        const duration = 95 + from * 195;
        let start: number | undefined;
        const step = (now: number) => {
          if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
          start ??= now;
          const t = Math.min(1, (now - start) / duration);
          if (t >= 1) {
            stage.remove();
            return;
          }
          const eased = 1 - Math.pow(1 - t, 2.5);
          bendSheet(sheet, from * (1 - eased));
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
        return false;
      }
      return true;
    },
    progress() {
      return currentVisual;
    },
  };
}

export function beginPaperDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  options: {
    style: 'curl' | 'slide';
    dual: boolean;
    mobile: boolean;
    clientY: number;
    pageStep?: number;
    chapterHint?: PaperChapterHint;
  },
): PaperDragController | undefined {
  if (options.style === 'slide') {
    return beginPaperSlideDrag(host, sheetEl, viewport, dir, options.pageStep, options.chapterHint);
  }
  if (options.mobile && !options.dual && (options.pageStep !== undefined || options.chapterHint)) {
    return beginMobilePaperDrag(host, sheetEl, viewport, dir, options.clientY, options.pageStep, options.chapterHint);
  }
  return beginDesktopCurlDrag(host, sheetEl, viewport, dir, options.dual, options.clientY, options.pageStep, options.chapterHint);
}

export function cancelPaperSlide(sheetEl: HTMLElement | null) {
  const live = sheetEl?.querySelector<HTMLElement>('[data-paper-live]');
  if (!live) return;
  const active = liveSlideAnimations.get(live);
  if (active) {
    active.cancel();
    liveSlideAnimations.delete(live);
  }
}

export function beginPaperSlide(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
) {
  cancelPaperSlide(sheetEl);
  host.replaceChildren();
  const bounds = sheetEl.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const now = performance.now();
  if (now < (fastTurnUntil.get(host) ?? 0)) return;
  fastTurnUntil.set(host, now + 90);
  const { layout: outgoing } = fullPageFace(sheetEl, viewport, true);
  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  stage.append(outgoing);
  host.replaceChildren(stage);
}

export function beginPaperTurn(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  dual: boolean,
  clientY?: number,
  mobile = false,
) {
  cancelPaperSlide(sheetEl);
  const current = host.firstElementChild as HTMLElement | null;
  const now = performance.now();
  if (mobile && !dual) {
    current?.remove();
    if (now < (fastTurnUntil.get(host) ?? 0)) return;
    fastTurnUntil.set(host, now + 80);
    beginMobilePaperTurn(host, sheetEl, viewport, dir, clientY);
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
  createCurlStage(host, sheetEl, viewport, dir, dual, clientY);
}

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, value));
}

function bendSheet(sheet: Sheet, phase: number) {
  sheet.currentPhase = phase;
  const { bands, width, height, maxSweep, next, corner, cornerStrength } = sheet;
  const direction = next ? 1 : -1;
  const vertical = corner === 'bottom' ? 1 : -1;
  const hinge = next ? 0 : width;
  const cornerY = corner === 'bottom' ? height : 0;

  // An oblique cylinder first touches only the chosen corner. Its axis
  // straightens as it reaches the binding, which stays pinned as the leaf lands.
  const straighten = clampUnit((phase - 0.24) / 0.31);
  const sweep = Math.min(maxSweep, height * 0.82) * cornerStrength * (1 - straighten * straighten * (3 - 2 * straighten));
  const tilt = vertical * sweep / height;
  const nx = 1 / Math.hypot(1, tilt);
  const span = width * (0.24 + 0.52 * Math.sin(Math.PI * phase));
  const crease = (1 - phase) * width - phase * span;
  const radius = span * nx / Math.PI;
  const isDarkPaper = sheet.isDarkPaper;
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
    const dy = tilt * nx * shift - vertical * depth * 0.2;
    const shadowX = hinge + direction * u + dx + direction * 0.27 * depth;
    const shadowY = cornerY + tilt * nx * shift + vertical * 0.06 * depth;
    const normal = point.angle;
    const diffuse = (isDarkPaper ? 0.32 : 0.23) * Math.sin(normal) ** 2;
    const glint = (isDarkPaper ? 0.11 : 0.24) * Math.exp(-(((normal - 2.19) / 0.31) ** 2)) * Math.sin(normal);
    const light = glint - diffuse;
    const ink = light > 0 ? `rgb(255 255 255 / ${light})` : `rgb(0 0 0 / ${-light})`;
    return { dx, dy, depth, shadowX, shadowY, ink };
  };
  const gradientAngle = Math.atan2(direction, -tilt);
  let inner = edge(0);
  const shadow = sheet.shadow;
  if (shadow && (phase > 0.002 || sheet.shadowHasInk)) {
    const sx = shadow.canvas.width / (2 * width);
    const sy = shadow.canvas.height / height;
    shadow.setTransform(sx, 0, 0, sy, next ? width * sx : 0, 0);
    shadow.clearRect(next ? -width : 0, 0, 2 * width, height);
    sheet.shadowHasInk = false;
  }
  // v runs along each diagonal from the grabbed edge to the far edge.
  // Near the outer corner, that diagonal exits through the side of the page.
  const lengthAt = (u: number) => sweep ? height * Math.min(1, (width - u) / sweep) : height;
  const topShift = direction * tilt * cornerY;
  const bottomShift = direction * tilt * (cornerY - height);
  let peakDepth = 0;
  for (const band of bands) {
    const { el, start, end, offset, clipWidth } = band;
    const outer = edge(end);
    // Displacement is constant along a ruling. Interpolating between two
    // shared rulings gives an affine map, including margins, header, text, illustrations and footer.
    const dx = (outer.dx - inner.dx) / (end - start);
    const dy = (outer.dy - inner.dy) / (end - start);
    const localU = direction * (offset - hinge) - tilt * cornerY - start;
    const a = 1 + direction * dx, b = direction * dy;
    const c = tilt * dx, d = 1 + tilt * dy;
    const transformStr = `matrix(${a.toFixed(4)},${b.toFixed(4)},${c.toFixed(4)},${d.toFixed(4)},${(offset + inner.dx + dx * localU).toFixed(2)},${(inner.dy + dy * localU).toFixed(2)})`;
    if (band.lastTransform !== transformStr) {
      el.style.transform = transformStr;
      band.lastTransform = transformStr;
    }
    const isBack = a * d - b * c < 0;
    if (band.lastBack !== isBack) {
      el.toggleAttribute('data-back', isBack);
      band.lastBack = isBack;
    }

    // Clip in original page coordinates. The first facet also holds the
    // untouched triangular area near the spine. A subpixel bleed seals joins.
    const x = (u: number) => hinge + direction * u - offset;
    const near = x(start - 0.55), far = x(end + 0.55);
    const clippedNear = (shift: number) => start === 0 ? x(0) : near + shift;
    const clipStr = `polygon(${(clippedNear(topShift)).toFixed(1)}px 0,${(far + topShift).toFixed(1)}px 0,${(far + bottomShift).toFixed(1)}px 100%,${(clippedNear(bottomShift)).toFixed(1)}px 100%)`;
    if (band.lastClip !== clipStr) {
      el.style.clipPath = clipStr;
      band.lastClip = clipStr;
    }
    const minU = (next ? offset : width - offset - clipWidth) - sweep;
    const lightStr = `linear-gradient(${gradientAngle.toFixed(3)}rad,${inner.ink} ${((start - minU) * nx).toFixed(1)}px,${outer.ink} ${((end - minU) * nx).toFixed(1)}px)`;
    if (band.lastLight !== lightStr) {
      el.style.setProperty('--plip-face-light', lightStr);
      band.lastLight = lightStr;
    }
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
      sheet.shadowHasInk = true;
    }
    peakDepth = Math.max(peakDepth, outer.depth);
    inner = outer;
  }
  if (shadow) shadow.canvas.style.opacity = String(0.24 * Math.min(1, peakDepth / (width * 0.35)));
}

export function finishPaperTurn(host: HTMLElement, sheetEl: HTMLElement, viewport: HTMLElement) {
  const stage = host.firstElementChild as HTMLElement | null;
  if (!stage || stage.dataset.playing || stage.hasAttribute('data-retiring')) return;
  if (stage.classList.contains('plip-paper-slide')) {
    stage.dataset.playing = 'true';
    const dragSlide = slideSheets.get(stage);
    if (dragSlide) {
      const { outgoing, incoming, dir, width, progress, releaseVelocity } = dragSlide;
      const outSign = dir === 'next' ? -1 : 1;
      const inSign = dir === 'next' ? 1 : -1;
      const remaining = Math.max(0, 1 - progress);
      const speedFactor = 1 / (1 + Math.min(2.2, releaseVelocity * 0.85));
      const duration = Math.round(Math.max(105, (105 + remaining * 185) * speedFactor));
      const timing: KeyframeAnimationOptions = { duration, easing: 'cubic-bezier(0.2, 0.96, 0.32, 1)', fill: 'both' };
      const outAnim = outgoing.animate(
        [
          { transform: `translate3d(${outSign * progress * width}px,0,0)` },
          { transform: `translate3d(${outSign * width}px,0,0)` },
        ],
        timing,
      );
      const inAnim = incoming.animate(
        [
          { transform: `translate3d(${inSign * (1 - progress) * width}px,0,0)` },
          { transform: 'translate3d(0,0,0)' },
        ],
        timing,
      );
      void Promise.allSettled([outAnim.finished, inAnim.finished]).then(() => stage.remove());
      return;
    }
    const dir = (stage.dataset.direction as Direction) ?? 'next';
    const outgoing = stage.firstElementChild as HTMLElement | null;
    const live = sheetEl.querySelector<HTMLElement>('[data-paper-live]');
    if (!outgoing || !live) {
      stage.remove();
      return;
    }
    const timing: KeyframeAnimationOptions = { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' };
    const outX = dir === 'next' ? '-100%' : '100%';
    const inX = dir === 'next' ? '100%' : '-100%';
    const outAnim = outgoing.animate(
      [{ transform: 'translate3d(0,0,0)' }, { transform: `translate3d(${outX},0,0)` }],
      timing,
    );
    const inAnim = live.animate(
      [{ transform: `translate3d(${inX},0,0)` }, { transform: 'translate3d(0,0,0)' }],
      timing,
    );
    liveSlideAnimations.set(live, inAnim);
    const cleanup = () => {
      stage.remove();
      if (liveSlideAnimations.get(live) === inAnim) {
        inAnim.cancel();
        liveSlideAnimations.delete(live);
      }
    };
    void Promise.allSettled([outAnim.finished, inAnim.finished]).then(cleanup);
    return;
  }
  if (stage.classList.contains('plip-mobile-paper-turn')) {
    stage.dataset.playing = 'true';
    finishMobilePaperTurn(stage);
    return;
  }
  const sheet = sheets.get(stage);
  if (!sheet) return;
  stage.dataset.playing = 'true';
  sheet.preview?.remove();
  sheet.preview = undefined;
  const { dual, next, width, spineX } = sheet;
  if (dual && !sheet.backAttached) {
    // Align the mirrored back face directly against the book spine hinge.
    const backLeft = next ? spineX - width : spineX;
    const page = pageFaceSlice(sheetEl, viewport, backLeft, width);
    for (const band of sheet.bands) band.el.append(renderFace(page, band.offset, band.clipWidth, true));
    sheet.backAttached = true;
  }
  const fromPhase = sheet.currentPhase;
  const fromDrag = fromPhase > 0.015;
  const speedFactor = fromDrag ? 1 / (1 + Math.min(2.0, sheet.releaseVelocity * 0.75)) : 1;
  const duration = fromDrag
    ? Math.round(Math.max(125, (140 + (1 - fromPhase) * 290) * speedFactor))
    : 430;
  let start: number | undefined;
  const frame = (now: number) => {
    if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
    start ??= now;
    const time = Math.min(1, (now - start) / duration);
    if (time >= 1) {
      stage.remove();
      return;
    }
    const eased = fromDrag
      ? 1 - Math.pow(1 - time, 2.35)
      : time < 0.5
        ? 2 * time * time
        : 1 - Math.pow(-2 * time + 2, 2.4) / 2;
    bendSheet(sheet, fromPhase + (1 - fromPhase) * eased);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** Gentle rubber-band bounce when pulling past the first or last page of the book. */
export function bouncePaperBoundary(sheetEl: HTMLElement | null, dir: Direction) {
  const live = sheetEl?.querySelector<HTMLElement>('[data-paper-live]');
  if (!live || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const shift = dir === 'next' ? -18 : 18;
  live.animate(
    [
      { transform: 'translate3d(0,0,0)' },
      { transform: `translate3d(${shift}px,0,0)`, offset: 0.34 },
      { transform: 'translate3d(0,0,0)' },
    ],
    { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
  );
}
