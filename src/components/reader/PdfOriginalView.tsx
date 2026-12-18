import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Annotation, BookMeta, ChapterData } from '../../types/book';
import { translate } from '../../lib/i18n';
import { finishDocumentImportInbox, hasMacOverlayTitlebar, isTauriApp, pickNativeBookSources } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isMobilePerfProfile, resolvePdfPixelDensity } from '../../lib/mobilePerf';
import { openPdfDocument } from '../../lib/parsers/pdfDocument';
import { getOriginalPdf, saveOriginalPdf } from '../../lib/storage/db';
import type { SelectionExtraction } from '../../lib/text/annotatedText';
import { LoaderCircle } from '../icons/IconfontIcons';
import { isIosReaderBackEdge } from '../../hooks/useIosBackGesture';
import { pdfPositionForPage } from './pdfPageLocations';
import { createPdfPageRenderer } from './pdfPageRenderer';
import { beginPaperSlide, beginPaperTurn, cancelPaperSlide, finishPaperTurn } from './paperTurn';
import { completedReaderSwipe } from './readerSwipe';

export interface PdfOriginalSelection extends SelectionExtraction {
  chapterIndex: number;
}

interface PdfOriginalViewProps {
  book: BookMeta;
  allChapters: ChapterData[];
  annotations: Annotation[];
  chapterTitle?: string;
  showHud: boolean;
  inTauri: boolean;
  initialSource?: { blob: Blob | undefined } | { error: true };
  getInitialPage: (pageCount: number) => number;
  requestedPage: ((pageCount: number) => number) | null;
  onPageChange: (page: number, pageCount: number, initial: boolean) => void;
  onTurnPage: (step: number) => void;
  onToggleHud: () => void;
  onClearPage: () => void;
  onSelectQuote: (selection: PdfOriginalSelection | null) => void;
  onClickAnnotation: (annotation: Annotation, rect: DOMRect) => void;
  /** Show two facing pages at once, like a printed book spread. */
  spread?: boolean;
  /** The same page-flip effect the ebook reader uses, so the PDF turns like it. */
  pageFlipStyle?: 'curl' | 'slide';
}

function PdfRunningClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="tabular-nums shrink-0">
      {String(now.getHours()).padStart(2, '0')}:{String(now.getMinutes()).padStart(2, '0')}
    </span>
  );
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function findQuoteLocationInChapters(
  allChapters: readonly ChapterData[],
  pageCount: number,
  page: number,
  rawQuote: string,
): { chapterIndex: number; blockIndex: number; startOffset: number; endOffset: number; fullBlockText: string } {
  const fallbackPos = pdfPositionForPage(allChapters, pageCount, page) ?? { chapterIndex: 0, blockIndex: 0 };
  const needle = normalizeForMatch(rawQuote);
  if (!needle) {
    const fallbackChapter = allChapters[fallbackPos.chapterIndex];
    const fallbackBlock = fallbackChapter?.blocks[fallbackPos.blockIndex];
    const fullText = fallbackBlock && 'text' in fallbackBlock ? fallbackBlock.text : rawQuote;
    return {
      chapterIndex: fallbackPos.chapterIndex,
      blockIndex: fallbackPos.blockIndex,
      startOffset: 0,
      endOffset: Math.min(fullText.length, rawQuote.length),
      fullBlockText: fullText,
    };
  }

  const candidateChapters = [
    fallbackPos.chapterIndex,
    fallbackPos.chapterIndex - 1,
    fallbackPos.chapterIndex + 1,
  ].filter((idx) => idx >= 0 && idx < allChapters.length);

  const probe = needle.slice(0, Math.min(needle.length, 40));
  for (const chIdx of candidateChapters) {
    const chapter = allChapters[chIdx];
    const startIdx = chIdx === fallbackPos.chapterIndex ? fallbackPos.blockIndex : 0;
    const order: number[] = [];
    for (let i = startIdx; i < chapter.blocks.length; i++) order.push(i);
    for (let i = startIdx - 1; i >= 0; i--) order.push(i);

    for (const bIdx of order) {
      const block = chapter.blocks[bIdx];
      if (!('text' in block) || !block.text) continue;
      const lower = block.text.toLowerCase();
      let pos = lower.indexOf(needle);
      let matchLen = rawQuote.length;
      if (pos < 0) {
        pos = lower.indexOf(probe);
        if (pos < 0) {
          const compactNeedle = probe.replace(/\s+/g, '');
          if (compactNeedle.length >= 6) {
            const compactBlock = lower.replace(/\s+/g, '');
            const compactPos = compactBlock.indexOf(compactNeedle);
            if (compactPos >= 0) {
              // Map compact index back to original string index.
              let seen = 0;
              let origStart = 0;
              for (let k = 0; k < block.text.length; k++) {
                if (!/\s/.test(block.text[k])) {
                  if (seen === compactPos) { origStart = k; break; }
                  seen++;
                }
              }
              pos = origStart;
            }
          }
        }
      }
      if (pos >= 0) {
        return {
          chapterIndex: chIdx,
          blockIndex: bIdx,
          startOffset: pos,
          endOffset: Math.min(block.text.length, pos + Math.max(1, matchLen)),
          fullBlockText: block.text,
        };
      }
    }
  }

  const fallbackChapter = allChapters[fallbackPos.chapterIndex];
  const fallbackBlock = fallbackChapter?.blocks[fallbackPos.blockIndex];
  const fullText = fallbackBlock && 'text' in fallbackBlock ? fallbackBlock.text : rawQuote;
  return {
    chapterIndex: fallbackPos.chapterIndex,
    blockIndex: fallbackPos.blockIndex,
    startOffset: 0,
    endOffset: Math.min(fullText.length, rawQuote.length),
    fullBlockText: fullText,
  };
}

