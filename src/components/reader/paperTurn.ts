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

interface PageFace {
  layout: HTMLElement;
  width: number;
}

// The fold's own clipping limits each band. Let the browser share decoded images
// across those bands instead of redrawing overlapping pixels into separate canvases.
function copyContent(node: Node): Node {
  // A canvas is a live surface: cloneNode() copies its attributes but leaves the
  // copy blank. pdf.js pages are canvases, so they are handed over as images
  // instead — the same thing a comic spread does with its <img> pages.
  if (node instanceof HTMLCanvasElement) {
    const copy = document.createElement('img');
    copy.alt = '';
    copy.setAttribute('aria-hidden', 'true');
    copy.src = canvasBitmap(node);
    return copy;
  }
  if (node instanceof HTMLImageElement) {
    const rect = node.getBoundingClientRect();
    const image = node.cloneNode(false) as HTMLImageElement;
    image.removeAttribute('id');
    image.loading = 'eager';
    if (node.currentSrc && node.hasAttribute('srcset')) {
      image.removeAttribute('srcset');
      image.removeAttribute('sizes');
      image.src = node.currentSrc;
    }
    if (rect.width > 0 && rect.height > 0) {
      Object.assign(image.style, {
        width: `${rect.width}px`, height: `${rect.height}px`, maxWidth: 'none', maxHeight: 'none',
      });
    }
    return image;
  }
  const copy = node.cloneNode(false);
  if (copy instanceof Element) {
    copy.removeAttribute('id');
    for (const attr of Array.from(copy.attributes)) {
      if (attr.name.startsWith('data-')) copy.removeAttribute(attr.name);
    }
  }
  for (const child of node.childNodes) copy.appendChild(copyContent(child));
  return copy;
}

/**
 * Flatten one pdf.js page shell into a plain image.
 *
 * The page is a canvas plus an absolutely positioned text layer, and the paper
 * tint lives in CSS on a wrapper. Rasterizing the shell with a single filter
 * bakes all three into one bitmap, so the folded leaf shows exactly the page
 * the reader is on instead of a blank rectangle.
 */
function pdfPageBitmap(source: HTMLElement, style?: CSSStyleDeclaration): string {
  const bounds = source.getBoundingClientRect();
  const scale = Math.min(2, window.devicePixelRatio || 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bounds.width * scale));
  canvas.height = Math.max(1, Math.round(bounds.height * scale));
  const context = canvas.getContext('2d');
  if (!context) return 'data:,';
  const computed = style ?? getComputedStyle(source);
  context.scale(scale, scale);
  context.fillStyle = computed.backgroundColor || '#ffffff';
  context.fillRect(0, 0, bounds.width, bounds.height);
  for (const child of source.children) {
    if (child instanceof HTMLCanvasElement && child.width > 0 && child.height > 0) {
      const ink = getComputedStyle(child).filter;
      context.filter = ink && ink !== 'none' ? ink : 'none';
      context.drawImage(child, 0, 0, bounds.width, bounds.height);
      context.filter = 'none';
    }
  }
  // The text layer only carries the selectable glyphs and the highlight marks.
  // Copying its text would double the ink, so the printed page alone is enough.
  // JPEG is opaque (paper background is already painted), 10–25x smaller than
  // PNG on Retina canvases, and decodes fast enough for Frame 0 of the turn.
  const url = canvas.toDataURL('image/jpeg', 0.9);
  predecodeBitmap(url);
  return url;
}

const decodedImages = new Map<string, HTMLImageElement>();

function predecodeBitmap(url: string) {
  if (!url || decodedImages.has(url) || typeof Image === 'undefined') return;
  const img = new Image();
  img.decoding = 'sync';
  img.src = url;
  if (decodedImages.size > 16) {
    const oldest = decodedImages.keys().next().value;
    if (oldest) decodedImages.delete(oldest);
  }
  decodedImages.set(url, img);
  void img.decode?.().catch(() => {});
}

const bitmapCache = new WeakMap<HTMLCanvasElement, string>();

function canvasBitmap(source: HTMLCanvasElement) {
  const cached = bitmapCache.get(source);
  if (cached) return cached;
  const bitmap = pdfPageBitmap(source);
  bitmapCache.set(source, bitmap);
  return bitmap;
}

