import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';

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
export function createPdfPageRenderer(pdf: PDFDocumentProxy, width: number, height: number, density: number) {
  const pages = new Map<number, PageCanvas>();
  let viewport = { width, height, density };

  const remove = (page: number) => {
    pages.get(page)?.cancel();
    pages.delete(page);
  };

  return {
    /**
     * Apply a new viewport size.
     *
     * Returns the pages whose scale changed and therefore have to be drawn
     * again. Pages that are still cached are discarded so the next `get()`
     * renders them at the new size.
     */
    async updateViewport(nextWidth: number, nextHeight: number, nextDensity: number) {
      if (nextWidth <= 0 || nextHeight <= 0) return [];
      if (
        nextWidth === viewport.width &&
        nextHeight === viewport.height &&
        nextDensity === viewport.density
      ) {
        return [];
      }
      viewport = { width: nextWidth, height: nextHeight, density: nextDensity };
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
        // A cancelled render is not a failure: the viewport changed and the
        // page will be drawn again at the new size.
        cancelled: false,
        ready: pdf.getPage(page).then(async (source) => {
          if (!active) {
            source.cleanup();
            return;
          }
          const base = source.getViewport({ scale: 1 });
          const scale = Math.min(viewport.width / base.width, viewport.height / base.height);
          const cssView = source.getViewport({ scale });
          const view = source.getViewport({ scale: scale * viewport.density });
          const cssWidth = view.width / viewport.density;
          const cssHeight = view.height / viewport.density;
          element.style.width = `${cssWidth}px`;
          element.style.height = `${cssHeight}px`;
          textLayer.style.setProperty('--total-scale-factor', String(scale));
          canvas.width = Math.ceil(view.width);
          canvas.height = Math.ceil(view.height);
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
          // A cancelled render is not a failure: the viewport changed and the
          // page will be drawn again at the new size. Swallowing it keeps the
          // reader from reporting a page it can still show.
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
