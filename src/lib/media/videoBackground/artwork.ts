import { publishDetached, usesNativeVideoBackground, videoRuntime } from './state';

const MAX_FRAME_CACHE = 24;
const frameCache = new Map<string, string>();
const frameSizes = new Map<string, string>();
const taintedFrameBooks = new Set<string>();
const fileFrameAsked = new Set<string>();

let onResolvedFileFrame: ((bookId: string, url: string) => void) | null = null;

export function registerFileFrameListener(cb: (bookId: string, url: string) => void) {
  onResolvedFileFrame = cb;
}

function rememberBoundedBookFlag(set: Set<string>, bookId: string) {
  if (set.has(bookId)) return;
  set.add(bookId);
  while (set.size > MAX_FRAME_CACHE * 2) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function storeFrame(bookId: string, url: string, size: string) {
  if (frameCache.has(bookId)) frameCache.delete(bookId);
  frameCache.set(bookId, url);
  frameSizes.set(bookId, size);
  while (frameCache.size > MAX_FRAME_CACHE) {
    const oldest = frameCache.keys().next().value;
    if (oldest === undefined) break;
    frameCache.delete(oldest);
    frameSizes.delete(oldest);
    fileFrameAsked.delete(oldest);
    taintedFrameBooks.delete(oldest);
  }
}

/** Letterboxed black bars are fine. A frame with no picture at all is not. */
function frameHasPicture(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  const spots: Array<[number, number]> = [[0.5, 0.5], [0.35, 0.42], [0.65, 0.58], [0.5, 0.32]];
  for (const [px, py] of spots) {
    const pixel = context.getImageData(
      Math.min(width - 1, Math.floor(width * px)),
      Math.min(height - 1, Math.floor(height * py)),
      1,
      1,
    ).data;
    if (pixel[0] > 18 || pixel[1] > 18 || pixel[2] > 18) return true;
  }
  return false;
}

function captureElementFrame(video: HTMLVideoElement, bookId: string): string | undefined {
  if (!video.videoWidth || !video.videoHeight || taintedFrameBooks.has(bookId)) return undefined;
  const src = video.currentSrc || video.src;
  // Custom-scheme `plipmedia://` videos are cross-origin to `tauri://localhost`
  // and always taint the canvas; skipping drawImage avoids forcing synchronous
  // GPU VideoToolbox frame readbacks on every sync tick and back transition.
  if (src.startsWith('plipmedia:') || src.includes('plipmedia.localhost')) {
    rememberBoundedBookFlag(taintedFrameBooks, bookId);
    return undefined;
  }
  try {
    const canvas = document.createElement('canvas');
    const longest = Math.max(video.videoWidth, video.videoHeight);
    const scale = Math.min(1, 512 / longest);
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    if (!frameHasPicture(context, canvas.width, canvas.height)) return undefined;
    const url = canvas.toDataURL('image/jpeg', 0.72);
    storeFrame(bookId, url, `${canvas.width}x${canvas.height}`);
    return url;
  } catch {
    rememberBoundedBookFlag(taintedFrameBooks, bookId);
    return undefined;
  }
}

function requestFileFrame(video: HTMLVideoElement, bookId: string) {
  if (usesNativeVideoBackground()) return;
  if (fileFrameAsked.has(bookId)) return;
  if (!video.videoWidth || !video.videoHeight) return;
  if (video.currentTime < 0.35 && !video.paused) return;
  fileFrameAsked.add(bookId);
  const seconds = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<string>('video_now_playing_frame', { bookId, seconds }))
    .then((url) => {
      if (!url.startsWith('data:image/')) return;
      storeFrame(bookId, url, '512x512');
      if (videoRuntime.detached?.bookId === bookId && videoRuntime.detached.coverDataUrl !== url) {
        const updated = { ...videoRuntime.detached, coverDataUrl: url };
        publishDetached(updated);
        onResolvedFileFrame?.(bookId, url);
      }
    })
    .catch(() => {
      // One miss leaves the app icon.
    });
}

function videoFrame(video: HTMLVideoElement, bookId: string): string | undefined {
  const cached = frameCache.get(bookId);
  if (cached) return cached;
  const captured = captureElementFrame(video, bookId);
  if (captured) return captured;
  requestFileFrame(video, bookId);
  return undefined;
}

/** Prefer a captured frame from the video; fall back to the book cover when canvas capture is tainted. */
export function playbackArtwork(
  video: HTMLVideoElement | null,
  bookId: string,
  fallbackCover?: string,
): string | undefined {
  return (video ? videoFrame(video, bookId) : undefined) || fallbackCover || undefined;
}

export function artworkType(src: string): string {
  const match = /^data:(image\/[a-z0-9.+-]+)/i.exec(src);
  return match?.[1] ?? 'image/jpeg';
}

export function artworkSizes(src: string): string {
  for (const [bookId, url] of frameCache) {
    if (url === src) return frameSizes.get(bookId) ?? '512x512';
  }
  return '512x512';
}