/**
 * Flatten a mounted pdf.js page shell, cached per shell.
 *
 * Encoding a full page to PNG costs several milliseconds, and the turn
 * captures it on pointer-down, so the encode used to land in the middle of
 * the gesture. A shell is created once per page and viewport, and its pixels
 * only change with the paper tint or the size, so the encoded page is kept
 * until one of those moves.
 */
const pdfShellCache = new WeakMap<HTMLElement, { key: string; url: string }>();

function pdfShellBitmap(shell: HTMLElement): string {
  const bounds = shell.getBoundingClientRect();
  const style = getComputedStyle(shell);
  const ink = shell.querySelector('canvas');
  const inkFilter = ink ? getComputedStyle(ink).filter : 'none';
  const key = `${Math.round(bounds.width)}x${Math.round(bounds.height)}|${style.filter}|${style.backgroundColor}|${inkFilter}`;
  const cached = pdfShellCache.get(shell);
  if (cached && cached.key === key) return cached.url;
  const url = pdfPageBitmap(shell, style);
  pdfShellCache.set(shell, { key, url });
  return url;
}

/**
 * Encode a page shell ahead of the turn that will need it.
 *
 * The turn folds the page that is already on screen, so the page that was
 * just presented is the one worth preparing.
 */
export function warmPdfShellBitmap(shell: HTMLElement | null | undefined) {
  if (!shell || !shell.isConnected) return;
  try {
    pdfShellBitmap(shell);
  } catch {
    // A page that is still rendering has nothing to flatten yet.
  }
}

const pdfCanvasCache = new WeakMap<HTMLCanvasElement, { filter: string; url: string }>();

/**
 * Flatten a pdf.js canvas that is not on screen yet.
 *
 * The next spread is rendered ahead of the turn, but it is not mounted, so it
 * has no box to measure. The curl places this bitmap into the slots of the
 * page that is leaving, the same way a comic previews its next images.
 */
export function pdfCanvasBitmap(canvas: HTMLCanvasElement, filter = 'none'): string {
  if (canvas.width <= 0 || canvas.height <= 0) return '';
  const cached = pdfCanvasCache.get(canvas);
  if (cached?.filter === filter) return cached.url;
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const context = copy.getContext('2d');
  if (!context) return '';
  context.filter = filter !== 'none' ? filter : 'none';
  context.drawImage(canvas, 0, 0);
  let url = '';
  try {
    url = copy.toDataURL('image/jpeg', 0.9);
  } catch {
    return '';
  }
  predecodeBitmap(url);
  pdfCanvasCache.set(canvas, { filter, url });
  return url;
}

/**
 * Bitmaps of the incoming PDF pages, set only for the synchronous capture that
 * builds one turn. The pages are not in the document yet, so the curl cannot
 * find them by walking the DOM the way it finds the next columns of an ebook.
 */
let pdfTurnPreview: readonly string[] | undefined;

