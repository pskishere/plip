import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { BookMeta } from '../../types/book';
import { translate } from '../../lib/i18n';
import { isTauriApp, pickNativeBookSources } from '../../lib/native/tauriBridge';
import { openPdfDocument } from '../../lib/parsers/pdfDocument';
import { getOriginalPdf, saveOriginalPdf } from '../../lib/storage/db';
import { LoaderCircle } from '../icons/IconfontIcons';
import { createPdfPageRenderer } from './pdfPageRenderer';

interface PdfOriginalViewProps {
  book: BookMeta;
  initialSource?: { blob: Blob | undefined } | { error: true };
  getInitialPage: (pageCount: number) => number;
  requestedPage: ((pageCount: number) => number) | null;
  onPageChange: (page: number, pageCount: number, initial: boolean) => void;
  onTurnPage: (step: number) => void;
  onToggleHud: () => void;
  onClearPage: () => void;
  hasMiniPlayer: boolean;
}

export default function PdfOriginalView({
  book, initialSource, getInitialPage, requestedPage, onPageChange, onTurnPage, onToggleHud, onClearPage, hasMiniPlayer,
}: PdfOriginalViewProps) {
  const initialPage = useRef(getInitialPage);
  const sourceAtOpen = useRef(initialSource);
  const [source, setSource] = useState<{ blob: Blob; attach?: boolean } | null | undefined>(() => {
    if (!initialSource) return undefined;
    return 'blob' in initialSource && initialSource.blob ? { blob: initialSource.blob } : null;
  });
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [displayedPage, setDisplayedPage] = useState<number | null>(null);
  const displayedPageRef = useRef<number | null>(null);
  const [error, setError] = useState(() => initialSource && 'error' in initialSource ? translate("无法打开 PDF 原文件。") : '');
  const [picking, setPicking] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const touchStart = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const swiped = useRef(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const onDisplayPage = useEffectEvent(onPageChange);
  const resolveOpeningPage = useEffectEvent((pageCount: number) =>
    requestedPage?.(pageCount) ?? initialPage.current(pageCount),
  );
  const renderer = useMemo(() => {
    if (!pdf || size.width <= 0 || size.height <= 0) return null;
    return createPdfPageRenderer(pdf, size.width, size.height, Math.min(window.devicePixelRatio || 1, 2));
  }, [pdf, size]);

  useEffect(() => {
    if (sourceAtOpen.current) return;
    let active = true;
    getOriginalPdf(book.id).then(
      value => { if (active) setSource(value ? { blob: value } : null); },
      () => {
        if (!active) return;
        setSource(null);
        setError(translate("无法打开 PDF 原文件。"));
      },
    );
    return () => { active = false; };
  }, [book.id]);

  useEffect(() => {
    if (!source) return;
    let active = true;
    let task: ReturnType<typeof openPdfDocument> | undefined;

    void (async () => {
      try {
        const bytes = await source.blob.arrayBuffer();
        if (!active) return;
        task = openPdfDocument(bytes);
        const doc = await task.promise;
        if (!active) return;
        setPage(Math.min(doc.numPages, Math.max(1, resolveOpeningPage(doc.numPages))));
        setPdf(doc);
        if (source.attach) await saveOriginalPdf(book.id, source.blob);
      } catch {
        if (!active) return;
        setError(translate("无法打开 PDF 原文件。"));
      }
    })();

    return () => {
      active = false;
      void task?.destroy().catch(() => {});
    };
  }, [book.id, source]);

  useEffect(() => {
    if (pdf && requestedPage) {
      setError('');
      setPage(Math.min(pdf.numPages, Math.max(1, requestedPage(pdf.numPages))));
    }
  }, [pdf, requestedPage]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize(current => current.width === width && current.height === height ? current : { width, height });
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, []);

  useLayoutEffect(() => () => renderer?.dispose(), [renderer]);

  useLayoutEffect(() => {
    const target = surface.current;
    if (!pdf || !renderer || !target) return;
    let active = true;
    let warmFrame = 0;

    renderer.keepNear(page);
    const entry = renderer.get(page);
    const present = () => {
      if (!active) return;
      const previous = displayedPageRef.current;
      if (target.firstChild !== entry.canvas) target.replaceChildren(entry.canvas);
      if (previous !== null && previous !== page) {
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          entry.canvas.getAnimations().forEach(animation => animation.cancel());
          entry.canvas.animate(
            [{ transform: `translateX(${page > previous ? 14 : -14}px)`, opacity: 0.88 }, { transform: 'translateX(0)', opacity: 1 }],
            { duration: 160, easing: 'cubic-bezier(0.22, 0.65, 0.3, 1)' },
          );
        }
      }
      if (previous !== page) onDisplayPage(page, pdf.numPages, previous === null);
      displayedPageRef.current = page;
      setDisplayedPage(page);

      // The visible page takes priority. Warm the nearest pages after it is ready.
      warmFrame = requestAnimationFrame(() => {
        const step = previous !== null && page < previous ? -1 : 1;
        const neighbors = [page + step, page - step].filter(index => index >= 1 && index <= pdf.numPages);
        void (async () => {
          for (const index of neighbors) {
            if (!active) return;
            await renderer.get(index).ready.catch(() => {});
          }
        })();
      });
    };
    if (entry.rendered) present();
    else void entry.ready.then(present, () => {
      if (active) setError(translate("PDF 第 {page} 页无法渲染", { page }));
    });

    return () => {
      active = false;
      cancelAnimationFrame(warmFrame);
    };
  }, [page, pdf, renderer]);

  const attach = (file: File) => {
    if (book.fileSize > 0 && file.size !== book.fileSize) {
      setError(translate("请选择这本书导入时使用的 PDF 原文件。"));
      return;
    }
    setPdf(null);
    onClearPage();
    surface.current?.replaceChildren();
    displayedPageRef.current = null;
    setDisplayedPage(null);
    setError('');
    setSource({ blob: file, attach: true });
  };

  const chooseFile = async () => {
    if (!isTauriApp() || /\bAndroid\b/i.test(navigator.userAgent)) {
      input.current?.click();
      return;
    }
    setPicking(true);
    try {
      const [file] = await pickNativeBookSources(['pdf'], false);
      if (file) attach(await file.read());
    } catch {
      setError(translate("无法打开 PDF 原文件。"));
    } finally {
      setPicking(false);
    }
  };

  const handleSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    swiped.current = false;
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    touchStart.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
  };

  const handleSwipeEnd = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    touchStart.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    swiped.current = Math.hypot(dx, dy) > 12;
    if (Math.abs(dx) > 44 && Math.abs(dx) > 1.3 * Math.abs(dy)) {
      setError('');
      onTurnPage(dx < 0 ? 1 : -1);
    }
  };

  const visiblePageLabel = displayedPage === null ? undefined
    : translate("第 {page} / {total} 页", { page: displayedPage, total: pdf?.numPages ?? 0 });

  return (
    <section
      className={`relative flex min-h-0 flex-1 flex-col pb-[calc(7rem+env(safe-area-inset-bottom,0px))] pt-[calc(3.5rem+env(safe-area-inset-top,0px))] ${hasMiniPlayer ? 'md:pb-2' : 'md:pb-[calc(4rem+env(safe-area-inset-bottom,0px))]'}`}
      aria-label={translate("PDF 原文件")}
    >
      <div
        ref={viewport}
        className="relative mx-2 flex min-h-0 flex-1 touch-pan-y items-center justify-center sm:mx-6"
        onPointerDown={handleSwipeStart}
        onPointerUp={handleSwipeEnd}
        onPointerCancel={() => { touchStart.current = null; }}
        onClick={() => {
          if (displayedPage !== null && !swiped.current) onToggleHud();
        }}
      >
        <div ref={surface} role="img" aria-label={visiblePageLabel} hidden={displayedPage === null} />
        {!error && (source === undefined || (source && displayedPage === null)) && (
          <p role="status" className="flex items-center gap-2 text-sm text-[var(--plip-ink-soft)]">
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
            {translate("正在打开 PDF 原文件…")}
          </p>
        )}
        {(source === null || error) && (
          <div className="absolute inset-x-3 bottom-2 flex flex-col items-center gap-2">
            {error ? (
              <p role="alert" className="max-w-xs rounded-lg bg-[var(--plip-paper)] px-4 text-center text-sm text-[var(--plip-ink-soft)]">{error}</p>
            ) : (
              <p className="max-w-xs text-center text-sm text-[var(--plip-ink-soft)]">
                {translate("这本书尚未在此设备上保存 PDF 原文件。")}
              </p>
            )}
            <button type="button" onClick={(event) => {
              event.stopPropagation();
              void chooseFile();
            }} disabled={picking} className="cursor-pointer rounded-full bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--plip-accent)]">
              {translate("选择 PDF 原文件")}
            </button>
          </div>
        )}
      </div>
      <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) attach(file);
      }} />
    </section>
  );
}
