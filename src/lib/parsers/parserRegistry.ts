import type { ParsedBookResult } from '../../types/book';
import type { BookFormat } from './bookFormats';
import type { BookParseProgress } from './importProgress';

export interface BookParserRunContext {
  readonly format: BookFormat;
  readonly extension: string;
  readonly onProgress?: BookParseProgress;
}

export interface BookParserContribution {
  readonly id: string;
  readonly pluginId?: string;
  /** File extensions handled by this parser, without leading dots (e.g. `['epub', 'kepub']`). */
  readonly extensions: ReadonlyArray<string>;
  /** Canonical format key stored in `BookMeta.format`. */
  readonly format: BookFormat;
  /** Higher priority wins when multiple parsers match the same extension (default 0). */
  readonly priority?: number;
  /** Optional content sniffer to disambiguate shared extensions (e.g. PalmDOC vs Mobipocket `.prc`). */
  readonly canParse?: (file: File, extension: string) => boolean | Promise<boolean>;
  readonly parse: (file: File, context: BookParserRunContext) => Promise<ParsedBookResult>;
}

const parsers = new Map<string, BookParserContribution>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function normalizeExtension(ext: string): string {
  return ext.trim().toLowerCase().replace(/^\.+/, '');
}

/**
 * Register a book format parser (built-in or plugin-contributed). Returns a disposer
 * that cleanly unregisters the parser when a plugin is disabled or uninstalled.
 */
export function registerBookParser(contribution: BookParserContribution): () => void {
  if (!contribution.id) throw new Error('Book parser is missing an id');
  const extensions = contribution.extensions
    .map(normalizeExtension)
    .filter((ext) => ext.length > 0);
  if (extensions.length === 0) {
    throw new Error(`Book parser "${contribution.id}" must declare at least one extension`);
  }
  const normalized: BookParserContribution = Object.freeze({
    ...contribution,
    extensions: Object.freeze(extensions),
    priority: contribution.priority ?? 0,
  });
  parsers.set(normalized.id, normalized);
  notifyListeners();
  return () => {
    if (parsers.get(normalized.id) === normalized) {
      parsers.delete(normalized.id);
      notifyListeners();
    }
  };
}

export function listRegisteredBookParsers(): ReadonlyArray<BookParserContribution> {
  return [...parsers.values()].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id),
  );
}

export function getRegisteredParserFileType(
  fileName: string,
): { extension: string; format: BookFormat } | undefined {
  const lower = fileName.toLowerCase();
  let best: { extension: string; format: BookFormat; priority: number } | undefined;
  for (const parser of parsers.values()) {
    const priority = parser.priority ?? 0;
    for (const extension of parser.extensions) {
      if (!lower.endsWith(`.${extension}`)) continue;
      if (
        !best
        || extension.length > best.extension.length
        || (extension.length === best.extension.length && priority > best.priority)
      ) {
        best = { extension, format: parser.format, priority };
      }
    }
  }
  return best ? { extension: best.extension, format: best.format } : undefined;
}

export function getRegisteredParserExtensions(): string[] {
  const seen = new Set<string>();
  for (const parser of parsers.values()) {
    for (const ext of parser.extensions) seen.add(`.${ext}`);
  }
  return [...seen];
}

export interface ResolvedBookParser {
  readonly parser: BookParserContribution;
  readonly format: BookFormat;
  readonly extension: string;
}

/**
 * Resolve the highest-precedence registered parser for `file`, matching longest
 * extension first, then descending `priority`, and evaluating optional `canParse` sniffers.
 */
export async function resolveBookParser(file: File): Promise<ResolvedBookParser | null> {
  const lower = file.name.toLowerCase();
  const candidates: Array<{
    parser: BookParserContribution;
    extension: string;
    priority: number;
  }> = [];

  for (const parser of parsers.values()) {
    let longestMatch = '';
    for (const ext of parser.extensions) {
      if (lower.endsWith(`.${ext}`) && ext.length > longestMatch.length) {
        longestMatch = ext;
      }
    }
    if (longestMatch) {
      candidates.push({
        parser,
        extension: longestMatch,
        priority: parser.priority ?? 0,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      b.extension.length - a.extension.length
      || b.priority - a.priority
      || a.parser.id.localeCompare(b.parser.id),
  );

  for (const candidate of candidates) {
    if (candidate.parser.canParse) {
      try {
        const ok = await candidate.parser.canParse(file, candidate.extension);
        if (!ok) continue;
      } catch {
        continue;
      }
    }
    return {
      parser: candidate.parser,
      format: candidate.parser.format,
      extension: candidate.extension,
    };
  }

  return null;
}

export function subscribeBookParsers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearBookParsersForTest(): void {
  parsers.clear();
  notifyListeners();
}