export function runWithPdfPreview<T>(urls: readonly string[] | undefined, run: () => T): T {
  const previous = pdfTurnPreview;
  pdfTurnPreview = urls;
  try {
    return run();
  } finally {
    pdfTurnPreview = previous;
  }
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

interface ChromeSnapshot {
  source: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ComicImageSnapshot {
  source: string;
  bounds: DOMRect;
  fit: string;
  position: string;
}

interface PageBitmapSnapshot {
  source: string;
  bounds: DOMRect;
}

interface LayoutSnapshot {
  sheetBounds: DOMRect;
  vpBounds: DOMRect;
  columnGap: string;
  track: HTMLElement | null;
  spread: HTMLElement | null;
  comicImages?: ComicImageSnapshot[];
  comicPreview?: ComicImageSnapshot[];
  /**
   * A mounted pdf.js page shell, flattened to a bitmap. The reader cannot be
   * cloned as markup: the page is a canvas the DOM clone would leave blank.
   */
  pdfPages?: PageBitmapSnapshot[];
  /** Incoming PDF pages, already placed on the slots of the page that is leaving. */
  pdfPreview?: PageBitmapSnapshot[];
  chrome: ChromeSnapshot[];
}

const comicSpreadSelector = '[data-image-active-spread][data-comic-paper-spread]';
const pdfPageSelector = '.plip-pdf-page-shell';

function capturePdfPages(viewport: HTMLElement): PageBitmapSnapshot[] | undefined {
  const shells = viewport.querySelectorAll<HTMLElement>(pdfPageSelector);
  if (shells.length === 0) return undefined;
  const pages: PageBitmapSnapshot[] = [];
  for (const shell of shells) {
    const bounds = shell.getBoundingClientRect();
    if (!bounds.width || !bounds.height) continue;
    pages.push({ source: pdfShellBitmap(shell), bounds });
  }
  return pages.length ? pages : undefined;
}

function capturePdfPreview(viewport: HTMLElement, urls: readonly string[]): PageBitmapSnapshot[] | undefined {
  const slots = Array.from(viewport.querySelectorAll<HTMLElement>(pdfPageSelector), shell => shell.getBoundingClientRect())
    .filter(bounds => bounds.width > 0 && bounds.height > 0)
    .sort((a, b) => a.left - b.left);
  if (!slots.length) return undefined;
  const pages: PageBitmapSnapshot[] = [];
  for (let index = 0; index < Math.min(urls.length, slots.length); index++) {
    if (!urls[index]) continue;
    pages.push({ source: urls[index], bounds: slots[index] });
  }
  return pages.length ? pages : undefined;
}

function captureComicPreview(spread: HTMLElement, sources: readonly string[]) {
  const bounds = spread.getBoundingClientRect();
  const slots = Array.from(spread.children, slot => slot.getBoundingClientRect())
    .sort((a, b) => a.left - b.left);
  const gap = Number.parseFloat(getComputedStyle(spread).columnGap) || 0;
  const width = sources.length === 2 ? (bounds.width - gap) / 2 : bounds.width;
  return sources.map((source, index): ComicImageSnapshot => ({
    source,
    bounds: slots.length === sources.length
      ? slots[index]
      : new DOMRect(bounds.left + index * (width + gap), bounds.top, width, bounds.height),
    fit: 'contain',
    position: sources.length === 1 ? 'center' : index === 0 ? 'right center' : 'left center',
  }));
}

function captureLayoutSnapshot(sheet: HTMLElement, viewport: HTMLElement, previewSources?: readonly string[]): LayoutSnapshot {
  const sheetBounds = sheet.getBoundingClientRect();
  const vpBounds = viewport.getBoundingClientRect();
  const live = sheet.querySelector<HTMLElement>('[data-paper-live]') ?? sheet;
  const chrome: ChromeSnapshot[] = [];
  for (const el of live.querySelectorAll<HTMLElement>('[data-paper-chrome]')) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    chrome.push({ source: el, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  const pdfPages = capturePdfPages(viewport);
  const pdfPreview = pdfPages && pdfTurnPreview?.length ? capturePdfPreview(viewport, pdfTurnPreview) : undefined;
  const spread = pdfPages ? null : viewport.querySelector<HTMLElement>('[data-image-active-spread]');
  const track = spread ? null : viewport.querySelector<HTMLElement>('.plip-dual-track');
  const columnGap = track ? getComputedStyle(track).columnGap : '0px';
  let comicImages: ComicImageSnapshot[] | undefined;
  let comicPreview: ComicImageSnapshot[] | undefined;
  if (spread && (spread.matches(comicSpreadSelector) || previewSources?.length)) {
    const captured: ComicImageSnapshot[] = [];
    // A spread contains at most two mounted pages. Capture only the pixels
    // already available in those slots and let the browser share their decode.
    for (const image of spread.querySelectorAll('img')) {
      if (!image.complete || !image.naturalWidth || !image.currentSrc) continue;
      const bounds = image.getBoundingClientRect();
      if (!bounds.width || !bounds.height) continue;
      const { objectFit, objectPosition } = getComputedStyle(image);
      captured.push({ source: image.currentSrc, bounds, fit: objectFit, position: objectPosition });
    }
    if (captured.length > 0 || spread.matches(comicSpreadSelector)) {
      comicImages = captured;
    }
    if (previewSources?.length) comicPreview = captureComicPreview(spread, previewSources);
  }
  return { sheetBounds, vpBounds, columnGap, track, spread, pdfPages, pdfPreview, comicImages, comicPreview, chrome };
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
  offset = 0,
  snapshot?: LayoutSnapshot,
  previewComic = false,
) {
  const snap = snapshot ?? captureLayoutSnapshot(sheet, viewport);
  const { sheetBounds, vpBounds } = snap;
  const face = layer('plip-paper-face');
  const page: PageFace = { layout: face, width: faceWidth };

  appendPaperChrome(face, snap, faceLeft);

  const clipLeft = Math.max(vpBounds.left, faceLeft);
  const clipRight = Math.min(vpBounds.right, faceLeft + faceWidth);
  if (clipRight <= clipLeft) return page;

  const queryLeft = clipLeft + offset;
  const queryRight = clipRight + offset;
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

  const pdfPages = previewComic && snap.pdfPreview?.length ? snap.pdfPreview : snap.pdfPages;
  if (pdfPages) {
    for (const { source, bounds } of pdfPages) {
      if (!intersects(bounds)) continue;
      const image = document.createElement('img');
      image.alt = '';
      image.decoding = 'sync';
      image.loading = 'eager';
      image.src = source;
      Object.assign(image.style, {
        position: 'absolute',
        left: `${bounds.left - queryLeft}px`, top: `${bounds.top - vpBounds.top}px`,
        width: `${bounds.width}px`, height: `${bounds.height}px`, maxWidth: 'none', maxHeight: 'none',
      });
      contentLayer.append(image);
    }
    face.append(contentLayer);
    return page;
  }

  const comicImages = previewComic ? snap.comicPreview : snap.comicImages;
  if (comicImages) {
    for (const { source, bounds, fit, position } of comicImages) {
      if (!intersects(bounds)) continue;
      const image = document.createElement('img');
      image.alt = '';
      image.src = source;
      Object.assign(image.style, {
        position: 'absolute',
        left: `${bounds.left - queryLeft}px`, top: `${bounds.top - vpBounds.top}px`,
        width: `${bounds.width}px`, height: `${bounds.height}px`, maxWidth: 'none', maxHeight: 'none',
        objectFit: fit, objectPosition: position,
      });
      contentLayer.append(image);
    }
    face.append(contentLayer);
    return page;
  }

  const spread = snap.spread;
  if (spread) {
    const grid = layer('plip-image-spread');
    grid.style.cssText = spread.style.cssText;
    Object.assign(grid.style, { visibility: 'visible', left: `${vpBounds.left - queryLeft}px`, width: `${vpBounds.width}px` });
    for (const figure of spread.children) {
      grid.append(intersects(figure.getBoundingClientRect()) ? copyContent(figure) : document.createElement('div'));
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
    const copy = copyContent(block) as HTMLElement;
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
  offset = 0,
  snapshot?: LayoutSnapshot,
  previewComic = false,
) {
  const snap = snapshot ?? captureLayoutSnapshot(sheet, viewport);
  return pageFaceSlice(sheet, viewport, snap.sheetBounds.left, snap.sheetBounds.width, offset, snap, previewComic);
}

function renderFace(page: PageFace, offset = 0, back = false) {
  const face = page.layout.cloneNode(true) as HTMLElement;
  face.style.width = `${page.width}px`;
  face.style.left = `${-offset}px`;
  if (back) face.classList.add('plip-paper-back');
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
  lastTilt?: number;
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
  comicPreview?: readonly string[],
) {
  const snap = captureLayoutSnapshot(sheetEl, viewport, comicPreview);
  const { top, width, height } = snap.sheetBounds;
  if (!width || !height) return;
  const { layout: face } = fullPageFace(sheetEl, viewport, 0, snap);
  const stage = layer('plip-mobile-paper-turn');
  if (snap.pdfPages) stage.setAttribute('data-pdf-turn', '');
  stage.toggleAttribute('data-comic-preview', Boolean(snap.comicPreview));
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
  if (pageStep !== undefined || snap.comicPreview || snap.pdfPreview) {
    const offset = dir === 'next' ? pageStep ?? 0 : -(pageStep ?? 0);
    sheet.preview = fullPageFace(sheetEl, viewport, offset, snap, Boolean(snap.comicPreview || snap.pdfPreview)).layout;
    stage.append(sheet.preview);
  } else if (chapterHint || snap.pdfPages) {
    sheet.preview = createChapterHintFace(chapterHint);
    stage.append(sheet.preview);
  }
  stage.append(mask, fold);
  mobileSheets.set(stage, sheet);
  setPaperHost(host, stage);
  if (snap.pdfPages) holdPdfSpread(stage, sheetEl);
  return stage;
}

function finishMobilePaperTurn(stage: HTMLElement, complete = true) {
  const sheet = mobileSheets.get(stage);
  if (!sheet) return;
  stage.dataset.playing = 'true';
  const { mask, face, fold, extent, distance, preview } = sheet;
  if (complete && stage.hasAttribute('data-pdf-turn')) {
    stage.setAttribute('data-pdf-landed', '');
    releasePdfHold(stage);
  }
  if (complete && !stage.hasAttribute('data-comic-preview')) preview?.remove();
  const end = complete ? -extent : extent;
  const distances = [distance, end];
  const remaining = Math.abs(distance - end) / (2 * extent);
  const duration = complete ? 140 + remaining * 145 : 90 + remaining * 90;
  const timing: KeyframeAnimationOptions = { duration, easing: 'cubic-bezier(.23,.68,.3,1)', fill: 'both' };
  const crease = distances.map(distance => ({ transform: mobileCrease(sheet, distance) }));
  const sweep = mask.animate(crease, timing);
  face.animate(distances.map(distance => ({ transform: mobileFace(sheet, distance) })), timing);
  fold.animate(crease, timing);
  const opacity = Number(fold.style.opacity);
  fold.animate(complete && distance === extent
    ? [{ opacity: 0 }, { opacity: 0.8, offset: 0.24 }, { opacity: 0.45, offset: 0.76 }, { opacity: 0 }]
    : [{ opacity }, { opacity: 0 }], timing);
  void sweep.finished.then(() => discardStage(stage), () => discardStage(stage));
  if (stage.hasAttribute('data-pdf-turn')) {
    window.setTimeout(() => {
      if (stage.isConnected) discardStage(stage);
    }, duration + 160);
  }
}

function clearInterruptibleStage(host: HTMLElement): boolean {
  const current = host.firstElementChild as HTMLElement | null;
  if (!current) return true;
  if (current.hasAttribute('data-retiring') || current.dataset.playing === 'true') {
    setPaperHost(host);
    return true;
  }
  return false;
}

function beginMobilePaperDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  clientY: number,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
  comicPreview?: readonly string[],
): PaperDragController | undefined {
  if (!clearInterruptibleStage(host)) return;
  const stage = beginMobilePaperTurn(host, sheetEl, viewport, dir, clientY, pageStep, chapterHint, comicPreview);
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
  comicPreview?: readonly string[],
): PaperDragController | undefined {
  cancelPaperSlide(sheetEl);
  if (!clearInterruptibleStage(host)) return;
  const snap = captureLayoutSnapshot(sheetEl, viewport, comicPreview);
  const bounds = snap.sheetBounds;
  if (!bounds.width || !bounds.height) return;
  const width = bounds.width;
  const offset = dir === 'next' ? pageStep ?? 0 : -(pageStep ?? 0);
  const incoming = pageStep !== undefined || snap.comicPreview || snap.pdfPreview
    ? fullPageFace(sheetEl, viewport, offset, snap, Boolean(snap.comicPreview || snap.pdfPreview)).layout
    : createChapterHintFace(chapterHint);
  const outgoing = fullPageFace(sheetEl, viewport, 0, snap).layout;
  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  const outSign = dir === 'next' ? -1 : 1;
  const inSign = dir === 'next' ? 1 : -1;
  incoming.style.transform = `translate3d(${inSign * width}px,0,0)`;
  outgoing.style.transform = 'translate3d(0,0,0)';
  stage.append(incoming, outgoing);
  const slide: SlideSheet = { outgoing, incoming, dir, width, progress: 0, releaseVelocity: 0 };
  slideSheets.set(stage, slide);
  setPaperHost(host, stage);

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
        void Promise.allSettled([a1.finished, a2.finished]).then(() => discardStage(stage));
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
  comicPreview?: readonly string[],
) {
  const snap = captureLayoutSnapshot(sheetEl, viewport, comicPreview);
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
  // The real spread is hidden for the length of this curl. A PDF turn mounts
  // the next pages immediately, and they are often a different height, so
  // leaving them visible puts a second spread under the snapshot.
  if (snap.pdfPages) stage.setAttribute('data-pdf-turn', '');
  stage.toggleAttribute('data-comic-preview', Boolean(snap.comicPreview));
  const showIncoming = Boolean(snap.comicPreview || snap.pdfPreview);

  let preview: HTMLElement | undefined;
  const signedStep = pageStep !== undefined ? (next ? pageStep : -pageStep) : undefined;
  if (signedStep !== undefined || showIncoming) {
    if (dual) {
      const previewLeft = next ? spineX : bounds.left;
      preview = pageFaceSlice(sheetEl, viewport, previewLeft, width, signedStep ?? 0, snap, showIncoming).layout;
      preview.style.left = `${previewLeft - bounds.left}px`;
      preview.style.width = `${width}px`;
    } else {
      preview = fullPageFace(sheetEl, viewport, signedStep ?? 0, snap, showIncoming).layout;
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
    const stationary = renderFace(pageFaceSlice(sheetEl, viewport, stationaryLeft, stationaryWidth, 0, snap));
    stationary.style.left = `${stationaryLeft - bounds.left}px`;
    stationary.style.width = `${stationaryWidth}px`;
    stationary.classList.add('plip-paper-stationary');
    stage.append(stationary);
    leaf.style.left = `${next ? leftWidth : 0}px`;
    leaf.style.width = `${width}px`;
  }

  const frontLeft = dual ? (next ? spineX : bounds.left) : bounds.left;
  const front = pageFaceSlice(sheetEl, viewport, frontLeft, width, 0, snap);
  const backPage = dual && (signedStep !== undefined || showIncoming)
    ? pageFaceSlice(sheetEl, viewport, next ? spineX - width : spineX, width, signedStep ?? 0, snap, showIncoming)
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
    el.append(renderFace(front, offset));
    if (backPage) {
      el.append(renderFace(backPage, offset, true));
    } else if (!dual) {
      // Real book paper shows a faint reverse ink bleed-through on the back of a single leaf.
      const bleed = renderFace(front, offset, true);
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
  setPaperHost(host, stage);
  if (snap.pdfPages) holdPdfSpread(stage, sheetEl);
  return { stage, sheet };
}

// The live PDF spread is hidden while its curl is up. Counted because a fast
// second turn can take over before the first stage has finished leaving.
const pdfTurnHolds = new WeakMap<HTMLElement, HTMLElement>();
const pdfHoldCounts = new WeakMap<HTMLElement, number>();

function holdPdfSpread(stage: HTMLElement, sheetEl: HTMLElement) {
  const live = sheetEl.querySelector<HTMLElement>('[data-paper-live]');
  if (!live) return;
  pdfHoldCounts.set(live, (pdfHoldCounts.get(live) ?? 0) + 1);
  // Opacity hides a taller page that is already mounted underneath. Visibility
  // would make WebKit throw away the canvas, so the page repaints when the
  // curl is taken off.
  live.classList.add('plip-pdf-turn-hold');
  pdfTurnHolds.set(stage, live);
}

function releasePdfHold(stage: HTMLElement) {
  const live = pdfTurnHolds.get(stage);
  if (!live) return;
  pdfTurnHolds.delete(stage);
  const left = (pdfHoldCounts.get(live) ?? 1) - 1;
  if (left > 0) {
    pdfHoldCounts.set(live, left);
    return;
  }
  pdfHoldCounts.delete(live);
  live.classList.remove('plip-pdf-turn-hold');
}

function discardStage(stage: HTMLElement) {
  releasePdfHold(stage);
  stage.remove();
}

function setPaperHost(host: HTMLElement, stage?: HTMLElement) {
  for (const child of host.children) {
    if (child instanceof HTMLElement) releasePdfHold(child);
  }
  if (stage) host.replaceChildren(stage);
  else host.replaceChildren();
}

/** Drop a curl that is covering the live PDF spread, and show that spread again. */
export function clearPaperTurnHost(host: HTMLElement | null) {
  if (host) setPaperHost(host);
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
  comicPreview?: readonly string[],
): PaperDragController | undefined {
  cancelPaperSlide(sheetEl);
  if (!clearInterruptibleStage(host)) return;
  const created = createCurlStage(host, sheetEl, viewport, dir, dual, clientY, pageStep, true, chapterHint, comicPreview);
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
          discardStage(stage);
          return false;
        }
        const duration = 95 + from * 195;
        let start: number | undefined;
        const step = (now: number) => {
          if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
          start ??= now;
          const t = Math.min(1, (now - start) / duration);
          if (t >= 1) {
            discardStage(stage);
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
    /** Already prefetched pages in physical left-to-right display order. */
    comicPreview?: readonly string[];
  },
): PaperDragController | undefined {
  const { comicPreview, pageStep, chapterHint } = options;
  // The comic viewport only mounts the current spread. Until the adjacent
  // pages are prefetched, let the gesture complete as a normal turn.
  if (viewport.querySelector(comicSpreadSelector) &&
    (!comicPreview?.length || comicPreview.length > 2 || !comicPreview.every(Boolean))) return;
  if (options.style === 'slide') {
    return beginPaperSlideDrag(host, sheetEl, viewport, dir, pageStep, chapterHint, comicPreview);
  }
  const hasPdf = Boolean(pdfTurnPreview?.length || viewport.querySelector(pdfPageSelector));
  if (options.mobile && !options.dual && (pageStep !== undefined || chapterHint || comicPreview || hasPdf)) {
    return beginMobilePaperDrag(host, sheetEl, viewport, dir, options.clientY, pageStep, chapterHint, comicPreview);
  }
  return beginDesktopCurlDrag(host, sheetEl, viewport, dir, options.dual, options.clientY, pageStep, chapterHint, comicPreview);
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
  setPaperHost(host);
  const bounds = sheetEl.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const now = performance.now();
  if (now < (fastTurnUntil.get(host) ?? 0)) return;
  fastTurnUntil.set(host, now + 90);
  const { layout: outgoing } = fullPageFace(sheetEl, viewport);
  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  stage.append(outgoing);
  setPaperHost(host, stage);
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
    if (current) discardStage(current);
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
      fade.onfinish = () => discardStage(current);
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
  const cylinderAt = (u: number) => {
    const angle = Math.PI * clampUnit((u - crease) / span);
    // Integrate the tangent around the cylinder, continuing flat on its back.
    const sine = Math.sin(angle);
    const shift = radius * (sine - angle) - 2 * nx * Math.max(0, u - crease - span);
    return { angle, sine, shift, depth: radius * (1 - Math.cos(angle)) };
  };
  const root = cylinderAt(0);
  const edge = (u: number) => {
    const point = cylinderAt(u);
    const shift = point.shift - root.shift;
    const depth = point.depth - root.depth;
    const dx = direction * nx * shift;
    const dy = tilt * nx * shift - vertical * depth * 0.2;
    const shadowX = hinge + direction * u + dx + direction * 0.27 * depth;
    const shadowY = cornerY + tilt * nx * shift + vertical * 0.06 * depth;
    const light = point.angle > 0 && point.angle < Math.PI
      ? (isDarkPaper ? 0.11 : 0.24) * Math.exp(-(((point.angle - 2.19) / 0.31) ** 2)) * point.sine
        - (isDarkPaper ? 0.32 : 0.23) * point.sine ** 2
      : 0;
    const ink = light === 0 ? 'transparent'
      : light > 0 ? `rgb(255 255 255 / ${light.toFixed(4)})` : `rgb(0 0 0 / ${(-light).toFixed(4)})`;
    return { dx, dy, depth, shadowX, shadowY, ink };
  };
  const gradientAngle = Math.atan2(direction, -tilt).toFixed(3);
  const clipChanged = sheet.lastTilt !== tilt;
  sheet.lastTilt = tilt;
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
    if (clipChanged) {
      const x = (u: number) => hinge + direction * u - offset;
      const near = x(start - 0.55), far = x(end + 0.55);
      const clippedNear = (shift: number) => start === 0 ? x(0) : near + shift;
      const clipStr = `polygon(${(clippedNear(topShift)).toFixed(1)}px 0,${(far + topShift).toFixed(1)}px 0,${(far + bottomShift).toFixed(1)}px 100%,${(clippedNear(bottomShift)).toFixed(1)}px 100%)`;
      if (band.lastClip !== clipStr) {
        el.style.clipPath = clipStr;
        band.lastClip = clipStr;
      }
    }
    const minU = (next ? offset : width - offset - clipWidth) - sweep;
    const lightStr = inner.ink === 'transparent' && outer.ink === 'transparent' ? 'none'
      : `linear-gradient(${gradientAngle}rad,${inner.ink} ${((start - minU) * nx).toFixed(1)}px,${outer.ink} ${((end - minU) * nx).toFixed(1)}px)`;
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
      void Promise.allSettled([outAnim.finished, inAnim.finished]).then(() => discardStage(stage));
      return;
    }
    const dir = (stage.dataset.direction as Direction) ?? 'next';
    const outgoing = stage.firstElementChild as HTMLElement | null;
    const live = sheetEl.querySelector<HTMLElement>('[data-paper-live]');
    if (!outgoing || !live) {
      discardStage(stage);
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
      discardStage(stage);
      if (liveSlideAnimations.get(live) === inAnim) {
        inAnim.cancel();
        liveSlideAnimations.delete(live);
      }
    };
    void Promise.allSettled([outAnim.finished, inAnim.finished]).then(cleanup);
    return;
  }
  if (stage.classList.contains('plip-mobile-paper-turn')) {
    finishMobilePaperTurn(stage);
    return;
  }
  const sheet = sheets.get(stage);
  if (!sheet) return;
  stage.dataset.playing = 'true';
  const isPdfTurn = stage.hasAttribute('data-pdf-turn');
  const hasPdfPreview = isPdfTurn && Boolean(sheet.preview);
  // Keep the preview under the leaf when we have one; if the incoming page was
  // not warmed ahead of time, release the hold now so the curling leaf reveals
  // the real freshly-mounted PDF page underneath instead of blank paper.
  if (!stage.hasAttribute('data-comic-preview') && !hasPdfPreview) {
    sheet.preview?.remove();
    if (isPdfTurn) {
      stage.setAttribute('data-pdf-landed', '');
      releasePdfHold(stage);
    }
  }
  sheet.preview = undefined;
  const { dual, next, width, spineX } = sheet;
  if (dual && !sheet.backAttached) {
    // Align the mirrored back face directly against the book spine hinge.
    const backLeft = next ? spineX - width : spineX;
    const page = pageFaceSlice(sheetEl, viewport, backLeft, width);
    for (const band of sheet.bands) band.el.append(renderFace(page, band.offset, true));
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
    stage.dataset.curlTick = String(now);
    const time = Math.min(1, (now - start) / duration);
    // The curl's last frame is still the spread it left. Fading that picture
    // away while the real pages are already underneath means the turn ends on
    // those pages, instead of swapping in a new picture once the motion stops.
    if (isPdfTurn) {
      // Let the full 3D page curl complete across the sheet before smoothly
      // handing off onto the live PDF canvas underneath.
      const fade = time <= 0.86 ? 0 : Math.min(1, (time - 0.86) / 0.14);
      if (fade > 0) {
        stage.setAttribute('data-pdf-landed', '');
        releasePdfHold(stage);
        stage.style.opacity = String(1 - fade);
      }
    }
    if (time >= 1) {
      // Seat the leaf flat for one painted frame before dropping it. Removing
      // it while it is still a hair off the page is the tug on the side it
      // landed on. A PDF turn has already faded onto the real pages.
      if (!stage.hasAttribute('data-pdf-turn')) bendSheet(sheet, 1);
      discardStage(stage);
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
  if (stage.hasAttribute('data-pdf-turn')) {
    window.setTimeout(() => {
      if (stage.isConnected) discardStage(stage);
    }, duration + 160);
  }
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
