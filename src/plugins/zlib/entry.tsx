import type { ComponentType } from 'react';
import { deferredTab } from '../../components/common/deferredTab';
import { editionFilename, editionId } from '../../lib/native/zlibAccount';
import type { ZlibBook } from '../../lib/native/zlibSearch';
import type { ZlibImportHost, ZlibPluginEntry, ZlibSearchViewHostProps } from './types';

const ZLIB_LOGIN_HASH = '#/search/login';

const [ZlibSearchView, searchTabFallback] = deferredTab(() =>
  import('../../components/bookshelf/ZlibSearchView').then((module) => ({
    default: module.ZlibSearchView as unknown as ComponentType<ZlibSearchViewHostProps>,
  })),
);

function createZlibImporter(host: ZlibImportHost) {
  return async (rawBook: unknown, loadFile: () => Promise<File>) => {
    const book = rawBook as ZlibBook;
    const source = editionId(book);
    const saveEdition = async () => {
      if ((await host.getAllBooks()).some((item) => item.zlibEditionId === source)) return;
      const name = editionFilename(book);
      const issue = host.bookImportProblem(name, host.importSupport);
      if (issue) throw new Error(issue);
      const entry = host.pendingBookImport(name, book.title, book.author ?? undefined);
      host.addPendingImport({ ...entry, progress: null, status: host.translateImporting() });
      try {
        const file = await loadFile();
        const parsed = await host.parsePendingFile(entry.id, file);
        parsed.meta.zlibEditionId = source;
        if (book.author) parsed.meta.author = book.author;
        if (!parsed.meta.coverDataUrl && book.cover) {
          const { readZlibCover } = await import('../../lib/native/zlibSearch');
          parsed.meta.coverDataUrl = await readZlibCover(book.cover);
        }
        await host.savePendingBook(entry.id, parsed, file).catch(() => { throw 'import_failed'; });
      } finally {
        host.removePendingImport(entry.id);
      }
    };
    // Separate browser tabs share the same bookshelf.
    if (navigator.locks) await navigator.locks.request(`zlib-import-${source}`, saveEdition);
    else await saveEdition();
    await host.refreshLibrary();
  };
}

export const zlibPlugin: ZlibPluginEntry = {
  enabled: true,
  loginHash: ZLIB_LOGIN_HASH,
  isRoute: (hash) => hash === '#/search' || hash === '#/shelf/search' || hash === ZLIB_LOGIN_HASH,
  View: ZlibSearchView,
  fallback: searchTabFallback,
  createImporter: createZlibImporter,
};
