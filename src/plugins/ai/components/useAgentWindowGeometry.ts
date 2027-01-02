import type React from 'react';
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useFoldableViewport } from '../../../core/plugins/hostSdk';
import {
  clearAgentWindowBounds,
  readAgentWindowBounds,
  resizeAgentWindow,
  writeAgentWindowBounds,
  type AgentWindowBounds,
  type AgentWindowEdge,
} from '../windowGeometry';

export function useAgentWindowGeometry({
  open,
  embedded,
  inTauri,
  windowRef,
  pointerCleanupRef,
}: {
  open: boolean;
  embedded: boolean;
  inTauri: boolean;
  windowRef: RefObject<HTMLElement | null>;
  pointerCleanupRef: MutableRefObject<(() => void) | null>;
}) {
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1240,
    height: typeof window !== 'undefined' ? window.innerHeight : 820,
  }));
  const [expanded, setExpanded] = useState(false);
  const [windowBounds, setWindowBounds] = useState<AgentWindowBounds | null>(() => readAgentWindowBounds());
  const foldable = useFoldableViewport();

  useEffect(() => {
    if (!open) return;
    let rafId = 0;
    const syncViewport = () => {
      const nextWidth = window.innerWidth;
      const nextHeight = window.innerHeight;
      setViewport((prev) => {
        if (embedded) {
          if (
            (prev.width >= 640) === (nextWidth >= 640)
            && (prev.width >= 1024) === (nextWidth >= 1024)
            && (prev.height < 520) === (nextHeight < 520)
          ) {
            return prev;
          }
        } else if (prev.width === nextWidth && prev.height === nextHeight) {
          return prev;
        }
        return { width: nextWidth, height: nextHeight };
      });
    };
    const onResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncViewport();
      });
    };
    syncViewport();
    window.addEventListener('resize', onResize, { passive: true });
    window.visualViewport?.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', onResize);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, [open, embedded]);

  // Touch devices (iPhone Duo outer/unfolded, iPad) always get the clean full-screen sheet
  // instead of a mouse-draggable floating window.
  const compactWindow =
    !embedded
    && (foldable.isTouchDevice
      || viewport.width <= 760
      || (viewport.width <= 1024 && viewport.height <= 480));
  const showMessageAvatars = !foldable.isTouchDevice && (embedded ? viewport.width >= 640 : !compactWindow);
  const shortWindow = viewport.height < 520;

  const computedStyle = useMemo<React.CSSProperties>(() => {
    if (compactWindow) {
      return {
        left: 0,
        top: 'var(--plip-agent-compact-top, var(--plip-keyboard-offset-top, 0px))',
        width: `${viewport.width}px`,
        height: `var(--plip-keyboard-layout-height, ${viewport.height}px)`,
      };
    }
    const defaultW = Math.min(expanded ? 940 : 620, viewport.width - 32);
    const defaultH = Math.min(740, viewport.height - 76);
    const raw: AgentWindowBounds = windowBounds ?? {
      left: viewport.width - defaultW - 20,
      top: Math.max(inTauri ? 38 : 16, viewport.height - defaultH - 20),
      width: defaultW,
      height: defaultH,
    };
    const safe = resizeAgentWindow(raw, { x: 0, y: 0 }, 'se', viewport);
    const safeTop = inTauri ? Math.max(36, safe.top) : safe.top;
    const safeHeight = Math.min(safe.height, Math.max(360, viewport.height - safeTop - 8));
    return {
      left: `${safe.left}px`,
      top: `${safeTop}px`,
      width: `${safe.width}px`,
      height: `${safeHeight}px`,
    };
  }, [compactWindow, expanded, inTauri, viewport, windowBounds]);

  const dragRef = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const startDrag = (e: React.PointerEvent) => {
    if (compactWindow || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button,a,input,textarea')) return;
    const winEl = windowRef.current;
    const rect = winEl?.getBoundingClientRect();
    if (!winEl || !rect) return;
    const startLeft = Math.round(rect.left);
    const startTop = Math.round(rect.top);
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      left: startLeft,
      top: startTop,
      width: rect.width,
      height: rect.height,
    };
    const minTop = inTauri ? 36 : 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let latestBounds: AgentWindowBounds | null = null;
    let rafId = 0;

    // Promote to compositor layer for the duration of the drag and translate via
    // GPU transform instead of mutating left/top layout properties on every move.
    winEl.style.willChange = 'transform';

    const paintTransform = () => {
      rafId = 0;
      if (!latestBounds) return;
      const dx = latestBounds.left - startLeft;
      const dy = latestBounds.top - startTop;
      winEl.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    };

    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      latestBounds = {
        left: Math.round(Math.max(8, Math.min(vw - d.width - 8, d.left + ev.clientX - d.x))),
        top: Math.round(Math.max(minTop, Math.min(vh - d.height - 8, d.top + ev.clientY - d.y))),
        width: Math.round(d.width),
        height: Math.round(d.height),
      };
      if (!rafId) rafId = window.requestAnimationFrame(paintTransform);
    };
    const cleanup = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      winEl.style.transform = '';
      winEl.style.willChange = '';
      dragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    const onUp = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      // Apply final left/top and clear transform in the same frame before React
      // commits so there is zero single-frame snap back to the pre-drag position.
      if (latestBounds) {
        winEl.style.left = `${latestBounds.left}px`;
        winEl.style.top = `${latestBounds.top}px`;
      }
      cleanup();
      pointerCleanupRef.current = null;
      if (latestBounds) {
        setWindowBounds(latestBounds);
        writeAgentWindowBounds(latestBounds);
      }
    };
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.preventDefault();
  };

  const startResize = (e: React.PointerEvent, edge: AgentWindowEdge) => {
    if (compactWindow || e.button !== 0) return;
    const winEl = windowRef.current;
    const rect = winEl?.getBoundingClientRect();
    if (!winEl || !rect) return;
    const startBounds: AgentWindowBounds = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    const startX = e.clientX;
    const startY = e.clientY;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let latestBounds: AgentWindowBounds | null = null;
    let rafId = 0;

    const paintBounds = () => {
      rafId = 0;
      if (!latestBounds) return;
      winEl.style.left = `${latestBounds.left}px`;
      winEl.style.top = `${latestBounds.top}px`;
      winEl.style.width = `${latestBounds.width}px`;
      winEl.style.height = `${latestBounds.height}px`;
    };

    const onMove = (ev: PointerEvent) => {
      const next = resizeAgentWindow(
        startBounds,
        { x: ev.clientX - startX, y: ev.clientY - startY },
        edge,
        { width: vw, height: vh },
      );
      if (inTauri && next.top < 36) {
        next.height = Math.max(360, next.height - (36 - next.top));
        next.top = 36;
      }
      latestBounds = next;
      if (!rafId) rafId = window.requestAnimationFrame(paintBounds);
    };
    const cleanup = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    const onUp = () => {
      cleanup();
      pointerCleanupRef.current = null;
      if (latestBounds) {
        winEl.style.left = `${latestBounds.left}px`;
        winEl.style.top = `${latestBounds.top}px`;
        winEl.style.width = `${latestBounds.width}px`;
        winEl.style.height = `${latestBounds.height}px`;
        setWindowBounds(latestBounds);
        writeAgentWindowBounds(latestBounds);
      }
    };
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.stopPropagation();
    e.preventDefault();
  };

  const handleToggleExpand = () => {
    setExpanded((v) => !v);
    setWindowBounds(null);
    clearAgentWindowBounds();
  };

  return {
    foldable,
    viewport,
    expanded,
    compactWindow,
    showMessageAvatars,
    shortWindow,
    computedStyle,
    startDrag,
    startResize,
    handleToggleExpand,
  };
}
