import { translate } from '../i18n';
import { openZipArchive } from './zipArchive';
import { proxy, wrap } from 'comlink';
import type { BookBlock } from '../../types/book';
import type { BookFormat } from './bookFormats';
import { imageBook } from './importedBook';
import { readImageDimensionsFromBytes } from './imageDimensions';
import { blobToDataUrl } from '../bytes';
import { yieldToMain } from '../yieldToMain';
import { shouldReportReadProgress, type BookParseProgress } from './importProgress';

const YIELD_PAGE_INTERVAL = 12;

function yieldToEventLoop(): Promise<void> {
  return yieldToMain();
}

async function canvasToJpegDataUrl(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', quality);
    });
    if (blob) {
      return blobToDataUrl(blob);
    }
  }
  return canvas.toDataURL('image/jpeg', quality);
}

type ImagePage = Extract<BookBlock, { type: 'image' }>;
type ArchiveEntry = { path: string; type: string; size: number; fileData: ArrayBuffer };
type ArchiveWorker = new (ready: () => void) => {
  open(file: File, ready: () => void): Promise<void>;
  listFiles(): Promise<ArchiveEntry[]>;
  extractFiles(): Promise<ArchiveEntry[]>;
  hasEncryptedData(): Promise<boolean | null>;
};

const ARCHIVE_SIZE_LIMIT = 512 * 1024 * 1024;
const IMAGE_MIMES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp',
};
const orderedPages = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const imageMime = (path: string) => IMAGE_MIMES[path.toLowerCase().split('.').at(-1) ?? ''];
const isPageFile = (path: string) => Boolean(imageMime(path)) &&
  !path.split(/[\\/]/).some((part) => part === '__MACOSX' || part.startsWith('.'));

async function comicFiles(file: File, format: BookFormat) {
  if (format === 'cbz') {
    const zip = await openZipArchive(await file.arrayBuffer(), ({ name }) => isPageFile(name));
    return zip.entries
      .filter((entry) => isPageFile(entry.name))
      .map((entry) => ({
        path: entry.name,
        read: async () => entry.arrayBuffer(),
      }));
  }
  const root = import.meta.env.DEV ? '/node_modules/libarchive.js/dist/' : './book-decoders/archive/';
  const worker = new Worker(new URL(`${root}worker-bundle.js`, document.baseURI), { type: 'module' });
  let timeout: number | undefined;
  try {
    return await Promise.race([
      (async () => {
        const Client = wrap<ArchiveWorker>(worker);
        let notify!: () => void;
        const ready = new Promise<void>((resolve) => { notify = resolve; });
        const client = await new Client(proxy(notify));
        await ready;
        const opened = new Promise<void>((resolve, reject) => {
          void client.open(file, proxy(resolve)).catch(reject);
        });
        await opened;
        if (await client.hasEncryptedData()) throw new Error(translate("此漫画压缩包需要密码"));
        const listing = await client.listFiles();
        const members = listing.filter((entry) => entry.type === 'FILE');
        if (members.reduce((size, entry) => size + Math.max(0, entry.size), 0) > ARCHIVE_SIZE_LIMIT) {
          throw new Error(translate("漫画压缩包展开后超过 512 MB"));
        }
        const pages = (await client.extractFiles()).filter((entry) => entry.type === 'FILE' && isPageFile(entry.path));
        return pages.map((entry) => ({ path: entry.path, read: async () => entry.fileData }));
      })(),
      new Promise<never>((_, reject) => {
        worker.addEventListener('error', () => reject(new Error(translate("无法启动漫画解码器"))), { once: true });
        timeout = window.setTimeout(() => reject(new Error(translate("漫画压缩包读取超时或已损坏"))), 120000);
      }),
    ]);
  } finally {
    window.clearTimeout(timeout);
    worker.terminate();
  }
}

