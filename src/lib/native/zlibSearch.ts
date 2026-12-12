import { zlibSites } from './zlibSites';
import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import { isTauriApp } from './tauriBridge';
import { blobDataUrl } from '../parsers/importedBook';
import {
  resolveZlibPagination,
  ZLIB_PAGE_SIZE,
  type ZlibPageState,
  type ZlibPagination,
} from './zlibPagination';

function coverUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        url.hostname.endsWith('.cdn-zlib.sk')) return url.href;
  } catch {
    return undefined;
  }
}

const numericOrText = z.union([z.number(), z.string()]);

const PAGE_SIZE = ZLIB_PAGE_SIZE;
const catalogPage = z.object({
  success: z.literal(1),
  books: z.array(z.object({
    id: numericOrText,
    hash: z.string().nullish(),
    filesize: numericOrText.nullish(),
    title: z.string(),
    cover: z.unknown().transform(coverUrl).optional(),
    author: z.string().nullish(),
    publisher: z.string().nullish(),
    year: numericOrText.nullish(),
    language: z.string().nullish(),
    extension: z.string().nullish(),
    filesizeString: z.string().nullish(),
  })),
  pagination: z.object({
    current: z.number().int().nonnegative().optional(),
    total_pages: z.number().int().nonnegative().optional(),
    totalPages: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
    total_items: z.number().int().nonnegative().optional(),
    /** The page that follows, when there is one. */
    next: z.union([z.number(), z.boolean()]).nullish(),
    /** The page that precedes, when there is one. */
    before: z.union([z.number(), z.boolean()]).nullish(),
  }).nullish() as z.ZodType<ZlibPagination | null | undefined>,
});

export type ZlibBook = z.infer<typeof catalogPage>['books'][number];

export { resolveZlibPagination, zlibPageWindow, ZLIB_PAGE_SIZE } from './zlibPagination';
export type { ZlibPageState, ZlibPagination } from './zlibPagination';

/** Preserve a catalogue cover for offline reading when the file has no embedded cover. */
export async function readZlibCover(url: string): Promise<string | undefined> {
  try {
    let data: string;
    if (isTauriApp()) {
      data = await invoke<string>('zlib_cover', { url });
    } else {
      const response = await fetch('./api/zlib/cover', {
        method: 'POST', credentials: 'omit', body: url, signal: AbortSignal.timeout(6500),
      });
      if (!response.ok) return;
      data = await blobDataUrl(await response.blob());
    }
    const image = new Image();
    image.src = data;
    await image.decode();
    return data;
  } catch {
    // The book can still be imported when the optional artwork is unavailable.
    return undefined;
  }
}

export interface ZlibSearchPage extends ZlibPageState {
  books: z.infer<typeof catalogPage>['books'];
}

async function searchOnWeb(query: string, page: number, site: string, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch('./api/zlib/search', {
      method: 'POST',
      headers: { 'x-zlib-site': site },
      body: new URLSearchParams({ message: query, page: String(page), limit: String(PAGE_SIZE) }),
      credentials: 'omit',
      signal: typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
    });
  } catch (error) {
    throw error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network';
  }
  if (response.status === 429) throw 'rate_limited';
  if (response.status >= 400 && response.status < 500) throw 'search_rejected';
  if (!response.ok) throw 'unavailable';
  return response.json().catch(() => { throw 'invalid_response'; });
}

async function searchSite(query: string, page: number, site: string, signal: AbortSignal): Promise<ZlibSearchPage> {
  const raw: unknown = isTauriApp()
    ? await invoke('search_zlib_books', { query, page, site })
    : await searchOnWeb(query, page, site, signal);
  if (raw && typeof raw === 'object' && 'success' in raw && raw.success === 0) throw 'search_rejected';
  const parsed = catalogPage.safeParse(raw);
  if (!parsed.success) throw 'invalid_response';
  const { books, pagination } = parsed.data;
  return { books, ...resolveZlibPagination(pagination, page, books.length) };
}

export async function searchZlibBooks(query: string, page: number, preferred: string, signal: AbortSignal) {
  const alternatives = zlibSites.filter(site => site !== preferred).slice(0, 2);
  const candidates = [preferred, ...alternatives];
  for (const site of candidates) {
    if (signal.aborted) throw signal.reason;
    try {
      const result = await searchSite(query, page, site, signal);
      return { ...result, site };
    } catch (error) {
      if (!['network', 'timeout', 'unavailable'].includes(String(error))) throw error;
      if (site === candidates[candidates.length - 1]) throw error;
    }
  }
  throw 'unavailable';
}