export default function PdfOriginalView({
  book, allChapters, annotations, chapterTitle, showHud,
  initialSource, getInitialPage, requestedPage, onPageChange, onTurnPage, onToggleHud, onClearPage,
  onSelectQuote, onClickAnnotation, spread = false, pageFlipStyle = 'curl',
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
  const facingSlot = useRef<HTMLDivElement>(null);
  // The page-flip animation plays in its own layer above the page. It captures
  // the page that is leaving as a bitmap, so the real DOM nodes never move and
  // the reader keeps working exactly as it did before.
  const paperHost = useRef<HTMLDivElement>(null);
  const paperSheet = useRef<HTMLDivElement>(null);
  const touchStart = useRef<{ x: number; y: number; pointerId: number; time: number } | null>(null);
  const swiped = useRef(false);
  const suppressNextClickRef = useRef(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const onDisplayPage = useEffectEvent(onPageChange);
  const resolveOpeningPage = useEffectEvent((pageCount: number) =>
    requestedPage?.(pageCount) ?? initialPage.current(pageCount),
  );
  // The renderer stays alive for the whole document. A viewport change (mobile
  // URL bar, rotation) resizes it in place instead of throwing away every
  // rendered page and re-rasterizing the whole PDF.
  // In a spread each page only gets half of the width, so the renderer is
  // sized for a single column's share of the screen.
  const rendererWidth = spread ? Math.max(1, size.width / 2) : size.width || 1;
  // The renderer stays alive for the whole document. Recreating it while a
  // page is still rendering makes pdf.js fail on that page, so a viewport
  // change resizes the renderer in place instead. The size at hand is kept in
  // a ref so the renderer can be born with a sensible one.
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const renderer = useMemo(() => {
    if (!pdf) return null;
    const density = resolvePdfPixelDensity(window.devicePixelRatio || 1, isMobilePerfProfile());
    const width = spread ? Math.max(1, sizeRef.current.width / 2) : sizeRef.current.width || 1;
    return createPdfPageRenderer(pdf, width, sizeRef.current.height || 1, density);
  }, [pdf, spread]);

  // A viewport change invalidates the pages that were drawn at the old size,
  // so the page on screen has to be presented again once the resize is done.
  const [viewportVersion, setViewportVersion] = useState(0);
  useEffect(() => {
    if (!renderer || size.width <= 0 || size.height <= 0) return;
    const density = resolvePdfPixelDensity(window.devicePixelRatio || 1, isMobilePerfProfile());
    void renderer.updateViewport(rendererWidth, size.height, density).then((stale) => {
      if (stale.length > 0) setViewportVersion((version) => version + 1);
    });
  }, [renderer, rendererWidth, size.height]);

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
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      setSize(current => current.width === width && current.height === height ? current : { width, height });
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, []);

  useLayoutEffect(() => () => renderer?.dispose(), [renderer]);

  const applyPageAnnotationHighlights = useCallback((textLayerEl: HTMLDivElement | null, currentPageNum: number) => {
    if (!textLayerEl || !pdf) return;
    const spans = Array.from(textLayerEl.querySelectorAll<HTMLSpanElement>('span'));
    for (const span of spans) {
      if (span.hasAttribute('data-pdf-anno-id')) {
        span.removeAttribute('data-pdf-anno-id');
        span.removeAttribute('data-pdf-anno-color');
      }
    }
    if (annotations.length === 0 || spans.length === 0) return;
    const pagePos = pdfPositionForPage(allChapters, pdf.numPages, currentPageNum);
    const nearbyAnnos = pagePos
      ? annotations.filter((a) => Math.abs(a.chapterIndex - pagePos.chapterIndex) <= 1)
      : annotations;
    if (nearbyAnnos.length === 0) return;

    // Concatenate span texts with index mapping so multi-span quotes highlight cleanly.
    const joinedParts: Array<{ span: HTMLSpanElement; start: number; end: number }> = [];
    const textChunks: string[] = [];
    let cursor = 0;
    for (const span of spans) {
      const text = span.textContent ?? '';
      if (!text) continue;
      const start = cursor;
      textChunks.push(text);
      cursor += text.length;
      joinedParts.push({ span, start, end: cursor });
      cursor += 1;
    }
    const lowerJoined = textChunks.join(' ').toLowerCase();

    for (const anno of nearbyAnnos) {
      const q = normalizeForMatch(anno.quote);
      if (q.length < 2) continue;
      const matchIdx = lowerJoined.indexOf(q.slice(0, Math.min(q.length, 80)));
      if (matchIdx < 0) continue;
      const matchEnd = matchIdx + Math.min(q.length, lowerJoined.length - matchIdx);
      for (const part of joinedParts) {
        if (part.start >= matchEnd) break;
        if (part.end > matchIdx) {
          part.span.dataset.pdfAnnoId = anno.id;
          part.span.dataset.pdfAnnoColor = anno.color;
        }
      }
    }
  }, [allChapters, annotations, pdf]);

  // A book spread shows the page and its facing page side by side. Page 1
  // stands alone on the right, like the opening page of a printed book.
  const facingPage = spread && pdf ? page + 1 : 0;
  const hasFacing = spread && pdf ? facingPage <= pdf.numPages : false;

  // The turn is remembered until the incoming page is really on screen: the
  // outgoing sheet is captured now, and the turn settles once the new page has
  // replaced it — exactly like the ebook reader's own turn.
  const [turn, setTurn] = useState<{ dir: 'next' | 'prev'; seq: number } | null>(null);
  const turnSequence = useRef(0);
  const settleTurn = useEffectEvent(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box) return;
    finishPaperTurn(host, sheet, box);
  });

  const requestPageTurn = (dir: 'next' | 'prev', clientY?: number) => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (host && sheet && box && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const mobile = document.documentElement.hasAttribute('data-ios') ||
        window.matchMedia('(pointer: coarse)').matches;
      if (pageFlipStyle === 'slide') beginPaperSlide(host, sheet, box, dir);
      else beginPaperTurn(host, sheet, box, dir, spread, clientY, mobile);
      setTurn({ dir, seq: ++turnSequence.current });
    }
    onTurnPage(dir === 'next' ? 1 : -1);
  };

  useLayoutEffect(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    if (!host || !sheet) return;
    return () => {
      cancelPaperSlide(sheet);
      host.replaceChildren();
    };
  }, []);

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
      if (target.firstChild !== entry.element) target.replaceChildren(entry.element);
      applyPageAnnotationHighlights(entry.textLayer, page);
      if (previous !== page) onDisplayPage(page, pdf.numPages, previous === null);
      displayedPageRef.current = page;
      setDisplayedPage(page);
      // The page is on screen, so an earlier failure no longer counts.
      setError('');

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
      if (active) setError(translate("无法显示 PDF 第 {page} 页", { page }));
    });

    return () => {
      active = false;
      cancelAnimationFrame(warmFrame);
    };
  }, [applyPageAnnotationHighlights, page, pdf, renderer, viewportVersion]);

  // Once the new page is on screen the captured outgoing sheet is played and
  // then swept away, so nothing is left in the host for the next turn.
  useLayoutEffect(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box) return;
    if (!turn) {
      cancelPaperSlide(sheet);
      host.replaceChildren();
      return;
    }
    // The turn is only complete once the page it was requested for is displayed.
    if (displayedPage !== page) return;
    settleTurn();
  }, [displayedPage, page, turn]);

  // The facing page joins the spread once it is rasterized. The canvas node
  // is owned by the page renderer, so it is mounted into the slot directly.
  useLayoutEffect(() => {
    const slot = facingSlot.current;
    if (!pdf || !renderer || !hasFacing || !slot) return;
    let active = true;
    const entry = renderer.get(facingPage);
    const mount = () => {
      if (!active) return;
      applyPageAnnotationHighlights(entry.textLayer, facingPage);
      if (slot.firstChild !== entry.element) slot.replaceChildren(entry.element);
    };
    if (entry.rendered) mount();
    else void entry.ready.then(mount, () => {});
    return () => {
      active = false;
      slot.replaceChildren();
    };
  }, [applyPageAnnotationHighlights, facingPage, hasFacing, pdf, renderer]);

  // Re-apply highlights when annotations change without re-rendering the canvas.
  useEffect(() => {
    if (!displayedPage) return;
    const textLayerEl = surface.current?.querySelector<HTMLDivElement>('.plip-pdf-text-layer') ?? null;
    applyPageAnnotationHighlights(textLayerEl, displayedPage);
  }, [annotations, applyPageAnnotationHighlights, displayedPage]);

  const extractPdfSelection = useCallback(() => {
    const host = surface.current;
    if (!host || !pdf || displayedPage === null) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      onSelectQuote(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) return;
    const rawQuote = sel.toString().replace(/\s+/g, ' ').trim();
    if (!rawQuote) {
      onSelectQuote(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const loc = findQuoteLocationInChapters(allChapters, pdf.numPages, displayedPage, rawQuote);
    suppressNextClickRef.current = true;
    onSelectQuote({
      chapterIndex: loc.chapterIndex,
      blockIndex: loc.blockIndex,
      startOffset: loc.startOffset,
      endOffset: loc.endOffset,
      quote: rawQuote,
      fullBlockText: loc.fullBlockText,
      rect,
      spansBlocks: false,
    });
  }, [allChapters, displayedPage, onSelectQuote, pdf]);

  useEffect(() => {
    let timer = 0;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const host = surface.current;
        if (!host) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          onSelectQuote(null);
          return;
        }
        if (host.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          extractPdfSelection();
        }
      }, 140);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [extractPdfSelection, onSelectQuote]);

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
      const [file] = await pickNativeBookSources(['pdf'], false, isIosDevice());
      if (file) {
        try {
          attach(await file.read());
        } finally {
          if (file.importInboxId) {
            void finishDocumentImportInbox([file.importInboxId]).catch(() => {});
          }
        }
      }
    } catch {
      setError(translate("无法打开 PDF 原文件。"));
    } finally {
      setPicking(false);
    }
  };

  const handleSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    swiped.current = false;
    touchStart.current = event.pointerType === 'touch' && event.isPrimary && !isIosReaderBackEdge(event.clientX)
      ? { x: event.clientX, y: event.clientY, pointerId: event.pointerId, time: performance.now() }
      : null;
  };

  const handleSwipeEnd = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    touchStart.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    swiped.current = Math.hypot(dx, dy) > 12;
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    const direction = completedReaderSwipe(dx, dy, performance.now() - start.time);
    if (!hasSelection && direction) {
      setError('');
      requestPageTurn(direction, start.y);
    }
  };

  const totalPages = pdf?.numPages ?? 0;
  const visiblePageLabel = displayedPage === null ? undefined
    : translate("第 {page} / {total} 页", { page: displayedPage, total: totalPages });
  const overallPercent = displayedPage !== null && totalPages > 0
    ? ((displayedPage / totalPages) * 100).toFixed(1)
    : '0.0';

  return (
    <section
      className={`plip-safe-x relative flex min-h-0 flex-1 flex-col ${
        hasMacOverlayTitlebar()
          ? 'pt-[max(env(safe-area-inset-top,0px),16px)] sm:pt-[max(env(safe-area-inset-top,0px),24px)] pointer-fine:pt-9'
          : 'pt-[max(env(safe-area-inset-top,0px),16px)] sm:pt-[max(env(safe-area-inset-top,0px),24px)]'
      }`}
      aria-label={translate("PDF 原文件")}
    >
      {/* Floating Paper Running Header — the same chrome the ebook page uses. */}
      {!showHud && (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-[26] flex items-center justify-between gap-4 pt-[max(10px,env(safe-area-inset-top,0px))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))]">
          <span className="min-w-0 flex-1 truncate">{chapterTitle || book.title}</span>
          {(chapterTitle || book.title).trim() !== book.title.trim() && (
            <span className="hidden max-w-[44%] truncate opacity-75 sm:inline">{book.title}</span>
          )}
        </div>
      )}

      <div
        ref={viewport}
        className="relative mx-2 flex min-h-0 flex-1 [touch-action:pinch-zoom] items-center justify-center sm:mx-6"
        onPointerDown={handleSwipeStart}
        onPointerUp={handleSwipeEnd}
        onPointerCancel={() => { touchStart.current = null; }}
        onMouseUp={() => requestAnimationFrame(extractPdfSelection)}
        onTouchEnd={() => requestAnimationFrame(extractPdfSelection)}
        onClick={(event) => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          const selText = window.getSelection()?.toString().trim();
          if (selText) return;
          const annoEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-pdf-anno-id]');
          if (annoEl?.dataset.pdfAnnoId) {
            const anno = annotations.find((item) => item.id === annoEl.dataset.pdfAnnoId);
            if (anno) {
              event.stopPropagation();
              onClickAnnotation(anno, annoEl.getBoundingClientRect());
              return;
            }
          }
          if (displayedPage !== null && !swiped.current) onToggleHud();
        }}
      >
        {/* The sheet is what a page turn folds, so it is the element the paper
            animation captures and the one it slides back in. */}
        <div ref={paperSheet} data-paper-live="" className="relative flex min-h-0 flex-1 items-center justify-center">
          <div className={`flex w-full items-center justify-center gap-3 ${spread ? 'plip-pdf-spread' : ''}`}
            style={spread ? { ['--plip-pdf-spread-pages' as string]: '2' } : undefined}
          >
            <div ref={surface} className="plip-pdf-surface" aria-label={visiblePageLabel} hidden={displayedPage === null} />
            {hasFacing && (
              <div ref={facingSlot} className="plip-pdf-facing-slot" aria-hidden="true" />
            )}
          </div>
        </div>
        <div ref={paperHost} className="plip-paper-turn-host" aria-hidden="true" inert />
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

      {/* Floating Paper Running Footer — same chrome as the ebook page. */}
      {!showHud && displayedPage !== null && totalPages > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[26] flex items-center justify-between gap-2 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))]">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <PdfRunningClock />
            <span className="shrink-0 opacity-45">·</span>
            <span className="shrink-0 tabular-nums">
              {translate("第 {page}/{total} 页", { page: displayedPage, total: totalPages })}
            </span>
          </div>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onToggleHud();
            }}
            className="hidden shrink-0 cursor-pointer text-[10.5px] opacity-60 hover:text-[var(--plip-accent)] hover:opacity-100 sm:inline"
          >
            {translate("点击页面中央呼出菜单")}
          </button>
          <span className="shrink-0 font-medium tabular-nums">{overallPercent}%</span>
        </div>
      )}

      <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) attach(file);
      }} />
    </section>
  );
}
