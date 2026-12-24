import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type TouchEvent } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Annotation, BookMeta, ChapterData } from '../../types/book';
import { translate } from '../../lib/i18n';
import { finishDocumentImportInbox, hasMacOverlayTitlebar, isTauriApp, pickNativeBookSources } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isMobilePerfProfile, resolvePdfPixelDensity } from '../../lib/mobilePerf';
import { openPdfDocument } from '../../lib/parsers/pdfDocument';
import { getOriginalPdf, saveOriginalPdf } from '../../lib/storage/db';
import type { SelectionExtraction } from '../../lib/text/annotatedText';
import { ChevronLeft, ChevronRight } from '../icons/IconfontIcons';
import { isIosReaderBackEdge } from '../../hooks/useIosBackGesture';
import { pdfPositionForPage } from './pdfPageLocations';
import { createPdfPageRenderer } from './pdfPageRenderer';
import { beginPaperDrag, beginPaperSlide, beginPaperTurn, bouncePaperBoundary, cancelPaperSlide, clearPaperTurnHost, finishPaperTurn, pdfCanvasBitmap, runWithPdfPreview, warmPdfShellBitmap, type PaperDragController } from './paperTurn';
import { completedReaderSwipe, readerSwipeDirection } from './readerSwipe';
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
  pageFlipStyle?: 'curl' | 'slide';
  /** Single-hand tap anywhere outside the center band turns to the next page. */
  tapAnywhereNext?: boolean;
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

function gestureBlockedTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(
    target.closest('button, a, input, textarea, select, [data-pdf-anno-id]'),
  );
}

