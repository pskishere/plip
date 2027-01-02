import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';

interface PdfCropInsets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Pure pixel-buffer margin detector for auto-cropping white margins on PDF pages.
 * Returns normalized insets [0..1] for each edge, or `null` when the page has no
 * meaningful trimmable whitespace.
 */
function detectPageContentBounds(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): PdfCropInsets | null {
  if (width < 16 || height < 16 || rgba.length < width * height * 4) return null;
  const threshold = 244;
  const paddingRatio = 0.022;
  const maxEdgeCrop = 0.28;
  const step = Math.max(1, Math.floor(Math.min(width, height) / 240));

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += step) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const a = rgba[idx + 3];
      if (a < 16) continue;
      if (rgba[idx] < threshold || rgba[idx + 1] < threshold || rgba[idx + 2] < threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) return null;

  const left = Math.min(maxEdgeCrop, Math.max(0, minX / width - paddingRatio));
  const right = Math.min(maxEdgeCrop, Math.max(0, 1 - (maxX + 1) / width - paddingRatio));
  const top = Math.min(maxEdgeCrop, Math.max(0, minY / height - paddingRatio));
  const bottom = Math.min(maxEdgeCrop, Math.max(0, 1 - (maxY + 1) / height - paddingRatio));

  if (1 - left - right < 0.44 || 1 - top - bottom < 0.44) return null;
  if (left + right < 0.035 && top + bottom < 0.035) return null;

  return { left, top, right, bottom };
}

interface PageCanvas {
  element: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayer: HTMLDivElement;
  rendered: boolean;
  ready: Promise<void>;
  cancel: () => void;
  /** The render was cancelled, so its failure carries no meaning. */
  cancelled: boolean;
}

/**
 * The page cache of the PDF reader.
 *
 * The renderer object is created once per document and stays alive while the
 * reader is open. The viewport size changes on every mobile URL-bar show/hide
 * and every rotation, so the size is applied through `updateViewport()` rather
 * than through the constructor: recreating the renderer would throw away every
 * rendered page and re-rasterize the whole document.
 */
