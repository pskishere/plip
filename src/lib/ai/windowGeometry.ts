export interface AgentWindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type AgentWindowEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const AGENT_WINDOW_STORAGE_KEY = 'plip-agent-window:v1';

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(Math.max(min, max), value));

/** Keep all resize handles and the composer safely inside the viewport, including narrow windows. */
export function resizeAgentWindow(
  bounds: AgentWindowBounds,
  delta: { x: number; y: number },
  edge: AgentWindowEdge,
  viewport: { width: number; height: number }
): AgentWindowBounds {
  const margin = 8;
  const minWidth = Math.min(340, viewport.width - 16);
  const minHeight = Math.min(380, viewport.height - 16);
  let left = clamp(bounds.left, margin, viewport.width - minWidth - margin);
  let top = clamp(bounds.top, margin, viewport.height - minHeight - margin);
  let right = clamp(bounds.left + bounds.width, left + minWidth, viewport.width - margin);
  let bottom = clamp(bounds.top + bounds.height, top + minHeight, viewport.height - margin);

  if (edge.includes('e')) {
    right = clamp(bounds.left + bounds.width + delta.x, left + minWidth, viewport.width - margin);
  }
  if (edge.includes('s')) {
    bottom = clamp(
      bounds.top + bounds.height + delta.y,
      top + minHeight,
      viewport.height - margin
    );
  }
  if (edge.includes('w')) {
    left = clamp(bounds.left + delta.x, margin, right - minWidth);
  }
  if (edge.includes('n')) {
    top = clamp(bounds.top + delta.y, margin, bottom - minHeight);
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

const finite = (value: unknown) =>
  Number.isFinite(value) && Math.abs(Number(value)) < 100000 ? Number(value) : NaN;

export function readAgentWindowBounds(): AgentWindowBounds | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(AGENT_WINDOW_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<AgentWindowBounds>;
    const left = finite(data.left);
    const top = finite(data.top);
    const width = finite(data.width);
    const height = finite(data.height);
    if (![left, top, width, height].every(Number.isFinite) || width < 100 || height < 100) {
      return null;
    }
    return { left, top, width, height };
  } catch {
    return null;
  }
}

export function writeAgentWindowBounds(bounds: AgentWindowBounds): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(AGENT_WINDOW_STORAGE_KEY, JSON.stringify(bounds));
  } catch {
    // ignore quota errors
  }
}

export function clearAgentWindowBounds(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(AGENT_WINDOW_STORAGE_KEY);
  } catch {
    // ignore
  }
}
