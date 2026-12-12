const MAX_IMAGE_EDGE = 1280;
const JPEG_QUALITY = 0.84;

function drawScaledToJpeg(
  source: HTMLImageElement | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
): string {
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(1, srcWidth, srcHeight));
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
}

export async function imageSrcToJpegDataUrl(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        resolve(drawScaledToJpeg(img, w, h));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

export async function fileToJpegDataUrl(file: Blob): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    return await imageSrcToJpegDataUrl(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Finds the most prominently visible PDF page canvas inside the viewport
 * and returns a compressed JPEG data URL for multimodal AI understanding.
 */
export function captureVisiblePdfCanvasDataUrl(): string | null {
  const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas'));
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let best: { canvas: HTMLCanvasElement; area: number } | null = null;
  for (const canvas of canvases) {
    if (canvas.width < 120 || canvas.height < 120) continue;
    const rect = canvas.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const area = visibleW * visibleH;
    if (area > (best?.area ?? 0)) {
      best = { canvas, area };
    }
  }
  if (!best || best.area < 10_000) return null;
  try {
    return drawScaledToJpeg(best.canvas, best.canvas.width, best.canvas.height);
  } catch {
    return null;
  }
}
