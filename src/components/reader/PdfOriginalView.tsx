import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AiSettings, Annotation, BookMeta, ChapterData, PageFlipStyle } from '../../types/book';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { finishDocumentImportInbox, hasDesktopOverlayTitlebar, isTauriApp, pickNativeBookSources } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isMotionReduced } from '../../lib/eink';
import { isLowMemoryPerfProfile, isMobilePerfProfile, resolvePdfPixelDensity } from '../../lib/mobilePerf';
import { openPdfDocument } from '../../lib/parsers/pdfDocument';
import { getOriginalPdf, saveOriginalPdf } from '../../lib/storage/db';
import type { SelectionExtraction } from '../../lib/text/annotatedText';
import { getCachedPdfPageOcr, recognizePdfCanvasOcr, renderOcrLinesIntoTextLayer } from '../../lib/ai/pdfOcr';
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Maximize2, Sparkles } from '../icons/IconfontIcons';
import { pdfPositionForPage } from './pdfPageLocations';
import { findQuoteLocationInChapters, normalizePdfQuoteForMatch } from './pdfQuoteMatch';
import { createPdfPageRenderer } from './pdfPageRenderer';
import { ReaderClock } from './readerParts';
import { beginPaperDrag, beginPaperSlide, beginPaperTurn, cancelPaperSlide, clearPaperTurnHost, finishPaperTurn, pdfCanvasBitmap, runWithPdfPreview, warmPdfShellBitmap, type PaperDragController } from './paperTurn';
import { isPdfGestureBlockedTarget, usePdfPageGestures } from './hooks/usePdfPageGestures';
import { scheduleIdleWork } from '../../lib/utils/idleWork';

export interface PdfOriginalSelection extends SelectionExtraction {
  chapterIndex: number;
}

interface PdfOriginalViewProps {
  book: BookMeta;
  allChapters: ChapterData[];
  annotations: Annotation[];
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
  /** Space between the two pages, matching the ebook's column gutter. */
  gutter?: number;
  /** The same page-flip effect the ebook reader uses, so the PDF turns like it. */
  pageFlipStyle?: PageFlipStyle;
  /** Single-hand tap anywhere outside the center band turns to the next page. */
  tapAnywhereNext?: boolean;
  /** Automatically crop outer white margins on PDF pages. */
  autoCrop?: boolean;
  onToggleAutoCrop?: () => void;
  aiSettings?: AiSettings;
  onToast?: (message: string) => void;
}