/** A drag that starts on a PDF text glyph is a selection, not a page turn. */
function pointerOnPdfGlyph(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(
    target.closest('.plip-pdf-text-layer span')?.textContent?.trim(),
  );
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
  book, allChapters, annotations, showHud,
  initialSource, getInitialPage, requestedPage, onPageChange, onTurnPage, onToggleHud, onClearPage,
  onSelectQuote, onClickAnnotation, spread = false, gutter = 0, pageFlipStyle = 'curl', tapAnywhereNext = false,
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
  const pageDrag = useRef<{ paper?: PaperDragController; dir?: 'next' | 'prev' } | null>(null);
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
    return createPdfPageRenderer(pdf, width, sizeRef.current.height || 1, density);
  }, [pdf, spread, gutter]);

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
  const previewBitmaps = useEffectEvent((dir: 'next' | 'prev'): string[] | undefined => {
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
  });

  const playPdfTurn = (dir: 'next' | 'prev', clientY?: number, fromDrag = false) => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (host && sheet && box && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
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
  };
  playExternalTurn.current = playPdfTurn;

  const requestPageTurn = (dir: 'next' | 'prev', clientY?: number, fromDrag = false) => {
    animatedTurn.current = true;
    playPdfTurn(dir, clientY, fromDrag);
    onTurnPage(dir === 'next' ? 1 : -1);
  };

  const startPdfDrag = useEffectEvent((dir: 'next' | 'prev', clientY: number): PaperDragController | undefined => {
    const host = paperHost.current;
    const sheet = paperSheet.current;
    const box = viewport.current;
    if (!host || !sheet || !box || displayedPageRef.current === null) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const preview = previewBitmaps(dir);
    const mobile = document.documentElement.hasAttribute('data-ios') ||
      window.matchMedia('(pointer: coarse)').matches;
    return runWithPdfPreview(preview, () => beginPaperDrag(host, sheet, box, dir, {
      style: pageFlipStyle,
      dual: Boolean(spread && hasFacing),
      mobile,
      clientY,
    }));
  });

  const atPdfBoundary = (dir: 'next' | 'prev') => {
    const current = displayedPageRef.current;
    if (current === null) return true;
    const count = pdfCountRef.current;
    return dir === 'prev' ? current <= 1 : count > 0 && current >= count;
  };

  // The trackpad follows the leaf, like the ebook. One flick still turns a
  // single page: the tail after a commit is absorbed instead of starting again.
  const wheelGesture = useRef({
    lastAt: 0,
    delta: 0,
    turnedDirection: 0,
    paper: undefined as PaperDragController | undefined,
    dir: undefined as 'next' | 'prev' | undefined,
    progress: 0,
    idleTimer: 0,
    velocity: 0,
  });
  const turnFromGesture = useEffectEvent((direction: number, clientY: number, fromDrag = false) => {
    const dir: 'next' | 'prev' = direction > 0 ? 'next' : 'prev';
    if (atPdfBoundary(dir)) {
      bouncePaperBoundary(paperSheet.current, dir);
      return;
    }
    setError('');
    requestPageTurn(dir, clientY, fromDrag);
  });
  const settleWheel = useEffectEvent((commit: boolean, clientY: number) => {
    const gesture = wheelGesture.current;
    if (gesture.idleTimer) {
      window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = 0;
    }
    const paper = gesture.paper;
    const dir = gesture.dir;
    gesture.paper = undefined;
    gesture.dir = undefined;
    const velocity = gesture.velocity;
    gesture.velocity = 0;
    gesture.progress = 0;
    gesture.delta = 0;
    if (!paper || !dir) return;
    const useDrag = paper.release(commit, Math.max(0, velocity));
    if (!commit) {
      gesture.turnedDirection = 0;
      return;
    }
    gesture.turnedDirection = dir === 'next' ? 1 : -1;
    gesture.lastAt = performance.now();
    turnFromGesture(gesture.turnedDirection, clientY, useDrag);
  });

  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const gesture = wheelGesture.current;
      const now = performance.now();
      const primary = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (primary === 0) return;
      const direction = Math.sign(primary);
      if (!gesture.paper && now - gesture.lastAt > 180) {
        gesture.delta = 0;
        gesture.turnedDirection = 0;
      }
      gesture.lastAt = now;
      if (gesture.paper && gesture.dir) {
        const signed = gesture.dir === 'next' ? primary : -primary;
        const span = Math.max(220, Math.min((node.clientWidth || 800) * 0.5, 440));
        const next = gesture.progress + signed / span;
        if (next <= 0 && signed < -1) {
          settleWheel(false, event.clientY);
          return;
        }
        gesture.progress = Math.min(0.96, Math.max(0, next));
        gesture.velocity = gesture.velocity * 0.45 + signed * 0.55;
        gesture.paper.move(gesture.progress, event.clientY);
        if (gesture.progress >= 0.72) {
          settleWheel(true, event.clientY);
          return;
        }
        if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
        gesture.idleTimer = window.setTimeout(() => settleWheel(gesture.progress >= 0.18, event.clientY), 90);
        return;
      }
      if (direction === gesture.turnedDirection) return;
      if (Math.sign(gesture.delta) !== direction) gesture.delta = 0;
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1;
      gesture.delta += primary * units;
      if (Math.abs(gesture.delta) < 10) return;
      const dir: 'next' | 'prev' = direction > 0 ? 'next' : 'prev';
      if (atPdfBoundary(dir)) {
        gesture.turnedDirection = direction;
        gesture.delta = 0;
        bouncePaperBoundary(paperSheet.current, dir);
        return;
      }
      const paper = startPdfDrag(dir, event.clientY);
      if (!paper) {
        if (Math.abs(gesture.delta) < 32) return;
        gesture.turnedDirection = direction;
        gesture.delta = 0;
        turnFromGesture(direction, event.clientY);
        return;
      }
      gesture.paper = paper;
      gesture.dir = dir;
      gesture.progress = Math.min(0.24, Math.abs(gesture.delta) / 220);
      gesture.delta = 0;
      paper.move(gesture.progress, event.clientY);
      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = window.setTimeout(() => settleWheel(gesture.progress >= 0.18, event.clientY), 90);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      node.removeEventListener('wheel', onWheel);
      const gesture = wheelGesture.current;
      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.paper?.release(false);
      gesture.paper = undefined;
    };
  }, []);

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

    renderer.keepNear(page, spread ? 3 : 2);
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
  }, [applyPageAnnotationHighlights, page, pdf, renderer, spread, viewportVersion]);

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

  const touchSwipe = useRef<{ x: number; y: number; id: number; time: number; dir?: 'next' | 'prev'; paper?: PaperDragController } | null>(null);
  const swipeClickUntil = useRef(0);

  const handleTouchSwipeStart = (event: TouchEvent<HTMLDivElement>) => {
    touchSwipe.current?.paper?.release(false);
    touchSwipe.current = null;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (gestureBlockedTarget(event.target) || isIosReaderBackEdge(touch.clientX)) return;
    touchSwipe.current = { x: touch.clientX, y: touch.clientY, id: touch.identifier, time: performance.now() };
  };

  const handleTouchSwipeMove = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchSwipe.current;
    if (!start) return;
    if (event.touches.length !== 1) {
      start.paper?.release(false);
      touchSwipe.current = null;
      return;
    }
    const touch = Array.from(event.touches).find((item) => item.identifier === start.id);
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (!start.dir) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      start.dir = direction;
      start.paper = atPdfBoundary(direction) ? undefined : startPdfDrag(direction, start.y);
    }
    if (!start.paper) return;
    const width = paperSheet.current?.clientWidth || 400;
    const progress = Math.max(0, start.dir === 'next' ? -dx : dx) / Math.max(180, width * 0.9);
    start.paper.move(Math.min(0.96, progress), touch.clientY);
  };

  const handleTouchSwipeEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchSwipe.current;
    touchSwipe.current = null;
    requestAnimationFrame(extractPdfSelection);
    if (!start) return;
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === start.id);
    if (!touch || event.touches.length > 0) {
      start.paper?.release(false);
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const moved = Math.hypot(dx, dy) > 12;
    if (moved) {
      swiped.current = true;
      swipeClickUntil.current = performance.now() + 320;
    }
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    const direction = completedReaderSwipe(dx, dy, performance.now() - start.time);
    if (start.paper) {
      const commit = !hasSelection && direction === start.dir;
      const useDrag = start.paper.release(commit);
      if (commit && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y, useDrag);
      return;
    }
    if (!hasSelection && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y);
  };

  const handleTouchSwipeCancel = () => {
    touchSwipe.current?.paper?.release(false);
    touchSwipe.current = null;
  };

  const handleSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    swiped.current = false;
    pageDrag.current?.paper?.release(false);
    pageDrag.current = null;
    if (gestureBlockedTarget(event.target)) {
      touchStart.current = null;
      return;
    }
    // A mouse or pen drag turns the page the way the ebook does, unless it
    // starts on a glyph, where the drag is selecting text.
    const mouse = (event.pointerType === 'mouse' || event.pointerType === 'pen')
      && event.button === 0
      && !event.shiftKey
      && !pointerOnPdfGlyph(event.target);
    if (!mouse) {
      touchStart.current = null;
      return;
    }
    touchStart.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId, time: performance.now() };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleSwipeMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    let drag = pageDrag.current;
    if (!drag) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      drag = {
        dir: direction,
        paper: atPdfBoundary(direction) ? undefined : startPdfDrag(direction, start.y),
      };
      pageDrag.current = drag;
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }
    if (!drag.paper || !drag.dir) return;
    const width = paperSheet.current?.clientWidth || 800;
    const progress = Math.max(0, drag.dir === 'next' ? -dx : dx) / Math.max(220, width);
    drag.paper.move(Math.min(0.98, progress), event.clientY);
  };

  const releaseSwipeCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSwipeEnd = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    touchStart.current = null;
    releaseSwipeCapture(event);
    const drag = pageDrag.current;
    pageDrag.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    swiped.current = Math.hypot(dx, dy) > 12;
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    const direction = completedReaderSwipe(dx, dy, performance.now() - start.time);
    if (drag?.paper) {
      const commit = !hasSelection && direction === drag.dir;
      const useDrag = drag.paper.release(commit);
      if (commit && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y, useDrag);
      return;
    }
    if (!hasSelection && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y);
  };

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
        onPointerCancel={(event) => {
          touchStart.current = null;
          pageDrag.current?.paper?.release(false);
          pageDrag.current = null;
          releaseSwipeCapture(event);
        }}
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
          if (performance.now() < swipeClickUntil.current) {
            swipeClickUntil.current = 0;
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
          if (displayedPage === null || swiped.current || gestureBlockedTarget(event.target)) return;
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
              hasMacOverlayTitlebar()
                ? 'pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+10px),12px)] sm:pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+12px),16px)] pointer-fine:pt-10'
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
            }} disabled={picking} className="cursor-pointer rounded-full bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--plip-accent)]">
              {translate("选择 PDF 原文件")}
            </button>
          </div>
        )}
            </div>
          </div>
        </div>
        <div ref={paperHost} className="plip-paper-turn-host" aria-hidden="true" inert />
      </div>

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
            className="hidden pointer-fine:lg:flex absolute left-[max(0.625rem,env(safe-area-inset-left,0px))] lg:left-[max(0.75rem,env(safe-area-inset-left,0px))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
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
            className="hidden pointer-fine:lg:flex absolute right-[max(3.5rem,calc(env(safe-area-inset-right,0px)+3.5rem))] lg:right-[max(3.75rem,calc(env(safe-area-inset-right,0px)+3.75rem))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </>
      )}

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
