import { computeSettleDuration, dampedRubberBand } from '../../lib/gesturePhysics';
import { isMotionReduced } from '../../lib/eink';
import { triggerHaptic } from '../../lib/native/haptics';
import {
  SINGLE_PAGE_EXIT_PHASE,
  appleTapCurlEase,
  computeCriticalSpringDurationMs,
  curlCylinderSpan,
  evaluateCriticalSpring,
  phaseForCurlDragTravel,
  sampleCriticalSpringValues,
} from './paperSpring';

export type PageCorner = 'top' | 'bottom';
export interface PaperChapterHint {
  label: string;
  title: string;
}
type Direction = 'next' | 'prev';

const SLIDE_PARALLAX = 0.16;
const SLIDE_SPRING_SAMPLES = 32;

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

function stripCloneAttributes(root: Element) {
  root.removeAttribute('id');
  const attrs = root.attributes;
  for (let i = attrs.length - 1; i >= 0; i -= 1) {
    if (attrs[i].name.startsWith('data-')) root.removeAttribute(attrs[i].name);
  }
  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    stripCloneAttributes(child);
  }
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
  if (node instanceof Element) {
    // Fast-path: pure text / study <ruby> paragraphs contain no <img> or <canvas>,
    // so native C++ deep clone + element-only attribute stripping avoids per-node JS recursion.
    if (!node.querySelector('img, canvas')) {
      const copy = node.cloneNode(true) as Element;
      stripCloneAttributes(copy);
      return copy;
    }
    const copy = node.cloneNode(false) as Element;
    copy.removeAttribute('id');
    const attrs = copy.attributes;
    for (let i = attrs.length - 1; i >= 0; i -= 1) {
      if (attrs[i].name.startsWith('data-')) copy.removeAttribute(attrs[i].name);
    }
    for (const child of node.childNodes) copy.append(copyContent(child));
    return copy;
  }
  return node.cloneNode(true);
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

export function warmPdfShellBitmap(shell: HTMLElement | null | undefined) {
  if (!shell || !shell.isConnected) return;
  try {
    pdfShellBitmap(shell);
  } catch {
    // A page that is still rendering has nothing to flatten yet.
  }
}

const pdfCanvasCache = new WeakMap<HTMLCanvasElement, { filter: string; url: string }>();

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
  stripCloneAttributes(node);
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
  pdfPages?: PageBitmapSnapshot[];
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

function detectDarkPaper(sheetEl: HTMLElement): boolean {
  return document.documentElement.dataset.paper === 'dark' ||
    Boolean(sheetEl.closest('[data-paper="dark"]'));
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
  backMounted: boolean;
}

interface Sheet {
  bands: Band[];
  shadow: CanvasRenderingContext2D | null;
  shadowHasInk: boolean;
  lastShadowOpacity?: string;
  isDarkPaper: boolean;
  width: number;
  height: number;
  top: number;
  maxSweep: number;
  dual: boolean;
  /** Physical hinge side: true = left hinge (curl right→left as phase increases), false = right hinge. */
  next: boolean;
  /** True when turning backward in single-page mode (unrolling previous page back onto screen). */
  unroll: boolean;
  /** Phase value at which the leaf has fully cleared the viewport (1 for dual spread, SINGLE_PAGE_EXIT_PHASE for single page). */
  exitPhase: number;
  corner: PageCorner;
  cornerStrength: number;
  spineX: number;
  currentPhase: number;
  /** Smoothed instantaneous velocity in phase-units per second (signed in phase space). */
  phaseVelocity: number;
  /** External release velocity fallback (px/ms, always >= 0). */
  releaseVelocity: number;
  preview?: HTMLElement;
  backFace: { page: PageFace; bleed: boolean } | null;
  needsLiveFrontRefresh?: boolean;
  lastTilt?: number;
}

interface PendingUnrollTurn {
  dir: Direction;
  clientY?: number;
  rtl: boolean;
  isPdf: boolean;
}

interface SlideSheet {
  topLayer: HTMLElement;
  bottomLayer: HTMLElement;
  scrim: HTMLElement;
  shadow: HTMLElement;
  dir: Direction;
  width: number;
  maxScrim: number;
  progress: number;
  /** Signed velocity in normalized progress units per second. */
  progressVelocity: number;
  releaseVelocity: number;
}

interface PendingTapSlide {
  outgoing: HTMLElement;
  dir: Direction;
  width: number;
  isDarkPaper: boolean;
  isPdf: boolean;
}

const sheets = new WeakMap<HTMLElement, Sheet>();
const pendingUnrolls = new WeakMap<HTMLElement, PendingUnrollTurn>();
const slideSheets = new WeakMap<HTMLElement, SlideSheet>();
const pendingTapSlides = new WeakMap<HTMLElement, PendingTapSlide>();
const fastTurnUntil = new WeakMap<HTMLElement, number>();
const liveSlideAnimations = new WeakMap<HTMLElement, Animation>();

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, value));
}

function slideShadowOpacity(p: number, isDarkPaper: boolean): number {
  const bell = Math.sin(Math.PI * clampUnit(p));
  return (isDarkPaper ? 0.92 : 0.78) * Math.pow(bell, 0.55);
}

function slideLayerTransforms(dir: Direction, p: number, width: number) {
  const clamped = clampUnit(p);
  if (dir === 'next') {
    return {
      topX: -clamped * width,
      bottomX: (1 - clamped) * width * SLIDE_PARALLAX,
      scrimRatio: 1 - clamped,
    };
  }
  return {
    topX: -(1 - clamped) * width,
    bottomX: clamped * width * SLIDE_PARALLAX,
    scrimRatio: clamped,
  };
}

