import type { ComponentType, ReactNode } from 'react';
import type { BookConversionSupport } from '../../lib/native/bookConversion';
import type { BookMeta, ParsedBookResult } from '../../types/book';
import type { PendingBookImport } from '../../components/bookshelf/ShelfBookCards';

export interface ZlibImportHost {
  importSupport: BookConversionSupport | undefined;
  getAllBooks: () => Promise<BookMeta[]>;
  bookImportProblem: (name: string, support: BookConversionSupport | undefined) => string | undefined;
  pendingBookImport: (name: string, title?: string, author?: string) => PendingBookImport;
  addPendingImport: (entry: PendingBookImport) => void;
  removePendingImport: (id: string) => void;
  parsePendingFile: (id: string, file: File) => Promise<ParsedBookResult>;
  savePendingBook: (id: string, parsed: ParsedBookResult, file: File) => Promise<void>;
  refreshLibrary: () => Promise<void>;
  translateImporting: () => string;
}

export interface ZlibSearchViewHostProps {
  initialQuery?: string;
  books: BookMeta[];
  importSupport?: BookConversionSupport;
  onImport?: (book: unknown, loadFile: () => Promise<File>) => Promise<void>;
  loginOpen: boolean;
  loginInDrawer: boolean;
  onOpenLogin: () => void;
  onCloseLogin: () => void;
}

export interface ZlibPluginEntry {
  readonly enabled: boolean;
  readonly loginHash: string;
  readonly isRoute: (hash: string) => boolean;
  readonly View: ComponentType<ZlibSearchViewHostProps> | null;
  readonly fallback: ((failed: boolean, onBack?: () => void) => ReactNode) | null;
  readonly createImporter: ((host: ZlibImportHost) => (book: unknown, loadFile: () => Promise<File>) => Promise<void>) | null;
}