export function createPdfPageRenderer(
  pdf: PDFDocumentProxy,
  width: number,
  height: number,
  density: number,
  autoCrop = false,
) {
  const pages = new Map<number, PageCanvas>();
  const cropCache = new Map<number, PdfCropInsets | null>();
  let viewport = { width, height, density, autoCrop };

  const remove = (page: number) => {
    pages.get(page)?.cancel();
    pages.delete(page);
  };

  async function resolveCropInsets(
    pageNum: number,
    source: Awaited<ReturnType<PDFDocumentProxy['getPage']>>,
    baseWidth: number,
    baseHeight: number,
  ): Promise<PdfCropInsets | null> {
    if (cropCache.has(pageNum)) return cropCache.get(pageNum) ?? null;
    try {
      const probeScale = Math.min(0.45, 280 / Math.max(1, baseWidth, baseHeight));
      const probeView = source.getViewport({ scale: Math.max(0.15, probeScale) });
      const probeCanvas = document.createElement('canvas');
      probeCanvas.width = Math.max(16, Math.ceil(probeView.width));
      probeCanvas.height = Math.max(16, Math.ceil(probeView.height));
      const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        cropCache.set(pageNum, null);
        return null;
      }
      await source.render({ canvas: probeCanvas, viewport: probeView, background: '#ffffff' }).promise;
      const imageData = ctx.getImageData(0, 0, probeCanvas.width, probeCanvas.height);
      const insets = detectPageContentBounds(imageData.data, probeCanvas.width, probeCanvas.height);
      probeCanvas.width = 0;
      probeCanvas.height = 0;
      cropCache.set(pageNum, insets);
      return insets;
    } catch {
      cropCache.set(pageNum, null);
      return null;
    }
  }

  return {
    /**
     * Apply a new viewport size or auto-crop setting.
     *
     * Returns the pages whose scale changed and therefore have to be drawn
     * again. Pages that are still cached are discarded so the next `get()`
     * renders them at the new size.
     */
    async updateViewport(nextWidth: number, nextHeight: number, nextDensity: number, nextAutoCrop = viewport.autoCrop) {
      if (nextWidth <= 0 || nextHeight <= 0) return [];
      if (
        nextWidth === viewport.width &&
        nextHeight === viewport.height &&
        nextDensity === viewport.density &&
        nextAutoCrop === viewport.autoCrop
      ) {
        return [];
      }
      viewport = { width: nextWidth, height: nextHeight, density: nextDensity, autoCrop: nextAutoCrop };
      const stale: number[] = [];
      for (const page of pages.keys()) {
        stale.push(page);
      }
      for (const page of stale) remove(page);
      return stale;
    },
    get(page: number): PageCanvas {
      const cached = pages.get(page);
      if (cached) return cached;

      let active = true;
      let task: RenderTask | undefined;
      let textTask: TextLayer | undefined;
      const element = document.createElement('div');
      element.className = 'plip-pdf-page-shell';
      element.dataset.pdfPage = String(page);
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.className = 'block';
      const textLayer = document.createElement('div');
      textLayer.className = 'plip-pdf-text-layer textLayer';
      element.append(canvas, textLayer);

      const entry: PageCanvas = {
        element,
        canvas,
        textLayer,
        rendered: false,
        cancel: () => {
          active = false;
          entry.cancelled = true;
          task?.cancel();
          textTask?.cancel();
          // Explicitly release the WebKit/iOS GPU canvas backing store so flipping
          // through long PDFs never exhausts the browser canvas memory budget.
          canvas.width = 0;
          canvas.height = 0;
          textLayer.replaceChildren();
        },
        cancelled: false,
        ready: pdf.getPage(page).then(async (source) => {
          if (!active) {
            source.cleanup();
            return;
          }
          const base = source.getViewport({ scale: 1 });
          const crop = viewport.autoCrop ? await resolveCropInsets(page, source, base.width, base.height) : null;
          if (!active) {
            source.cleanup();
            return;
          }

          const contentWidth = crop ? base.width * (1 - crop.left - crop.right) : base.width;
          const contentHeight = crop ? base.height * (1 - crop.top - crop.bottom) : base.height;
          const scale = Math.min(viewport.width / contentWidth, viewport.height / contentHeight);
          const cssOffsetX = crop ? -base.width * crop.left * scale : 0;
          const cssOffsetY = crop ? -base.height * crop.top * scale : 0;

          const cssView = source.getViewport({ scale, offsetX: cssOffsetX, offsetY: cssOffsetY });
          const view = source.getViewport({
            scale: scale * viewport.density,
            offsetX: cssOffsetX * viewport.density,
            offsetY: cssOffsetY * viewport.density,
          });
          const cssWidth = contentWidth * scale;
          const cssHeight = contentHeight * scale;
          element.style.width = `${cssWidth}px`;
          element.style.height = `${cssHeight}px`;
          element.style.overflow = 'hidden';
          textLayer.style.setProperty('--total-scale-factor', String(scale));
          canvas.width = Math.ceil(cssWidth * viewport.density);
          canvas.height = Math.ceil(cssHeight * viewport.density);
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;
          try {
            task = source.render({ canvas, viewport: view, background: '#ffffff' });
            await task.promise;
            if (!active) return;
            textLayer.replaceChildren();
            try {
              textTask = new TextLayer({
                textContentSource: source.streamTextContent(),
                container: textLayer,
                viewport: cssView,
              });
              await textTask.render();
            } catch {
              // Scanned or cancelled text layer should never block canvas display.
            }
            if (!active) return;
            entry.rendered = true;
          } finally {
            source.cleanup();
          }
        }).catch((error: unknown) => {
          if (pages.get(page) === entry) pages.delete(page);
          if (entry.cancelled) return;
          throw error;
        }),
      };
      pages.set(page, entry);
      return entry;
    },
    keepNear(page: number, radius = 2) {
      for (const existing of pages.keys()) {
        if (Math.abs(existing - page) > radius) remove(existing);
      }
    },
    dispose() {
      for (const existing of pages.keys()) remove(existing);
    },
  };
}
