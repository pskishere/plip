import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

interface PageCanvas {
  canvas: HTMLCanvasElement;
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
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      const entry: PageCanvas = {
        canvas,
        rendered: false,
        cancel: () => {
          active = false;
          task?.cancel();
        },
        ready: pdf.getPage(page).then(async (source) => {
          if (!active) return;
          const base = source.getViewport({ scale: 1 });
          const scale = Math.min(width / base.width, height / base.height);
          const view = source.getViewport({ scale: scale * density });
          canvas.width = Math.ceil(view.width);
          canvas.height = Math.ceil(view.height);
          canvas.style.width = `${view.width / density}px`;
          canvas.style.height = `${view.height / density}px`;
          try {
            task = source.render({ canvas, viewport: view, background: '#ffffff' });
            await task.promise;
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