function createSlideTopLayer(face: HTMLElement, isDarkPaper: boolean) {
  const wrapper = layer('plip-paper-slide-layer plip-paper-slide-top');
  const shadow = layer('plip-paper-slide-shadow');
  if (isDarkPaper) shadow.dataset.dark = 'true';
  wrapper.append(face, shadow);
  return { wrapper, shadow };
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

function animateStackedSlideSpring(
  stage: HTMLElement,
  params: {
    topLayer: HTMLElement;
    bottomLayer: HTMLElement;
    scrim: HTMLElement;
    shadow: HTMLElement;
    dir: Direction;
    width: number;
    maxScrim: number;
    isDarkPaper: boolean;
    from: number;
    to: number;
    velocityPerSec: number;
    responseSec: number;
    minMs: number;
    maxMs: number;
    liveElement?: HTMLElement;
  },
) {
  const config = {
    from: params.from,
    to: params.to,
    velocityPerSec: params.velocityPerSec,
    responseSec: params.responseSec,
  };
  const duration = computeCriticalSpringDurationMs(config, {
    epsilon: 0.0014,
    minMs: params.minMs,
    maxMs: params.maxMs,
  });
  const samples = sampleCriticalSpringValues(config, duration, SLIDE_SPRING_SAMPLES, { min: 0, max: 1 });
  const topFrames: Keyframe[] = [];
  const bottomFrames: Keyframe[] = [];
  const scrimFrames: Keyframe[] = [];
  const shadowFrames: Keyframe[] = [];
  for (const p of samples) {
    const { topX, bottomX, scrimRatio } = slideLayerTransforms(params.dir, p, params.width);
    topFrames.push({ transform: `translate3d(${topX.toFixed(2)}px,0,0)` });
    bottomFrames.push({ transform: `translate3d(${bottomX.toFixed(2)}px,0,0)` });
    scrimFrames.push({ opacity: (scrimRatio * params.maxScrim).toFixed(4) });
    shadowFrames.push({ opacity: slideShadowOpacity(p, params.isDarkPaper).toFixed(4) });
  }
  const timing: KeyframeAnimationOptions = { duration, easing: 'linear', fill: 'both' };
  const aTop = params.topLayer.animate(topFrames, timing);
  const aBottom = params.bottomLayer.animate(bottomFrames, timing);
  const aScrim = params.scrim.animate(scrimFrames, timing);
  const aShadow = params.shadow.animate(shadowFrames, timing);
  if (params.liveElement) {
    liveSlideAnimations.set(params.liveElement, aBottom);
  }
  const cleanup = () => {
    discardStage(stage);
    if (params.liveElement && liveSlideAnimations.get(params.liveElement) === aBottom) {
      aBottom.cancel();
      liveSlideAnimations.delete(params.liveElement);
    }
  };
  void Promise.allSettled([aTop.finished, aBottom.finished, aScrim.finished, aShadow.finished]).then(cleanup);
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
  const isDarkPaper = detectDarkPaper(sheetEl);
  const maxScrim = isDarkPaper ? 0.22 : 0.075;
  const offset = dir === 'next' ? pageStep ?? 0 : -(pageStep ?? 0);
  const incomingFace = pageStep !== undefined || snap.comicPreview || snap.pdfPreview
    ? fullPageFace(sheetEl, viewport, offset, snap, Boolean(snap.comicPreview || snap.pdfPreview)).layout
    : createChapterHintFace(chapterHint);
  const outgoingFace = fullPageFace(sheetEl, viewport, 0, snap).layout;

  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  if (snap.pdfPages) stage.setAttribute('data-pdf-turn', '');

  // Stacked Apple Books hierarchy:
  // - next (right→left): outgoing page glides off ON TOP while incoming page uncovers underneath.
  // - prev (left→right): incoming previous page glides IN ON TOP while outgoing recedes underneath.
  const bottomLayer = layer('plip-paper-slide-layer plip-paper-slide-bottom');
  bottomLayer.append(dir === 'next' ? incomingFace : outgoingFace);
  const scrim = layer('plip-paper-slide-scrim');
  const { wrapper: topLayer, shadow } = createSlideTopLayer(
    dir === 'next' ? outgoingFace : incomingFace,
    isDarkPaper,
  );
  stage.append(bottomLayer, scrim, topLayer);

  const slide: SlideSheet = {
    topLayer,
    bottomLayer,
    scrim,
    shadow,
    dir,
    width,
    maxScrim,
    progress: 0,
    progressVelocity: 0,
    releaseVelocity: 0,
  };
  slideSheets.set(stage, slide);
  setPaperHost(host, stage);
  if (snap.pdfPages) holdPdfSpread(stage, sheetEl);

  const applyPose = (p: number) => {
    const { topX, bottomX, scrimRatio } = slideLayerTransforms(dir, p, width);
    topLayer.style.transform = `translate3d(${topX.toFixed(2)}px,0,0)`;
    bottomLayer.style.transform = `translate3d(${bottomX.toFixed(2)}px,0,0)`;
    scrim.style.opacity = (scrimRatio * maxScrim).toFixed(4);
    shadow.style.opacity = slideShadowOpacity(p, isDarkPaper).toFixed(4);
  };
  applyPose(0);

  let frame = 0;
  let pending = 0;
  let lastPaintTime = performance.now();
  let lastPaintP = 0;

  const paint = () => {
    frame = 0;
    const now = performance.now();
    const p = Math.min(0.985, Math.max(0, pending));
    const dtSec = Math.max(0.004, Math.min(0.08, (now - lastPaintTime) / 1000));
    const instantVel = (p - lastPaintP) / dtSec;
    slide.progressVelocity = slide.progressVelocity * 0.4 + instantVel * 0.6;
    lastPaintTime = now;
    lastPaintP = p;
    slide.progress = p;
    applyPose(p);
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
        if (p <= 0.004) {
          discardStage(stage);
          return false;
        }
        const cancelVel = Math.min(0, Math.max(-6, slide.progressVelocity));
        animateStackedSlideSpring(stage, {
          topLayer,
          bottomLayer,
          scrim,
          shadow,
          dir,
          width,
          maxScrim,
          isDarkPaper,
          from: p,
          to: 0,
          velocityPerSec: cancelVel,
          responseSec: 0.32,
          minMs: 200,
          maxMs: 360,
        });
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
  if (clientY === undefined || height <= 0) return { corner: 'bottom', strength: 0.52 };
  const rel = clampUnit((clientY - top) / height);
  const corner: PageCorner = rel < 0.5 ? 'top' : 'bottom';
  // Pulling near the top/bottom corners yields an authentic conical lift; pulling near middle rolls gently.
  const distFromCenter = Math.abs(rel - 0.5) * 2;
  const strength = 0.16 + 0.76 * Math.pow(distFromCenter, 0.85);
  return { corner, strength };
}

function resolveCurlGeometryMode(dir: Direction, dual: boolean, rtl: boolean): { hingeNext: boolean; unroll: boolean } {
  if (dual) {
    return { hingeNext: dir === 'next', unroll: false };
  }
  // Single page:
  // - LTR book (!rtl): spine is on the LEFT (hingeNext = true).
  //   'next' peels outgoing leaf right→left; 'prev' unrolls previous leaf left→right.
  // - RTL comic (rtl): spine is on the RIGHT (hingeNext = false).
  //   'prev' (logical next) peels outgoing leaf left→right; 'next' (logical prev) unrolls right→left.
  if (!rtl) {
    return { hingeNext: true, unroll: dir === 'prev' };
  }
  return { hingeNext: false, unroll: dir === 'next' };
}

function buildCurlLeaf(
  front: PageFace,
  backFace: Sheet['backFace'],
  width: number,
  height: number,
  hingeNext: boolean,
  maxSweep: number,
  dual: boolean,
  leftOffsetPx: number,
) {
  const leaf = layer('plip-paper-leaf');
  if (dual) {
    leaf.style.left = `${leftOffsetPx}px`;
    leaf.style.width = `${width}px`;
  }

  // Render the soft cast shadow at 1/4 resolution for silky GPU upscaling with zero blocky banding.
  const shadowScale = width < 560 ? 5 : 4;
  const shadowCanvas = document.createElement('canvas');
  shadowCanvas.className = 'plip-paper-shadow';
  shadowCanvas.width = Math.max(1, Math.ceil((2 * width) / shadowScale));
  shadowCanvas.height = Math.max(1, Math.ceil(height / shadowScale));
  shadowCanvas.style.left = hingeNext ? '-100%' : '0';
  const shadow = shadowCanvas.getContext('2d');
  leaf.append(shadowCanvas);

  // Adaptive facet density: 10–12 bands on mobile for 120Hz fluidity, 13–18 on tablet/desktop.
  const count = width < 560
    ? Math.max(10, Math.min(12, Math.ceil(width / 38)))
    : Math.max(13, Math.min(18, Math.ceil(width / 48)));

  const bands: Band[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.round((i * width) / count);
    const end = i === count - 1 ? width : Math.round(((i + 1) * width) / count);
    const sourceStart = Math.max(0, start - 1);
    const sourceEnd = Math.min(width, Math.ceil(end + maxSweep + 1));
    const offset = hingeNext ? sourceStart : width - sourceEnd;
    const clipWidth = sourceEnd - sourceStart;
    const el = layer('plip-paper-band');
    el.style.width = `${clipWidth}px`;
    el.append(renderFace(front, offset));
    leaf.append(el);
    bands.push({
      el, start, end, offset, clipWidth,
      lastTransform: '', lastClip: '', lastLight: '', lastBack: false, backMounted: false,
    });
  }
  return { leaf, bands, shadow, backFace };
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
  rtl = false,
) {
  const snap = captureLayoutSnapshot(sheetEl, viewport, comicPreview);
  const bounds = snap.sheetBounds;
  const vpBounds = snap.vpBounds;
  const height = bounds.height;
  const { hingeNext, unroll } = resolveCurlGeometryMode(dir, dual, rtl);
  const next = hingeNext;
  const spineX = dual ? vpBounds.left + vpBounds.width / 2 : bounds.left;
  const leftWidth = dual ? Math.max(0, spineX - bounds.left) : bounds.width;
  const rightWidth = dual ? Math.max(0, bounds.right - spineX) : bounds.width;
  const width = dual ? (next ? rightWidth : leftWidth) : bounds.width;
  if (!width || !height) return null;

  const { corner, strength: cornerStrength } = cornerMetrics(bounds.top, height, clientY);
  const stage = layer('plip-paper-stage');
  stage.dataset.direction = dir;
  stage.dataset.spread = dual ? 'dual' : 'single';
  if (snap.pdfPages) stage.setAttribute('data-pdf-turn', '');
  stage.toggleAttribute('data-comic-preview', Boolean(snap.comicPreview));
  const showIncoming = Boolean(snap.comicPreview || snap.pdfPreview);
  const signedStep = pageStep !== undefined ? (dir === 'next' ? pageStep : -pageStep) : undefined;
  const maxSweep = dual ? Math.min(width * 0.48, height * 0.56) : Math.min(width * 0.40, height * 0.46);
  const exitPhase = dual ? 1 : SINGLE_PAGE_EXIT_PHASE;

  let preview: HTMLElement | undefined;
  let front: PageFace;
  let backFace: Sheet['backFace'];
  let needsLiveFrontRefresh = false;

  if (unroll) {
    // Single-page reverse turn: current page stays flat underneath while the
    // incoming previous page unrolls back in from the spine edge on top.
    preview = fullPageFace(sheetEl, viewport, 0, snap).layout;
    stage.append(preview);
    if (signedStep !== undefined || showIncoming) {
      front = fullPageFace(sheetEl, viewport, signedStep ?? 0, snap, showIncoming);
    } else {
      front = { layout: createChapterHintFace(chapterHint), width };
      needsLiveFrontRefresh = true;
    }
    backFace = { page: front, bleed: true };
  } else {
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

    if (dual) {
      const stationaryLeft = next ? bounds.left : spineX;
      const stationaryWidth = next ? leftWidth : rightWidth;
      const stationary = renderFace(pageFaceSlice(sheetEl, viewport, stationaryLeft, stationaryWidth, 0, snap));
      stationary.style.left = `${stationaryLeft - bounds.left}px`;
      stationary.style.width = `${stationaryWidth}px`;
      stationary.classList.add('plip-paper-stationary');
      stage.append(stationary);
    }

    const frontLeft = dual ? (next ? spineX : bounds.left) : bounds.left;
    front = pageFaceSlice(sheetEl, viewport, frontLeft, width, 0, snap);
    const backPage = dual && (signedStep !== undefined || showIncoming)
      ? pageFaceSlice(sheetEl, viewport, next ? spineX - width : spineX, width, signedStep ?? 0, snap, showIncoming)
      : null;
    backFace = backPage
      ? { page: backPage, bleed: false }
      : !dual
        ? { page: front, bleed: true }
        : null;
  }

  const { leaf, bands, shadow } = buildCurlLeaf(
    front,
    backFace,
    width,
    height,
    next,
    maxSweep,
    dual,
    next ? leftWidth : 0,
  );
  stage.append(leaf);

  const sheet: Sheet = {
    bands,
    shadow,
    shadowHasInk: false,
    isDarkPaper: detectDarkPaper(sheetEl),
    width,
    height,
    top: bounds.top,
    maxSweep,
    dual,
    next,
    unroll,
    exitPhase,
    corner,
    cornerStrength,
    spineX,
    currentPhase: unroll ? exitPhase : 0,
    phaseVelocity: 0,
    releaseVelocity: 0,
    preview,
    backFace,
    needsLiveFrontRefresh,
  };
  sheets.set(stage, sheet);
  bendSheet(sheet, sheet.currentPhase);
  setPaperHost(host, stage);
  if (snap.pdfPages) holdPdfSpread(stage, sheetEl);
  return { stage, sheet };
}

function createPendingUnrollStage(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  clientY?: number,
  rtl = false,
) {
  const snap = captureLayoutSnapshot(sheetEl, viewport);
  const bounds = snap.sheetBounds;
  if (!bounds.width || !bounds.height) return null;
  const stage = layer('plip-paper-stage');
  stage.dataset.direction = dir;
  stage.dataset.spread = 'single';
  const isPdf = Boolean(snap.pdfPages);
  if (isPdf) stage.setAttribute('data-pdf-turn', '');
  const underlay = fullPageFace(sheetEl, viewport, 0, snap).layout;
  stage.append(underlay);
  pendingUnrolls.set(stage, { dir, clientY, rtl, isPdf });
  setPaperHost(host, stage);
  if (isPdf) holdPdfSpread(stage, sheetEl);
  return stage;
}

function hydratePendingUnrollStage(
  stage: HTMLElement,
  pending: PendingUnrollTurn,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
): Sheet | null {
  pendingUnrolls.delete(stage);
  const snap = captureLayoutSnapshot(sheetEl, viewport);
  const bounds = snap.sheetBounds;
  const { width, height } = bounds;
  if (!width || !height) return null;
  const { hingeNext } = resolveCurlGeometryMode(pending.dir, false, pending.rtl);
  const { corner, strength: cornerStrength } = cornerMetrics(bounds.top, height, pending.clientY);
  const maxSweep = Math.min(width * 0.40, height * 0.46);
  const front = fullPageFace(sheetEl, viewport, 0, snap);
  const backFace: Sheet['backFace'] = { page: front, bleed: true };
  const { leaf, bands, shadow } = buildCurlLeaf(front, backFace, width, height, hingeNext, maxSweep, false, 0);
  stage.append(leaf);
  const sheet: Sheet = {
    bands,
    shadow,
    shadowHasInk: false,
    isDarkPaper: detectDarkPaper(sheetEl),
    width,
    height,
    top: bounds.top,
    maxSweep,
    dual: false,
    next: hingeNext,
    unroll: true,
    exitPhase: SINGLE_PAGE_EXIT_PHASE,
    corner,
    cornerStrength,
    spineX: bounds.left,
    currentPhase: SINGLE_PAGE_EXIT_PHASE,
    phaseVelocity: 0,
    releaseVelocity: 0,
    backFace,
  };
  sheets.set(stage, sheet);
  bendSheet(sheet, SINGLE_PAGE_EXIT_PHASE);
  return sheet;
}

function replaceCurlFrontWithLive(sheet: Sheet, sheetEl: HTMLElement, viewport: HTMLElement) {
  const liveFront = fullPageFace(sheetEl, viewport, 0);
  sheet.backFace = { page: liveFront, bleed: true };
  sheet.needsLiveFrontRefresh = false;
  for (const band of sheet.bands) {
    band.el.replaceChildren(renderFace(liveFront, band.offset));
    if (band.lastBack) {
      const backEl = renderFace(liveFront, band.offset, true);
      backEl.classList.add('plip-paper-back-bleed');
      band.el.append(backEl);
      band.backMounted = true;
    } else {
      band.backMounted = false;
    }
  }
}

// The live PDF spread is hidden while its curl is up. Counted because a fast
// second turn can take over before the first stage has finished leaving.
const pdfTurnHolds = new WeakMap<HTMLElement, HTMLElement>();
const pdfHoldCounts = new WeakMap<HTMLElement, number>();

function holdPdfSpread(stage: HTMLElement, sheetEl: HTMLElement) {
  const live = sheetEl.querySelector<HTMLElement>('[data-paper-live]');
  if (!live) return;
  pdfHoldCounts.set(live, (pdfHoldCounts.get(live) ?? 0) + 1);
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

function runSpringCurlAnimation(
  stage: HTMLElement,
  sheet: Sheet,
  params: {
    fromPhase: number;
    toPhase: number;
    velocityPerSec: number;
    responseSec: number;
    minMs: number;
    maxMs: number;
    isPdfTurn?: boolean;
  },
) {
  const config = {
    from: params.fromPhase,
    to: params.toPhase,
    velocityPerSec: params.velocityPerSec,
    responseSec: params.responseSec,
  };
  const duration = computeCriticalSpringDurationMs(config, {
    epsilon: 0.0016,
    minMs: params.minMs,
    maxMs: params.maxMs,
  });
  const minBound = 0;
  const maxBound = sheet.exitPhase;
  let start: number | undefined;
  const step = (now: number) => {
    if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
    start ??= now;
    const elapsedMs = now - start;
    const time = Math.min(1, elapsedMs / duration);
    if (params.isPdfTurn) {
      const fade = time <= 0.86 ? 0 : Math.min(1, (time - 0.86) / 0.14);
      if (fade > 0) {
        stage.setAttribute('data-pdf-landed', '');
        releasePdfHold(stage);
        stage.style.opacity = String(1 - fade);
      }
    }
    if (time >= 1) {
      if (!params.isPdfTurn) {
        bendSheet(sheet, params.toPhase);
        requestAnimationFrame(() => {
          if (stage.isConnected && !stage.hasAttribute('data-retiring')) discardStage(stage);
        });
      } else {
        discardStage(stage);
      }
      return;
    }
    const raw = evaluateCriticalSpring(config, elapsedMs / 1000).value;
    bendSheet(sheet, Math.min(maxBound, Math.max(minBound, raw)));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  if (params.isPdfTurn) {
    window.setTimeout(() => {
      if (stage.isConnected) discardStage(stage);
    }, duration + 160);
  }
}

function beginCurlDrag(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  dual: boolean,
  clientY: number,
  pageStep?: number,
  chapterHint?: PaperChapterHint,
  comicPreview?: readonly string[],
  rtl = false,
): PaperDragController | undefined {
  cancelPaperSlide(sheetEl);
  if (!clearInterruptibleStage(host)) return;
  const created = createCurlStage(
    host, sheetEl, viewport, dir, dual, clientY, pageStep, true, chapterHint, comicPreview, rtl,
  );
  if (!created) return;
  const { stage, sheet } = created;
  let frame = 0;
  let pending = 0;
  let currentVisual = 0;
  let pendingY: number | undefined = clientY;
  let cornerBias = (sheet.corner === 'bottom' ? 1 : -1) * sheet.cornerStrength;
  let lastPaintTime = performance.now();
  let lastPhase = sheet.currentPhase;

  const paint = () => {
    frame = 0;
    const now = performance.now();
    if (pendingY !== undefined && sheet.height > 0) {
      const relY = clampUnit((pendingY - sheet.top) / sheet.height);
      const targetBias = (relY - 0.5) * 2;
      cornerBias += (targetBias - cornerBias) * 0.34;
      sheet.corner = cornerBias >= 0 ? 'bottom' : 'top';
      sheet.cornerStrength = Math.max(0.14, Math.abs(cornerBias));
    }
    currentVisual = clampUnit(pending);
    const p = sheet.unroll
      ? Math.max(0.015, phaseForCurlDragTravel(1 - currentVisual, false))
      : Math.min(sheet.exitPhase * 0.985, phaseForCurlDragTravel(currentVisual, dual));
    const dtSec = Math.max(0.004, Math.min(0.08, (now - lastPaintTime) / 1000));
    const instantVel = (p - lastPhase) / dtSec;
    sheet.phaseVelocity = sheet.phaseVelocity * 0.4 + instantVel * 0.6;
    lastPaintTime = now;
    lastPhase = p;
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
        const restPhase = sheet.unroll ? sheet.exitPhase : 0;
        if (Math.abs(sheet.currentPhase - restPhase) <= 0.006) {
          discardStage(stage);
          return false;
        }
        // Only preserve velocity if it already points back toward the rest pose.
        const towardRest = sheet.unroll ? Math.max(0, sheet.phaseVelocity) : Math.min(0, sheet.phaseVelocity);
        runSpringCurlAnimation(stage, sheet, {
          fromPhase: sheet.currentPhase,
          toPhase: restPhase,
          velocityPerSec: Math.max(-5.5, Math.min(5.5, towardRest)),
          responseSec: 0.31,
          minMs: 190,
          maxMs: 360,
        });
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
    rtl?: boolean;
  },
): PaperDragController | undefined {
  const { comicPreview, pageStep, chapterHint, rtl = false } = options;
  if (viewport.querySelector(comicSpreadSelector) &&
    (!comicPreview?.length || comicPreview.length > 2 || !comicPreview.every(Boolean))) return;
  if (options.style === 'slide') {
    return beginPaperSlideDrag(host, sheetEl, viewport, dir, pageStep, chapterHint, comicPreview);
  }
  return beginCurlDrag(host, sheetEl, viewport, dir, options.dual, options.clientY, pageStep, chapterHint, comicPreview, rtl);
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
  const snap = captureLayoutSnapshot(sheetEl, viewport);
  const bounds = snap.sheetBounds;
  if (!bounds.width || !bounds.height) return;
  const now = performance.now();
  if (now < (fastTurnUntil.get(host) ?? 0)) return;
  fastTurnUntil.set(host, now + 65);
  const outgoing = fullPageFace(sheetEl, viewport, 0, snap).layout;
  const stage = layer('plip-paper-slide');
  stage.dataset.direction = dir;
  const isPdf = Boolean(snap.pdfPages);
  if (isPdf) stage.setAttribute('data-pdf-turn', '');
  stage.append(outgoing);
  pendingTapSlides.set(stage, {
    outgoing,
    dir,
    width: bounds.width,
    isDarkPaper: detectDarkPaper(sheetEl),
    isPdf,
  });
  setPaperHost(host, stage);
  if (isPdf) holdPdfSpread(stage, sheetEl);
}

export function beginPaperTurn(
  host: HTMLElement,
  sheetEl: HTMLElement,
  viewport: HTMLElement,
  dir: Direction,
  dual: boolean,
  clientY?: number,
  _mobile = false,
  rtl = false,
) {
  cancelPaperSlide(sheetEl);
  const current = host.firstElementChild as HTMLElement | null;
  const now = performance.now();
  if (current || now < (fastTurnUntil.get(host) ?? 0)) {
    fastTurnUntil.set(host, now + 95);
    if (current && !current.hasAttribute('data-retiring')) {
      current.setAttribute('data-retiring', '');
      const fade = current.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 85, fill: 'forwards' });
      fade.onfinish = () => discardStage(current);
    }
    return;
  }
  const { unroll } = resolveCurlGeometryMode(dir, dual, rtl);
  if (unroll) {
    createPendingUnrollStage(host, sheetEl, viewport, dir, clientY, rtl);
    return;
  }
  createCurlStage(host, sheetEl, viewport, dir, dual, clientY, undefined, false, undefined, undefined, rtl);
}

function bendSheet(sheet: Sheet, phase: number) {
  sheet.currentPhase = phase;
  const { bands, width, height, maxSweep, next, corner, cornerStrength } = sheet;
  const direction = next ? 1 : -1;
  const vertical = corner === 'bottom' ? 1 : -1;
  const hinge = next ? 0 : width;
  const cornerY = corner === 'bottom' ? height : 0;

  // An oblique cylinder first kisses the grabbed corner, then smoothly straightens
  // as it rolls across the spine/edge so the page lands squarely and flat.
  const straighten = clampUnit((phase - 0.22) / 0.34);
  const sweep = Math.min(maxSweep, height * 0.62) * cornerStrength * (1 - straighten * straighten * (3 - 2 * straighten));
  const tilt = (vertical * sweep) / height;
  const nx = 1 / Math.hypot(1, tilt);
  const span = width * curlCylinderSpan(phase);
  const crease = (1 - phase) * width - phase * span;
  const radius = (span * nx) / Math.PI;
  const isDarkPaper = sheet.isDarkPaper;

  const cylinderAt = (u: number) => {
    const angle = Math.PI * clampUnit((u - crease) / span);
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
    const dy = tilt * nx * shift - vertical * depth * 0.16;
    const shadowX = hinge + direction * u + dx + direction * 0.24 * depth;
    const shadowY = cornerY + tilt * nx * shift + vertical * 0.05 * depth;

    // Apple Books cylindrical optics: delicate front shading into the bend,
    // silky specular highlight along the back crest, and soft fold crevice shadow.
    let light = 0;
    if (point.angle > 0 && point.angle < Math.PI) {
      if (point.angle <= Math.PI * 0.5) {
        const frontCrest = (isDarkPaper ? 0.05 : 0.09) * Math.exp(-(((point.angle - 1.28) / 0.36) ** 2));
        const frontBend = (isDarkPaper ? 0.24 : 0.13) * Math.pow(point.sine, 1.5);
        light = frontCrest - frontBend;
      } else {
        const backSpec = (isDarkPaper ? 0.14 : 0.27) * Math.exp(-(((point.angle - 2.14) / 0.34) ** 2)) * point.sine;
        const backFold = (isDarkPaper ? 0.34 : 0.22) * Math.pow(point.sine, 2.1);
        light = backSpec - backFold;
      }
    }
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

  const topShift = direction * tilt * cornerY;
  const bottomShift = direction * tilt * (cornerY - height);
  let peakDepth = 0;

  for (const band of bands) {
    const { el, start, end, offset, clipWidth } = band;
    const outer = edge(end);
    const dx = (outer.dx - inner.dx) / (end - start);
    const dy = (outer.dy - inner.dy) / (end - start);
    const localU = direction * (offset - hinge) - tilt * cornerY - start;
    const a = 1 + direction * dx;
    const b = direction * dy;
    const c = tilt * dx;
    const d = 1 + tilt * dy;
    const transformStr = `matrix(${a.toFixed(4)},${b.toFixed(4)},${c.toFixed(4)},${d.toFixed(4)},${(offset + inner.dx + dx * localU).toFixed(2)},${(inner.dy + dy * localU).toFixed(2)})`;
    if (band.lastTransform !== transformStr) {
      el.style.transform = transformStr;
      band.lastTransform = transformStr;
    }
    const isBack = a * d - b * c < 0;
    if (isBack && !band.backMounted && sheet.backFace) {
      const backEl = renderFace(sheet.backFace.page, band.offset, true);
      if (sheet.backFace.bleed) backEl.classList.add('plip-paper-back-bleed');
      el.append(backEl);
      band.backMounted = true;
    }
    if (band.lastBack !== isBack) {
      el.toggleAttribute('data-back', isBack);
      band.lastBack = isBack;
    }

    if (clipChanged) {
      const x = (u: number) => hinge + direction * u - offset;
      const near = x(start - 0.55);
      const far = x(end + 0.55);
      const clippedNear = (shift: number) => (start === 0 ? x(0) : near + shift);
      const clipStr = `polygon(${clippedNear(topShift).toFixed(1)}px 0,${(far + topShift).toFixed(1)}px 0,${(far + bottomShift).toFixed(1)}px 100%,${clippedNear(bottomShift).toFixed(1)}px 100%)`;
      if (band.lastClip !== clipStr) {
        el.style.clipPath = clipStr;
        band.lastClip = clipStr;
      }
    }
    const minU = (next ? offset : width - offset - clipWidth) - sweep;
    const lightStr = inner.ink === 'transparent' && outer.ink === 'transparent'
      ? 'none'
      : `linear-gradient(${gradientAngle}rad,${inner.ink} ${((start - minU) * nx).toFixed(1)}px,${outer.ink} ${((end - minU) * nx).toFixed(1)}px)`;
    if (band.lastLight !== lightStr) {
      el.style.setProperty('--plip-face-light', lightStr);
      band.lastLight = lightStr;
    }
    peakDepth = Math.max(peakDepth, outer.depth);
    inner = outer;
  }

  // Paint a silky multi-stop directional shadow right beneath the rolling fold crest:
  // tight dark contact occlusion + soft wide penumbra, zero hard polygon edges.
  if (shadow && peakDepth > 0.25 && phase > 0.002) {
    const uCrestRaw = crease + span * 0.48;
    const edgeFade = sheet.dual ? 1 : clampUnit((uCrestRaw + span * 0.12) / Math.max(1, span * 0.42));
    const uCrest = clampUnit(uCrestRaw / width) * width;
    const crestPt = edge(uCrest);
    const foldStrength = Math.min(1, peakDepth / (width * 0.19)) * edgeFade;
    if (foldStrength > 0.004) {
      const shadowSpread = Math.max(24, Math.min(width * 0.28, 22 + peakDepth * 1.15));
      const backSpread = Math.max(10, Math.min(28, peakDepth * 0.34));
      // Normal vector perpendicular to the oblique fold ruling pointing toward the uncovered page
      const normX = direction * nx;
      const normY = tilt * nx;
      const anchorX = crestPt.shadowX;
      const anchorY = crestPt.shadowY;
      const gStartX = anchorX - normX * backSpread;
      const gStartY = anchorY - normY * backSpread;
      const gEndX = anchorX + normX * shadowSpread;
      const gEndY = anchorY + normY * shadowSpread;
      const grad = shadow.createLinearGradient(gStartX, gStartY, gEndX, gEndY);
      const contactA = (isDarkPaper ? 0.56 : 0.26) * foldStrength;
      const midA = (isDarkPaper ? 0.28 : 0.12) * foldStrength;
      const tailA = (isDarkPaper ? 0.08 : 0.035) * foldStrength;
      const creaseStop = backSpread / (backSpread + shadowSpread);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(Math.max(0.02, creaseStop * 0.92), `rgba(0,0,0,${contactA.toFixed(4)})`);
      grad.addColorStop(Math.min(0.95, creaseStop + (1 - creaseStop) * 0.28), `rgba(0,0,0,${midA.toFixed(4)})`);
      grad.addColorStop(Math.min(0.98, creaseStop + (1 - creaseStop) * 0.68), `rgba(0,0,0,${tailA.toFixed(4)})`);
      grad.addColorStop(1, 'rgba(0,0,0,0)');

      const tangentX = -normY;
      const tangentY = normX;
      const halfDiag = Math.hypot(width, height) * 1.25;
      shadow.fillStyle = grad;
      shadow.beginPath();
      shadow.moveTo(gStartX - tangentX * halfDiag, gStartY - tangentY * halfDiag);
      shadow.lineTo(gEndX - tangentX * halfDiag, gEndY - tangentY * halfDiag);
      shadow.lineTo(gEndX + tangentX * halfDiag, gEndY + tangentY * halfDiag);
      shadow.lineTo(gStartX + tangentX * halfDiag, gStartY + tangentY * halfDiag);
      shadow.closePath();
      shadow.fill();
      sheet.shadowHasInk = true;
      const nextOpacity = '1';
      if (sheet.lastShadowOpacity !== nextOpacity) {
        shadow.canvas.style.opacity = nextOpacity;
        sheet.lastShadowOpacity = nextOpacity;
      }
    } else if (sheet.lastShadowOpacity !== '0') {
      shadow.canvas.style.opacity = '0';
      sheet.lastShadowOpacity = '0';
    }
  } else if (shadow && sheet.lastShadowOpacity !== '0') {
    shadow.canvas.style.opacity = '0';
    sheet.lastShadowOpacity = '0';
  }
}

export function finishPaperTurn(host: HTMLElement, sheetEl: HTMLElement, viewport: HTMLElement) {
  const stage = host.firstElementChild as HTMLElement | null;
  if (!stage || stage.dataset.playing || stage.hasAttribute('data-retiring')) return;

  if (stage.classList.contains('plip-paper-slide')) {
    stage.dataset.playing = 'true';
    const dragSlide = slideSheets.get(stage);
    if (dragSlide) {
      const { topLayer, bottomLayer, scrim, shadow, dir, width, maxScrim, progress, progressVelocity, releaseVelocity } = dragSlide;
      const isDarkPaper = detectDarkPaper(sheetEl);
      const extVelPerSec = (releaseVelocity * 1000) / Math.max(220, width);
      const velPerSec = Math.min(7.5, Math.max(0, progressVelocity, extVelPerSec));
      animateStackedSlideSpring(stage, {
        topLayer,
        bottomLayer,
        scrim,
        shadow,
        dir,
        width,
        maxScrim,
        isDarkPaper,
        from: progress,
        to: 1,
        velocityPerSec: velPerSec,
        responseSec: 0.34,
        minMs: 200,
        maxMs: 420,
      });
      return;
    }

    const pendingSlide = pendingTapSlides.get(stage);
    pendingTapSlides.delete(stage);
    const live = sheetEl.querySelector<HTMLElement>('[data-paper-live]');
    if (!pendingSlide || !live) {
      discardStage(stage);
      return;
    }
    const { outgoing, dir, width, isDarkPaper, isPdf } = pendingSlide;
    const maxScrim = isDarkPaper ? 0.22 : 0.075;
    if (isPdf) releasePdfHold(stage);

    if (dir === 'next') {
      // Outgoing page slides left on top; live next page glides cleanly underneath with depth parallax + lifting scrim.
      const scrim = layer('plip-paper-slide-scrim');
      const { wrapper: topLayer, shadow } = createSlideTopLayer(outgoing, isDarkPaper);
      stage.replaceChildren(scrim, topLayer);
      animateStackedSlideSpring(stage, {
        topLayer,
        bottomLayer: live,
        scrim,
        shadow,
        dir: 'next',
        width,
        maxScrim,
        isDarkPaper,
        from: 0,
        to: 1,
        velocityPerSec: 0.65,
        responseSec: 0.36,
        minMs: 280,
        maxMs: 390,
        liveElement: live,
      });
      return;
    }

    // Tap 'prev': newly rendered live previous page slides IN from left on top while outgoing recedes underneath.
    const incoming = fullPageFace(sheetEl, viewport, 0).layout;
    const bottomLayer = layer('plip-paper-slide-layer plip-paper-slide-bottom');
    bottomLayer.append(outgoing);
    const scrim = layer('plip-paper-slide-scrim');
    const { wrapper: topLayer, shadow } = createSlideTopLayer(incoming, isDarkPaper);
    stage.replaceChildren(bottomLayer, scrim, topLayer);
    animateStackedSlideSpring(stage, {
      topLayer,
      bottomLayer,
      scrim,
      shadow,
      dir: 'prev',
      width,
      maxScrim,
      isDarkPaper,
      from: 0,
      to: 1,
      velocityPerSec: 0.65,
      responseSec: 0.36,
      minMs: 280,
      maxMs: 390,
    });
    return;
  }

  let sheet = sheets.get(stage);
  const pendingUnroll = pendingUnrolls.get(stage);
  if (!sheet && pendingUnroll) {
    sheet = hydratePendingUnrollStage(stage, pendingUnroll, sheetEl, viewport) ?? undefined;
  }
  if (!sheet) {
    discardStage(stage);
    return;
  }

  stage.dataset.playing = 'true';
  const isPdfTurn = stage.hasAttribute('data-pdf-turn');
  const hasPdfPreview = isPdfTurn && Boolean(sheet.preview);

  if (sheet.unroll) {
    if (sheet.needsLiveFrontRefresh) {
      replaceCurlFrontWithLive(sheet, sheetEl, viewport);
    }
  } else {
    if (!stage.hasAttribute('data-comic-preview') && !hasPdfPreview) {
      sheet.preview?.remove();
      if (isPdfTurn) {
        stage.setAttribute('data-pdf-landed', '');
        releasePdfHold(stage);
      }
    }
    sheet.preview = undefined;
    const { dual, next, width, spineX } = sheet;
    if (dual && !sheet.backFace) {
      const backLeft = next ? spineX - width : spineX;
      const page = pageFaceSlice(sheetEl, viewport, backLeft, width);
      sheet.backFace = { page, bleed: false };
      for (const band of sheet.bands) {
        if (band.lastBack && !band.backMounted) {
          band.el.append(renderFace(page, band.offset, true));
          band.backMounted = true;
        }
      }
    }
  }

  const fromPhase = sheet.currentPhase;
  const targetPhase = sheet.unroll ? 0 : sheet.exitPhase;
  const fromDrag = sheet.unroll
    ? fromPhase < sheet.exitPhase - 0.015
    : fromPhase > 0.015;

  if (fromDrag) {
    const extPhaseVel = ((sheet.releaseVelocity * 1000) / Math.max(220, sheet.width)) * sheet.exitPhase;
    const signedVel = sheet.unroll
      ? -Math.min(6.5, Math.max(0, -sheet.phaseVelocity, extPhaseVel))
      : Math.min(6.5, Math.max(0, sheet.phaseVelocity, extPhaseVel));
    runSpringCurlAnimation(stage, sheet, {
      fromPhase,
      toPhase: targetPhase,
      velocityPerSec: signedVel,
      responseSec: sheet.dual ? 0.37 : 0.33,
      minMs: 200,
      maxMs: 430,
      isPdfTurn,
    });
    return;
  }

  // Crisp, weighty Apple Books tap-to-turn curve (lift → sweep → soft critically-damped landing).
  const duration = sheet.dual ? 430 : 380;
  let start: number | undefined;
  const frame = (now: number) => {
    if (!stage.isConnected || stage.hasAttribute('data-retiring')) return;
    start ??= now;
    const time = Math.min(1, (now - start) / duration);
    if (isPdfTurn) {
      const fade = time <= 0.86 ? 0 : Math.min(1, (time - 0.86) / 0.14);
      if (fade > 0) {
        stage.setAttribute('data-pdf-landed', '');
        releasePdfHold(stage);
        stage.style.opacity = String(1 - fade);
      }
    }
    if (time >= 1) {
      if (!isPdfTurn) {
        bendSheet(sheet, targetPhase);
        requestAnimationFrame(() => {
          if (stage.isConnected && !stage.hasAttribute('data-retiring')) discardStage(stage);
        });
      } else {
        discardStage(stage);
      }
      return;
    }
    const eased = appleTapCurlEase(time);
    bendSheet(sheet, fromPhase + (targetPhase - fromPhase) * eased);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  if (isPdfTurn) {
    window.setTimeout(() => {
      if (stage.isConnected) discardStage(stage);
    }, duration + 160);
  }
}

export interface PaperBoundaryDragController {
  move(signedPx: number): void;
  release(): void;
}

const activeBoundaryRebounds = new WeakMap<HTMLElement, Animation>();

/**
 * Interactive rubber-band drag when pulling past the first or last page so
 * boundaries track the finger live instead of feeling frozen until release.
 */
export function createPaperBoundaryDrag(
  sheetEl: HTMLElement | null,
  dir: Direction,
): PaperBoundaryDragController | undefined {
  const live = sheetEl?.querySelector<HTMLElement>('[data-paper-live]');
  if (!live || isMotionReduced()) return undefined;
  activeBoundaryRebounds.get(live)?.cancel();
  activeBoundaryRebounds.delete(live);
  const sign = dir === 'next' ? -1 : 1;
  let frame = 0;
  let pendingPx = 0;
  let lastShift = 0;
  let hapticFired = false;
  let released = false;

  const paint = () => {
    frame = 0;
    if (released) return;
    const damped = dampedRubberBand(Math.max(0, pendingPx), 28, 130);
    lastShift = sign * damped;
    live.style.transform = `translate3d(${lastShift.toFixed(1)}px, 0, 0)`;
    if (damped >= 14 && !hapticFired) {
      hapticFired = true;
      triggerHaptic('light');
    }
  };

  return {
    move(signedPx: number) {
      if (released) return;
      pendingPx = signedPx;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    release() {
      if (released) return;
      released = true;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      const fromShift = lastShift;
      if (Math.abs(fromShift) < 0.5) {
        live.style.removeProperty('transform');
        return;
      }
      const duration = computeSettleDuration({
        remainingPx: Math.abs(fromShift),
        velocityPxPerMs: 0,
        minMs: 250,
        maxMs: 360,
        baseSpeedPxPerMs: 0.14,
      });
      const samples = sampleCriticalSpringValues(
        { from: fromShift, to: 0, velocityPerSec: 0, responseSec: 0.30 },
        duration,
        24,
      );
      live.style.removeProperty('transform');
      const anim = live.animate(
        samples.map((x) => ({ transform: `translate3d(${x.toFixed(2)}px, 0, 0)` })),
        { duration, easing: 'linear' },
      );
      activeBoundaryRebounds.set(live, anim);
      const cleanup = () => {
        if (activeBoundaryRebounds.get(live) === anim) {
          activeBoundaryRebounds.delete(live);
        }
      };
      void anim.finished.then(cleanup, cleanup);
    },
  };
}

/** Gentle rubber-band bounce when pulling past the first or last page of the book. */
export function bouncePaperBoundary(sheetEl: HTMLElement | null, dir: Direction) {
  const live = sheetEl?.querySelector<HTMLElement>('[data-paper-live]');
  if (!live || isMotionReduced()) return;
  const shift = dir === 'next' ? -18 : 18;
  live.animate(
    [
      { transform: 'translate3d(0,0,0)' },
      { transform: `translate3d(${shift}px,0,0)`, offset: 0.34 },
      { transform: 'translate3d(0,0,0)' },
    ],
    { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
  );
}
