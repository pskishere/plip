import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';

interface PageCanvas {
  element: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayer: HTMLDivElement;
  rendered: boolean;
  ready: Promise<void>;
  cancel: () => void;
}

export function createPdfPageRenderer(pdf: PDFDocumentProxy, width: number, height: number, density: number) {
  const pages = new Map<number, PageCanvas>();

  const remove = (page: number) => {
    pages.get(page)?.cancel();
    pages.delete(page);
  };

  return {
    get(page: number): PageCanvas {
      const cached = pages.get(page);
      if (cached) return cached;

      let active = true;
      let task: RenderTask | undefined;
      let textTask: TextLayer | undefined;
      const element = document.createElement('div');
      element.className = 'plip-pdf-page-shell';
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
          task?.cancel();
          textTask?.cancel();
        },
        ready: pdf.getPage(page).then(async (source) => {
          if (!active) return;
          const base = source.getViewport({ scale: 1 });
          const scale = Math.min(width / base.width, height / base.height);
          const cssView = source.getViewport({ scale });
          const view = source.getViewport({ scale: scale * density });
          const cssWidth = view.width / density;
          const cssHeight = view.height / density;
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
          throw error;
        }),
      };
      pages.set(page, entry);
      return entry;
    },
    keepNear(page: number) {
      for (const existing of pages.keys()) {
        if (Math.abs(existing - page) > 1) remove(existing);
      }
    },
    dispose() {
      for (const existing of pages.keys()) remove(existing);
    },
  };
}
