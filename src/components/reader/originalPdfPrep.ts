import type { BookMeta, ReaderDestination } from '../../types/book';
import { getOriginalPdf } from '../../lib/storage/db';
import { startsWithOriginalPdf } from './pdfPageLocations';

export const loadPdfOriginalView = () => import('./PdfOriginalView');

export async function prepareOriginalPdf(book: BookMeta, destination?: ReaderDestination) {
  if (!startsWithOriginalPdf(book, destination)) return undefined;
  const [module, original] = await Promise.all([
    loadPdfOriginalView(),
    getOriginalPdf(book.id).then((blob) => ({ blob }), () => ({ error: true as const })),
  ]);
  return { View: module.default, source: original };
}
