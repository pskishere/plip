import { useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useMotionClosing } from '../common/MotionPresence';
import {
  playReaderCollapse,
  playReaderExpand,
  type BookLaunchOrigin,
  type ReaderFlightHandle,
} from '../../lib/reader/readerExpandMotion';

export interface ReaderMotionScreenProps {
  bookId: string;
  /** Incremented each time a reader session opens (or unparks) so re-opening mid-exit replays cleanly. */
  openSeq: number;
  /** Video readers keep the quiet rise/fade transition so the floating video picture stays undisturbed. */
  quiet: boolean;
  /** Reader is parked behind the shelf while a desktop video continues playing. */
  parked: boolean;
  launchOriginRef: RefObject<BookLaunchOrigin | null>;
  backstageRef: RefObject<HTMLDivElement | null>;
  flightHostRef: RefObject<HTMLDivElement | null>;
  'data-ios-back-screen'?: string;
  'data-paper'?: string;
  'data-paper-texture'?: string;
  'data-dark-paper'?: string;
  'data-motion-state'?: string;
  inert?: boolean;
  'aria-hidden'?: boolean;
  style?: CSSProperties;
  className?: string;
  children: ReactNode;
}

/**
 * Full-screen reader layer managed inside `<ScreenPresence>`.
 *
 * Drives the reading-page expand (from the tapped book cover on open) and
 * collapse (back into the book cover on close) via WAAPI inside `useLayoutEffect`,
 * which runs AFTER child `ReaderView` layout measurements complete and BEFORE
 * the browser paints Frame 0.
 */
export function ReaderMotionScreen({
  bookId,
  openSeq,
  quiet,
  parked,
  launchOriginRef,
  backstageRef,
  flightHostRef,
  'data-ios-back-screen': iosBackScreen,
  'data-paper': paper,
  'data-paper-texture': paperTexture,
  'data-dark-paper': darkPaper,
  'data-motion-state': motionState,
  inert,
  'aria-hidden': ariaHidden,
  style,
  className,
  children,
}: ReaderMotionScreenProps) {
  const closing = useMotionClosing();
  const screenRef = useRef<HTMLDivElement>(null);
  const flightRef = useRef<ReaderFlightHandle | null>(null);
  const lastPlayedOpenSeqRef = useRef<number>(-1);
  const sessionOriginRef = useRef<{ openSeq: number; origin: BookLaunchOrigin | null } | null>(null);
  const wasClosingRef = useRef(false);

  // Trigger expand when opening (or reopening mid-exit) a non-video, non-parked book.
  useLayoutEffect(() => {
    const el = screenRef.current;
    if (!el || closing || quiet || parked) return;
    if (lastPlayedOpenSeqRef.current === openSeq) return;
    lastPlayedOpenSeqRef.current = openSeq;

    flightRef.current?.cancel();
    flightRef.current = null;

    let launchOrigin: BookLaunchOrigin | null = null;
    if (sessionOriginRef.current?.openSeq === openSeq) {
      launchOrigin = sessionOriginRef.current.origin;
    } else {
      const candidate = launchOriginRef.current;
      if (candidate?.bookId === bookId) {
        launchOrigin = candidate;
        launchOriginRef.current = null;
      }
      sessionOriginRef.current = { openSeq, origin: launchOrigin };
    }

    const handle = playReaderExpand(el, {
      bookId,
      launchOrigin,
      backstageEl: backstageRef.current,
      flightHostEl: flightHostRef.current,
    });
    flightRef.current = handle;
  }, [bookId, openSeq, closing, quiet, parked, launchOriginRef, backstageRef, flightHostRef]);

  // Trigger collapse when `<ScreenPresence>` transitions this screen into `closing`.
  useLayoutEffect(() => {
    const el = screenRef.current;
    const enteringClose = closing && !wasClosingRef.current;
    wasClosingRef.current = closing;

    if (!el || !enteringClose || quiet || parked) return;
    // Skip if interactive iOS/Android swipe-back already settled and hid the outgoing layer.
    if (el.hasAttribute('data-motion-gesture-exit') || el.hasAttribute('data-ios-back-outgoing')) {
      flightRef.current?.cancel();
      flightRef.current = null;
      return;
    }

    flightRef.current?.cancel();
    flightRef.current = null;

    const handle = playReaderCollapse(el, {
      bookId,
      backstageEl: backstageRef.current,
      flightHostEl: flightHostRef.current,
    });
    flightRef.current = handle;
  }, [closing, bookId, quiet, parked, backstageRef, flightHostRef]);

  // Always clean up any active veil / hidden shelf cover on unmount (and reset
  // played seq so React StrictMode's dev remount replays the expand cleanly).
  useLayoutEffect(() => () => {
    flightRef.current?.cancel();
    flightRef.current = null;
    lastPlayedOpenSeqRef.current = -1;
    wasClosingRef.current = false;
  }, []);

  return (
    <div
      ref={screenRef}
      data-ios-back-screen={iosBackScreen}
      data-paper={paper}
      data-paper-texture={paperTexture}
      data-dark-paper={darkPaper}
      data-motion-state={motionState}
      data-reader-book-id={bookId}
      inert={inert}
      aria-hidden={ariaHidden}
      style={style}
      className={className}
    >
      {children}
    </div>
  );
}
