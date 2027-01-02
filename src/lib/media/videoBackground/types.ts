export interface VideoHandoff {
  active: boolean;
  playing: boolean;
  time: number;
  rate: number;
  duration?: number;
  ended?: boolean;
  unsupported?: boolean;
}

export interface LocalVideoBackgroundHandle {
  unbind: () => void;
  /** True while iOS native AVPlayer continuously owns audio and WebView <video> is muted picture-only. */
  isNativeAudioMaster: () => boolean;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  setRate: (rate: number) => void;
}

export interface VideoMeta {
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
}

/** What the in-app bar shows after the reader has closed. */
export interface DetachedVideoSession {
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
  position: number;
  duration: number;
  rate: number;
  playing: boolean;
  session: number;
}

export interface AndroidBridge {
  arm(json: string): boolean;
  sync(json: string): void;
  detach(json: string): void;
  disarm(session: number): void;
  takeover(): string;
  status(): string;
}

export interface Clock {
  session: number;
  position: number;
  rate: number;
  duration: number;
  subtitle: string;
}

export interface ReadingVideoPlacement {
  video: HTMLVideoElement;
  /** Playhead already on the element, so the reader must not jump back to the saved progress. */
  handoffTime: number | null;
  /** Whether playback was active right before reclaiming the element into the slot. */
  wasPlaying: boolean;
}

export interface ParkedVideoRequest {
  keep: boolean;
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
  rate: number;
  duration: number;
  playing: boolean;
}

/**
 * Hot reload replaces this module but not the element already in the window,
 * and not the shelf's subscription. Keep both on the page so the bar still
 * hears the player it can see.
 */
export interface DesktopVideoRuntime {
  listeners: Set<(session: DetachedVideoSession | null) => void>;
  readingVideo: HTMLVideoElement | null;
  shownBookId: string | null;
  /** The shelf session. A reload drops the module bindings but not this object. */
  detached: DetachedVideoSession | null;
  desktopLive: boolean;
}

/** Explicit lifecycle state for a mobile native video background handoff binding. */
export type NativeHandoffPhase =
  | 'idle'
  | 'reclaiming'
  | 'arming'
  | 'armed'
  | 'unsupported'
  | 'closed';

export type NativeHandoffEvent =
  | 'start_reclaim'
  | 'finish_reclaim'
  | 'start_arm'
  | 'arm_ok'
  | 'arm_failed'
  | 'mark_unsupported'
  | 'close';