export default function PdfOriginalView({
  book, allChapters, annotations, showHud,
  initialSource, getInitialPage, requestedPage, onPageChange, onTurnPage, onToggleHud, onClearPage,
  onSelectQuote, onClickAnnotation, spread = false, gutter = 0, pageFlipStyle = 'curl', tapAnywhereNext = false,
  autoCrop = false, onToggleAutoCrop, aiSettings, onToast,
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
  const pdfCountRef = useRef(0);
  const animatedTurn = useRef(false);
  const playExternalTurn = useRef<(dir: 'next' | 'prev') => void>(() => {});
  const frame = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(() => initialSource && 'error' in initialSource ? translate("无法打开 PDF 原文件。") : '');
  const [picking, setPicking] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrReadyPage, setOcrReadyPage] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const facingSlot = useRef<HTMLDivElement>(null);
  // The page-flip animation plays in its own layer above the page. It captures
  // the page that is leaving as a bitmap, so the real DOM nodes never move and
  // the reader keeps working exactly as it did before.
  const paperHost = useRef<HTMLDivElement>(null);
  const paperSheet = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const onDisplayPage = useEffectEvent(onPageChange);
  const resolveOpeningPage = useEffectEvent((pageCount: number) =>
    requestedPage?.(pageCount) ?? initialPage.current(pageCount),
  );
  // The renderer stays alive for the whole document. A viewport change (mobile
  // URL bar, rotation) resizes it in place instead of throwing away every
  // rendered page and re-rasterizing the whole PDF.
  // In a spread each page shares the width with the same center gutter the
  // ebook columns use, so the renderer is sized for one page after that gap.
  const spreadGutter = spread ? Math.max(0, gutter) : 0;
  const rendererWidth = spread
    ? Math.max(1, (size.width - spreadGutter) / 2)
    : size.width || 1;
  // The renderer stays alive for the whole document. Recreating it while a
  // page is still rendering makes pdf.js fail on that page, so a viewport
  // change resizes the renderer in place instead. The size at hand is kept in
  // a ref so the renderer can be born with a sensible one.
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const renderer = useMemo(() => {
    if (!pdf) return null;
    const density = resolvePdfPixelDensity(window.devicePixelRatio || 1, isMobilePerfProfile());
    const width = spread
      ? Math.max(1, (sizeRef.current.width - Math.max(0, gutter)) / 2)
      : sizeRef.current.width || 1;
    return createPdfPageRenderer(pdf, width, sizeRef.current.height || 1, density, autoCrop);
  }, [pdf, spread, gutter]);

  // A viewport change or auto-crop toggle invalidates the pages drawn at the old size,
  // so the page on screen has to be presented again once the resize is done.
  const [viewportVersion, setViewportVersion] = useState(0);
  useEffect(() => {
    if (!renderer || size.width <= 0 || size.height <= 0) return;
    const density = resolvePdfPixelDensity(window.devicePixelRatio || 1, isMobilePerfProfile());
    void renderer.updateViewport(rendererWidth, size.height, density, autoCrop).then((stale) => {
      if (stale.length > 0) setViewportVersion((version) => version + 1);
    });
  }, [autoCrop, renderer, rendererWidth, size.height]);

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
      const next = Math.min(pdf.numPages, Math.max(1, requestedPage(pdf.numPages)));
      const stride = spread ? 2 : 1;
      const delta = next - page;
      const ownTurn = animatedTurn.current;
      animatedTurn.current = false;
      // Keyboard and the bottom pager turn the page without going through the
      // gesture. Play the same curl, but only for a single step — a chapter
      // jump should land, not leaf through every page in between.
      if (!ownTurn && delta !== 0 && Math.abs(delta) <= stride && displayedPageRef.current !== null) {
        playExternalTurn.current(delta > 0 ? 'next' : 'prev');
      }
      setError('');
      setPage(next);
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
      const q = normalizePdfQuoteForMatch(anno.quote);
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
  const applyPageAnnotationHighlightsEvent = useEffectEvent(applyPageAnnotationHighlights);
  const annotationById = useMemo(() => new Map(annotations.map((item) => [item.id, item])), [annotations]);

  // A book spread shows the page and its facing page side by side. Page 1
  // stands alone on the right, like the opening page of a printed book.
  const facingPage = spread && pdf ? page + 1 : 0;
  const hasFacing = spread && pdf ? facingPage <= pdf.numPages : false;

  // The turn is remembered until the incoming page is really on screen: the
  // outgoing sheet is captured now, and the turn settles once the new page has
  // replaced it — exactly like the ebook reader's own turn.
  const [turn, setTurn] = useState<{ dir: 'next' | 'prev'; seq: number; from: number } | null>(null);
  const turnSequence = useRef(0);
  const settleTurn = useEffectEvent(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box) return;
    finishPaperTurn(host, sheet, box);
  });

  pdfCountRef.current = pdf?.numPages ?? 0;

  const pdfInkFilter = () => {
    const canvas = viewport.current?.querySelector('canvas');
    const filter = canvas ? getComputedStyle(canvas).filter : 'none';
    return filter && filter !== 'none' ? filter : 'none';
  };

  // The next spread is not in the document yet. Its canvases are already
  // rasterized, so the curl can show them under the leaf the way the ebook
  // shows the next columns.
  const previewBitmaps = useCallback((dir: 'next' | 'prev'): string[] | undefined => {
    if (!renderer || !pdf) return undefined;
    const current = displayedPageRef.current ?? page;
    const stride = spread ? 2 : 1;
    const start = dir === 'next' ? current + stride : current - stride;
    const wanted = (spread ? [start, start + 1] : [start]).filter(index => index >= 1 && index <= pdf.numPages);
    if (!wanted.length) return undefined;
    const filter = pdfInkFilter();
    const urls: string[] = [];
    for (const index of wanted) {
      const entry = renderer.get(index);
      if (!entry.rendered) return undefined;
      const url = pdfCanvasBitmap(entry.canvas, filter);
      if (!url) return undefined;
      urls.push(url);
    }
    return urls;
  }, [page, pdf, renderer, spread]);

  const playPdfTurn = useCallback((dir: 'next' | 'prev', clientY?: number, fromDrag = false) => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (host && sheet && box && pageFlipStyle !== 'none' && !isMotionReduced()) {
      if (!fromDrag) {
        const preview = previewBitmaps(dir);
        const mobile = document.documentElement.hasAttribute('data-ios') ||
          window.matchMedia('(pointer: coarse)').matches;
        runWithPdfPreview(preview, () => {
          if (pageFlipStyle === 'slide') beginPaperSlide(host, sheet, box, dir);
          else beginPaperTurn(host, sheet, box, dir, Boolean(spread && hasFacing), clientY, mobile);
        });
      }
      setTurn({ dir, seq: ++turnSequence.current, from: displayedPageRef.current ?? page });
    }
  }, [hasFacing, page, pageFlipStyle, previewBitmaps, spread]);
  playExternalTurn.current = playPdfTurn;

  const requestPageTurn = useCallback((dir: 'next' | 'prev', clientY?: number, fromDrag = false) => {
    animatedTurn.current = true;
    playPdfTurn(dir, clientY, fromDrag);
    onTurnPage(dir === 'next' ? 1 : -1);
  }, [onTurnPage, playPdfTurn]);

  const startPdfDrag = useCallback((dir: 'next' | 'prev', clientY: number): PaperDragController | undefined => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box || displayedPageRef.current === null) return;
    if (pageFlipStyle === 'none' || isMotionReduced()) return;
    const preview = previewBitmaps(dir);
    const mobile = document.documentElement.hasAttribute('data-ios') ||
      window.matchMedia('(pointer: coarse)').matches;
    return runWithPdfPreview(preview, () => beginPaperDrag(host, sheet, box, dir, {
      style: pageFlipStyle,
      dual: Boolean(spread && hasFacing),
      mobile,
      clientY,
    }));
  }, [hasFacing, pageFlipStyle, previewBitmaps, spread]);

  useLayoutEffect(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    if (!host || !sheet) return;
    return () => {
      cancelPaperSlide(sheet);
      clearPaperTurnHost(host);
    };
  }, []);

  useLayoutEffect(() => {
    const target = surface.current;
    if (!pdf || !renderer || !target) return;
    let active = true;
    let warmFrame = 0;

    renderer.keepNear(page, isLowMemoryPerfProfile() ? 1 : spread ? 3 : 2);
    const entry = renderer.get(page);
    const present = () => {
      if (!active) return;
      const previous = displayedPageRef.current;
      if (target.firstChild !== entry.element) target.replaceChildren(entry.element);
      applyPageAnnotationHighlightsEvent(entry.textLayer, page);
      if (previous !== page) onDisplayPage(page, pdf.numPages, previous === null);
      displayedPageRef.current = page;
      setDisplayedPage(page);
      setOcrReadyPage(entry.textLayer.dataset.ocrLayer === 'true' ? page : null);
      // Automatically hydrate any cached OCR text layer for scanned pages.
      if (entry.textLayer.textContent?.trim().length === 0) {
        void getCachedPdfPageOcr(book.id, page, autoCrop).then((cached) => {
          if (!active || !cached || cached.lines.length === 0) return;
          renderOcrLinesIntoTextLayer(entry.textLayer, cached.lines);
          applyPageAnnotationHighlightsEvent(entry.textLayer, page);
          setOcrReadyPage(page);
        });
      }
      // The page is on screen, so an earlier failure no longer counts.
      setError('');

      // The visible page takes priority. Warm the nearest pages after it is ready.
      warmFrame = requestAnimationFrame(() => {
        // A spread turns two pages, so the curl needs the spread after this
        // one, not only the page beside the one on screen.
        const stride = spread ? 2 : 1;
        const neighbors = [page + stride, page + stride + 1, page - stride, page - stride + 1]
          .filter((index, position, all) => index >= 1 && index <= pdf.numPages && index !== page && all.indexOf(index) === position);
        void (async () => {
          for (const index of neighbors) {
            if (!active) return;
            const upcoming = renderer.get(index);
            await upcoming.ready.catch(() => {});
            if (!active) return;
            if (!upcoming.rendered) continue;
            pdfCanvasBitmap(upcoming.canvas, pdfInkFilter());
          }
        })();
        // The next turn folds the page that is on screen. Flattening it to a
        // bitmap takes a few milliseconds, so it happens here rather than
        // under the pointer on the turn itself.
        scheduleIdleWork(() => {
          warmPdfShellBitmap(entry.element);
          const facing = facingSlot.current?.querySelector<HTMLElement>('.plip-pdf-page-shell');
          warmPdfShellBitmap(facing);
        });
      });
    };
    if (entry.rendered) present();
    else void entry.ready.then(present, () => {
      if (!active) return;
      setError(translate("无法显示 PDF 第 {page} 页", { page }));
      setTurn(null);
    });

    return () => {
      active = false;
      cancelAnimationFrame(warmFrame);
    };
  }, [page, pdf, renderer, spread, viewportVersion]);

  // The curl picture is added outside React, and the class that hides the real
  // spread is wiped on every render. Put it back before paint, and drop a curl
  // whose animation has already stopped so it cannot sit on the new page.
  useLayoutEffect(() => {
    const host = paperHost.current;
    const live = paperSheet.current?.querySelector<HTMLElement>('[data-paper-live]');
    if (!live) return;
    const stage = host?.querySelector<HTMLElement>('[data-pdf-turn]') ?? null;
    // Once the curl has landed, the real pages paint under the cover. Putting
    // the hold back would hide them again until the cover is removed.
    const landed = stage?.hasAttribute('data-pdf-landed') ?? false;
    live.classList.toggle('plip-pdf-turn-hold', Boolean(stage) && !landed);
    if (!stage || !host || landed || stage.dataset.playing !== 'true') return;
    if (!stage.classList.contains('plip-paper-stage')) return;
    const tick = Number(stage.dataset.curlTick || 0);
    if (!tick || performance.now() - tick < 500) return;
    clearPaperTurnHost(host);
    live.classList.remove('plip-pdf-turn-hold');
  });

  // Once the new page is on screen the captured outgoing sheet is played and
  // then swept away, so nothing is left in the host for the next turn.
  useLayoutEffect(() => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box) return;
    if (!turn) {
      cancelPaperSlide(sheet);
      clearPaperTurnHost(host);
      return;
    }
    // The leaf stays posed over the page it left until that page has actually
    // been replaced. Settling earlier curls the old page and reveals itself.
    if (displayedPage === null || displayedPage === turn.from || displayedPage !== page) return;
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
      applyPageAnnotationHighlightsEvent(entry.textLayer, facingPage);
      if (slot.firstChild !== entry.element) slot.replaceChildren(entry.element);
      if (entry.textLayer.textContent?.trim().length === 0) {
        void getCachedPdfPageOcr(book.id, facingPage, autoCrop).then((cached) => {
          if (!active || !cached || cached.lines.length === 0) return;
          renderOcrLinesIntoTextLayer(entry.textLayer, cached.lines);
          applyPageAnnotationHighlightsEvent(entry.textLayer, facingPage);
        });
      }
    };
    if (entry.rendered) mount();
    else void entry.ready.then(mount, () => {});
    return () => {
      active = false;
      slot.replaceChildren();
    };
  }, [autoCrop, book.id, facingPage, hasFacing, pdf, renderer, viewportVersion]);

  // Re-apply highlights on both primary and facing pages when annotations change without remounting canvases.
  useEffect(() => {
    if (!displayedPage) return;
    const textLayerEl = surface.current?.querySelector<HTMLDivElement>('.plip-pdf-text-layer') ?? null;
    applyPageAnnotationHighlights(textLayerEl, displayedPage);
    if (hasFacing && facingPage > 0) {
      const facingTextLayerEl = facingSlot.current?.querySelector<HTMLDivElement>('.plip-pdf-text-layer') ?? null;
      applyPageAnnotationHighlights(facingTextLayerEl, facingPage);
    }
  }, [annotations, applyPageAnnotationHighlights, displayedPage, facingPage, hasFacing]);

  const extractPdfSelection = useCallback(() => {
    const primaryHost = surface.current;
    const facingHost = facingSlot.current;
    if ((!primaryHost && !facingHost) || !pdf || displayedPage === null) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      onSelectQuote(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const inPrimary = Boolean(primaryHost?.contains(range.commonAncestorContainer));
    const inFacing = Boolean(hasFacing && facingHost?.contains(range.commonAncestorContainer));
    if (!inPrimary && !inFacing) return;
    const rawQuote = sel.toString().replace(/\s+/g, ' ').trim();
    if (!rawQuote) {
      onSelectQuote(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const targetPage = inFacing && facingPage > 0 ? facingPage : displayedPage;
    const loc = findQuoteLocationInChapters(allChapters, pdf.numPages, targetPage, rawQuote);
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
  }, [allChapters, displayedPage, facingPage, hasFacing, onSelectQuote, pdf]);

  useEffect(() => {
    let timer = 0;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const primaryHost = surface.current;
        const facingHost = facingSlot.current;
        if (!primaryHost && !facingHost) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          onSelectQuote(null);
          return;
        }
        const ancestor = sel.getRangeAt(0).commonAncestorContainer;
        if (primaryHost?.contains(ancestor) || (hasFacing && facingHost?.contains(ancestor))) {
          extractPdfSelection();
        }
      }, 140);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [extractPdfSelection, hasFacing, onSelectQuote]);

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

  const clearError = useCallback(() => setError(''), []);
  const {
    swipedRef,
    swipeClickUntilRef,
    turnFromGesture,
    handleTouchSwipeStart,
    handleTouchSwipeMove,
    handleTouchSwipeEnd,
    handleTouchSwipeCancel,
    handleSwipeStart,
    handleSwipeMove,
    handleSwipeEnd,
    handleSwipeCancel,
  } = usePdfPageGestures({
    frameRef: frame,
    paperSheetRef: paperSheet,
    displayedPageRef,
    pdfCountRef,
    startPdfDrag,
    requestPageTurn,
    extractPdfSelection,
    onClearError: clearError,
  });

  const handleRunPageOcr = useCallback(async () => {
    if (!renderer || !displayedPage || ocrRunning) return;
    const primaryEntry = renderer.get(displayedPage);
    if (!primaryEntry.rendered || primaryEntry.canvas.width === 0) return;

    const targets: Array<{ page: number; entry: typeof primaryEntry }> = [
      { page: displayedPage, entry: primaryEntry },
    ];
    if (hasFacing && facingPage > 0) {
      const facingEntry = renderer.get(facingPage);
      if (facingEntry.rendered && facingEntry.canvas.width > 0) {
        targets.push({ page: facingPage, entry: facingEntry });
      }
    }

    triggerHaptic('selection');
    setOcrRunning(true);
    try {
      const results = await Promise.all(
        targets.map(async (target) => ({
          ...target,
          result: await recognizePdfCanvasOcr(book.id, target.page, target.entry.canvas, aiSettings, {
            autoCrop,
            isPrivate: Boolean(book.isPrivate),
            language: book.language,
          }),
        })),
      );

      let totalLines = 0;
      let primaryReady = false;
      for (const item of results) {
        if (item.result.lines.length > 0) {
          renderOcrLinesIntoTextLayer(item.entry.textLayer, item.result.lines);
          applyPageAnnotationHighlights(item.entry.textLayer, item.page);
          totalLines += item.result.lines.length;
          if (item.page === displayedPage) primaryReady = true;
        }
      }

      if (totalLines === 0) {
        onToast?.(translate('未在本页识别到可提取的文字'));
      } else {
        if (primaryReady || targets.length > 1) {
          setOcrReadyPage(displayedPage);
        }
        triggerHaptic('success');
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'PRIVATE_BOOK_NO_CLOUD_OCR') {
        onToast?.(translate('私密书籍不会上传到云端模型进行 OCR 识字'));
      } else if (code === 'NO_OCR_ENGINE') {
        onToast?.(translate('当前平台需在「设置 → AI」配置支持视觉的模型后才能使用扫描页 OCR'));
      } else {
        onToast?.(translate('OCR 识别失败，请重试'));
      }
    } finally {
      setOcrRunning(false);
    }
  }, [aiSettings, applyPageAnnotationHighlights, autoCrop, book.id, book.isPrivate, book.language, displayedPage, facingPage, hasFacing, ocrRunning, onToast, renderer]);

  const totalPages = pdf?.numPages ?? 0;
  const visiblePageLabel = displayedPage === null ? undefined
    : translate("第 {page} / {total} 页", { page: displayedPage, total: totalPages });
  const overallPercent = displayedPage !== null && totalPages > 0
    ? ((displayedPage / totalPages) * 100).toFixed(1)
    : '0.0';

  return (
    <section
      className="relative flex min-h-0 flex-1 flex-col"
      aria-label={translate("PDF 原文件")}
    >
      <div
        ref={frame}
        className="relative flex min-h-0 flex-1 flex-col [touch-action:pinch-zoom]"
        onPointerDown={handleSwipeStart}
        onPointerMove={handleSwipeMove}
        onPointerUp={handleSwipeEnd}
        onPointerCancel={handleSwipeCancel}
        onTouchStart={handleTouchSwipeStart}
        onTouchMove={handleTouchSwipeMove}
        onTouchEnd={handleTouchSwipeEnd}
        onTouchCancel={handleTouchSwipeCancel}
        onMouseUp={() => requestAnimationFrame(extractPdfSelection)}
        onClick={(event) => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          if (performance.now() < swipeClickUntilRef.current) {
            swipeClickUntilRef.current = 0;
            return;
          }
          const selText = window.getSelection()?.toString().trim();
          if (selText) return;
          const annoEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-pdf-anno-id]');
          if (annoEl?.dataset.pdfAnnoId) {
            const anno = annotationById.get(annoEl.dataset.pdfAnnoId);
            if (anno) {
              event.stopPropagation();
              onClickAnnotation(anno, annoEl.getBoundingClientRect());
              return;
            }
          }
          if (displayedPage === null || swipedRef.current || isPdfGestureBlockedTarget(event.target)) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const relX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
          if (tapAnywhereNext) {
            if (relX > 0.36 && relX < 0.64) onToggleHud();
            else turnFromGesture(1, event.clientY);
            return;
          }
          if (relX < 0.28) turnFromGesture(-1, event.clientY);
          else if (relX > 0.72) turnFromGesture(1, event.clientY);
          else onToggleHud();
        }}
      >
        {/* The sheet matches the full reading viewport from top edge to bottom
            edge, so the curl crease and shadow include the top margin too. */}
        <div ref={paperSheet} className="relative flex min-h-0 flex-1">
          <div
            data-paper-live=""
            className={`plip-page-gutter plip-gutter plip-paged-gutter relative flex min-h-0 flex-1 ${
              hasDesktopOverlayTitlebar()
                ? 'pt-10'
                : 'pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+10px),12px)] sm:pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+12px),16px)]'
            }`}
          >
            <div ref={viewport} className="relative flex min-h-0 flex-1 items-center justify-center">
          <div className={`flex w-full items-center justify-center ${spread ? 'plip-pdf-spread' : ''}`}
            style={spread ? { ['--plip-pdf-spread-pages' as string]: '2', gap: `${spreadGutter}px` } : undefined}
          >
            <div ref={surface} className="plip-pdf-surface" aria-label={visiblePageLabel} hidden={displayedPage === null} />
            {hasFacing && (
              <div ref={facingSlot} className="plip-pdf-facing-slot" aria-hidden="true" />
            )}
          </div>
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
            }} disabled={picking} className="cursor-pointer rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent-soft-solid)] px-3.5 py-1.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]">
              {translate("选择 PDF 原文件")}
            </button>
          </div>
        )}
            </div>
          </div>
        </div>
        <div ref={paperHost} className="plip-paper-turn-host" aria-hidden="true" inert />
      </div>

      {displayedPage !== null && showHud && (
        <div
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          className="plip-reader-chrome absolute right-[max(12px,env(safe-area-inset-right,0px))] top-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+56px)] z-[var(--plip-z-hud)] flex items-center gap-1.5"
        >
          {onToggleAutoCrop && (
            <button
              type="button"
              aria-pressed={autoCrop}
              onClick={() => {
                triggerHaptic('selection');
                onToggleAutoCrop();
              }}
              className={`plip-nav-hit relative inline-flex h-7 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-3 text-[11.5px] font-medium transition cursor-pointer ${
                autoCrop
                  ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
                  : 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-shadow)] hover:bg-[var(--plip-surface-hover)]'
              }`}
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
              <span>{translate('切白边')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={ocrRunning}
            onClick={() => void handleRunPageOcr()}
            className={`plip-nav-hit relative inline-flex h-7 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-3 text-[11.5px] font-medium transition cursor-pointer disabled:opacity-60 ${
              ocrReadyPage === displayedPage
                ? 'bg-[var(--plip-success)] text-[var(--plip-on-accent)]'
                : 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-shadow)] hover:bg-[var(--plip-surface-hover)]'
            }`}
          >
            {ocrRunning ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : ocrReadyPage === displayedPage ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Sparkles className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
            )}
            <span>{ocrRunning ? translate('识别中…') : translate('OCR 识字')}</span>
          </button>
        </div>
      )}

      {displayedPage !== null && (
        <>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              requestPageTurn('prev', event.clientY);
            }}
            disabled={displayedPage <= 1}
            title={translate('上一页')}
            aria-label={translate('上一页')}
            className="hidden pointer-fine:lg:flex absolute left-[max(0.625rem,env(safe-area-inset-left,0px))] lg:left-[max(0.75rem,env(safe-area-inset-left,0px))] top-1/2 z-[var(--plip-z-hud)] -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              requestPageTurn('next', event.clientY);
            }}
            disabled={displayedPage >= totalPages}
            title={translate('下一页')}
            aria-label={translate('下一页')}
            className="hidden pointer-fine:lg:flex absolute right-[max(3.5rem,calc(env(safe-area-inset-right,0px)+3.5rem))] lg:right-[max(3.75rem,calc(env(safe-area-inset-right,0px)+3.75rem))] top-1/2 z-[var(--plip-z-hud)] -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </>
      )}

      {/* Floating Paper Running Footer — same chrome as the ebook page. */}
      {!showHud && displayedPage !== null && totalPages > 0 && (
        <div className="plip-reader-footer pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-sticky)] flex items-center justify-between gap-2 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))]">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <ReaderClock />
            <span className="shrink-0 opacity-45">·</span>
            <span className="shrink-0 tabular-nums">
              {translate("第 {page}/{total} 页", { page: displayedPage, total: totalPages })}
            </span>
          </div>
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
