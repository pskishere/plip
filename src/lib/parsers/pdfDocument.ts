import pdfWorkerUrl from './pdfWorker?worker&url';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';

export function openPdfDocument(bytes: ArrayBuffer) {
  GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const resourceRoot = new URL(
    import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : `${import.meta.env.BASE_URL}pdfjs/`,
    document.baseURI,
  );
  return getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: new URL('cmaps/', resourceRoot).href,
    iccUrl: new URL('iccs/', resourceRoot).href,
    standardFontDataUrl: new URL('standard_fonts/', resourceRoot).href,
    wasmUrl: new URL('wasm/', resourceRoot).href,
    useSystemFonts: true,
    stopAtErrors: true,
  });
}