export async function parseComicBook(file: File, format: BookFormat, progress?: BookParseProgress) {
  if (file.size > ARCHIVE_SIZE_LIMIT) throw new Error(translate("漫画压缩包超过 512 MB"));
  progress?.(translate("正在导入漫画…"));
  const files = await comicFiles(file, format);
  files.sort((a, b) => orderedPages.compare(a.path, b.path));
  const pages: ImagePage[] = [];
  let extractedBytes = 0;
  for (const [index, entry] of files.entries()) {
    if (progress && shouldReportReadProgress(index, files.length)) {
      progress(translate("正在导入漫画（{value1}/{length} 页）…", { value1: index + 1, length: files.length }), index / files.length);
    }
    const bytes = await entry.read();
    extractedBytes += bytes.byteLength;
    if (extractedBytes > ARCHIVE_SIZE_LIMIT) throw new Error(translate("漫画书页展开后超过 512 MB"));
    const blob = new Blob([bytes], { type: imageMime(entry.path) });
    let dimensions = readImageDimensionsFromBytes(bytes);
    if (!dimensions) {
      const bitmap = await createImageBitmap(blob).catch(() => {
        throw new Error(translate("无法打开漫画第 {value1} 页（{path}）", { value1: index + 1, path: entry.path }));
      });
      dimensions = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
    }
    const { width, height } = dimensions;
    const caption = translate("第 {value1} 页", { value1: index + 1 });
    pages.push({ type: 'image', src: await blobToDataUrl(blob), width, height, caption, alt: caption });
    if ((index + 1) % YIELD_PAGE_INTERVAL === 0) {
      await yieldToEventLoop();
    }
  }
  const book = imageBook(file, format, pages);
  progress?.(translate("正在解析并加入书架…"), 1);
  return book;
}

let djvuEngine: Promise<typeof import('djvu-rs')> | undefined;

export async function parseDjvuBook(file: File, progress?: BookParseProgress) {
  progress?.(translate("正在打开 DjVu…"));
  const engine = await (djvuEngine ??= import('djvu-rs').then(async (module) => {
    const wasm = module.wasmSimd128Supported()
      ? new URL('../../../node_modules/djvu-rs/simd128/djvu_rs_bg.wasm', import.meta.url)
      : new URL('../../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm', import.meta.url);
    await module.default(wasm);
    return module;
  }).catch((err) => {
    djvuEngine = undefined;
    throw err;
  }));
  const doc = engine.WasmDocument.from_bytes(new Uint8Array(await file.arrayBuffer()));
  try {
    const count = doc.page_count();
    const pages: ImagePage[] = [];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(translate("无法创建 DjVu 渲染画布"));
    try {
      for (let index = 0; index < count; index++) {
        if (progress && shouldReportReadProgress(index, count)) {
          progress(translate("正在渲染 DjVu（{value1}/{count} 页）…", { value1: index + 1, count }), index / count);
        }
        const page = doc.page(index);
        try {
          const originalDpi = Math.max(1, page.dpi());
          const longSide = Math.max(page.width_at(originalDpi), page.height_at(originalDpi), 1);
          const dpi = Math.max(1, Math.min(originalDpi, Math.floor(originalDpi * 1600 / longSide)));
          const width = page.width_at(dpi);
          const height = page.height_at(dpi);
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }
          ctx.putImageData(new ImageData(new Uint8ClampedArray(page.render(dpi)), width, height), 0, 0);
          const src = await canvasToJpegDataUrl(canvas, 0.84);
          if (!src.startsWith('data:image/jpeg;')) throw new Error(translate("无法生成页面图像"));
          const caption = translate("第 {value1} 页", { value1: index + 1 });
          pages.push({ type: 'image', src, width, height, caption, alt: caption });
        } catch (error) {
          throw new Error(translate("DjVu 第 {value1} 页无法渲染", { value1: index + 1 }), { cause: error });
        } finally {
          page.free();
        }
        if ((index + 1) % YIELD_PAGE_INTERVAL === 0) {
          await yieldToEventLoop();
        }
      }
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
    const book = imageBook(file, 'djvu', pages);
    progress?.(translate("正在解析并加入书架…"), 1);
    return book;
  } finally {
    doc.free();
  }
}
