import { invoke } from '@tauri-apps/api/core';
import type { AiSettings } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { getKV, setKV } from '../storage/db';

export interface OcrTextLine {
  text: string;
  /** Normalized top-left coordinates in [0, 1]. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfPageOcrResult {
  engine: 'apple-vision' | 'ai-vision';
  lines: OcrTextLine[];
  updatedAt: number;
}

const OCR_CACHE_PREFIX = 'plip-pdf-ocr-v1:';
const NATIVE_OCR_MAX_EDGE = 1600;
const AI_VISION_OCR_MAX_EDGE = 1280;
const OCR_JPEG_QUALITY = 0.85;

let nativeOcrSupportedPromise: Promise<boolean> | null = null;

function ocrCacheKey(bookId: string, page: number, autoCrop = false): string {
  return `${OCR_CACHE_PREFIX}${bookId}:${page}:${autoCrop ? 'crop' : 'full'}`;
}

function normalizeOcrLanguageHint(language?: string | string[]): string | undefined {
  const raw = Array.isArray(language) ? language[0] : language;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function isNativeOcrSupported(): Promise<boolean> {
  if (!isTauriApp()) return Promise.resolve(false);
  if (!nativeOcrSupportedPromise) {
    nativeOcrSupportedPromise = invoke<boolean>('native_ocr_supported')
      .then((supported) => Boolean(supported))
      .catch(() => false);
  }
  return nativeOcrSupportedPromise;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to read OCR image blob'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read OCR image blob'));
    reader.readAsDataURL(blob);
  });
}

async function canvasToJpegDataUrl(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), 'image/jpeg', quality);
      } catch {
        resolve(null);
      }
    });
    if (blob) {
      return blobToDataUrl(blob);
    }
  }
  return canvas.toDataURL('image/jpeg', quality);
}

async function encodeCanvasForOcr(
  canvas: HTMLCanvasElement,
  maxEdge: number,
  quality = OCR_JPEG_QUALITY,
): Promise<string> {
  const srcWidth = canvas.width;
  const srcHeight = canvas.height;
  const longest = Math.max(srcWidth, srcHeight);

  let targetCanvas = canvas;
  let offscreen: HTMLCanvasElement | null = null;

  if (longest > maxEdge && srcWidth > 0 && srcHeight > 0) {
    const scale = maxEdge / longest;
    const dstWidth = Math.max(1, Math.round(srcWidth * scale));
    const dstHeight = Math.max(1, Math.round(srcHeight * scale));
    offscreen = document.createElement('canvas');
    offscreen.width = dstWidth;
    offscreen.height = dstHeight;
    const ctx = offscreen.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, dstWidth, dstHeight);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, 0, 0, dstWidth, dstHeight);
      targetCanvas = offscreen;
    }
  }

  try {
    return await canvasToJpegDataUrl(targetCanvas, quality);
  } finally {
    if (offscreen) {
      offscreen.width = 0;
      offscreen.height = 0;
    }
  }
}

export async function getCachedPdfPageOcr(
  bookId: string,
  page: number,
  autoCrop = false,
): Promise<PdfPageOcrResult | null> {
  const cached = await getKV<PdfPageOcrResult>(ocrCacheKey(bookId, page, autoCrop)).catch(() => undefined);
  return cached && Array.isArray(cached.lines) ? cached : null;
}

export async function saveCachedPdfPageOcr(
  bookId: string,
  page: number,
  result: PdfPageOcrResult,
  autoCrop = false,
): Promise<void> {
  await setKV(ocrCacheKey(bookId, page, autoCrop), result);
}

async function tryNativeAppleVisionOcr(
  imageBase64: string,
  language?: string | string[],
): Promise<OcrTextLine[] | null> {
  const supported = await isNativeOcrSupported();
  if (!supported) return null;
  try {
    const languageHint = normalizeOcrLanguageHint(language);
    const json = await invoke<string>(
      'ocr_image_native',
      languageHint ? { imageBase64, language: languageHint } : { imageBase64 },
    );
    const parsed = JSON.parse(json) as OcrTextLine[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
}

async function tryAiVisionOcr(dataUrl: string, aiSettings?: AiSettings): Promise<OcrTextLine[]> {
  const baseUrl = aiSettings?.baseUrl?.trim().replace(/\/+$/, '');
  const model = aiSettings?.model?.trim();
  if (!baseUrl || !model) {
    throw new Error('NO_OCR_ENGINE');
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (aiSettings?.apiKey?.trim()) {
    headers.Authorization = `Bearer ${aiSettings.apiKey.trim()}`;
  }

  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 45_000);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 2048,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Extract all visible text from this scanned book page faithfully in reading order. Preserve line breaks. Return only the extracted text with no commentary or markdown fences.',
              },
              {
                type: 'image_url',
                image_url: { url: dataUrl },
              },
            ],
          },
        ],
      }),
    });
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
  if (!response.ok) {
    throw new Error(`AI OCR failed (${response.status})`);
  }
  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = payload.choices?.[0]?.message?.content?.trim() ?? '';
  const textLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (textLines.length === 0) return [];

  const stepY = 0.88 / Math.max(1, textLines.length);
  const lineH = Math.max(0.018, Math.min(0.045, stepY * 0.82));
  return textLines.map((text, index) => ({
    text,
    x: 0.06,
    y: 0.06 + index * stepY,
    width: 0.88,
    height: lineH,
  }));
}

export async function recognizePdfCanvasOcr(
  bookId: string,
  page: number,
  canvas: HTMLCanvasElement,
  aiSettings?: AiSettings,
  options?: {
    autoCrop?: boolean;
    isPrivate?: boolean;
    force?: boolean;
    language?: string | string[];
  },
): Promise<PdfPageOcrResult> {
  const autoCrop = Boolean(options?.autoCrop);
  if (!options?.force) {
    const cached = await getCachedPdfPageOcr(bookId, page, autoCrop);
    if (cached && cached.lines.length > 0) {
      return cached;
    }
  }

  if (await isNativeOcrSupported()) {
    const nativeDataUrl = await encodeCanvasForOcr(canvas, NATIVE_OCR_MAX_EDGE, OCR_JPEG_QUALITY);
    const nativeLines = await tryNativeAppleVisionOcr(nativeDataUrl, options?.language);
    if (nativeLines !== null) {
      const result: PdfPageOcrResult = {
        engine: 'apple-vision',
        lines: nativeLines,
        updatedAt: Date.now(),
      };
      await saveCachedPdfPageOcr(bookId, page, result, autoCrop).catch(() => {});
      return result;
    }
  }

  if (options?.isPrivate) {
    throw new Error('PRIVATE_BOOK_NO_CLOUD_OCR');
  }

  const aiDataUrl = await encodeCanvasForOcr(canvas, AI_VISION_OCR_MAX_EDGE, OCR_JPEG_QUALITY);
  const aiLines = await tryAiVisionOcr(aiDataUrl, aiSettings);
  const result: PdfPageOcrResult = {
    engine: 'ai-vision',
    lines: aiLines,
    updatedAt: Date.now(),
  };
  await saveCachedPdfPageOcr(bookId, page, result, autoCrop).catch(() => {});
  return result;
}

/**
 * Renders recognized OCR text lines into a PDF page's `.plip-pdf-text-layer`
 * so scanned PDFs immediately support native text selection, copying, lookup,
 * highlighting, and AI ask-book without changing the rest of the reader.
 */
export function renderOcrLinesIntoTextLayer(
  textLayer: HTMLDivElement,
  lines: readonly OcrTextLine[],
): void {
  textLayer.replaceChildren();
  textLayer.dataset.ocrLayer = 'true';
  const width = textLayer.clientWidth || parseFloat(textLayer.parentElement?.style.width ?? '0') || 600;
  const height = textLayer.clientHeight || parseFloat(textLayer.parentElement?.style.height ?? '0') || 800;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.text) continue;
    const span = document.createElement('span');
    span.textContent = line.text;
    span.dataset.ocrLine = String(i);
    const fontPx = Math.max(10, Math.round(line.height * height * 0.88));
    span.style.left = `${(line.x * 100).toFixed(3)}%`;
    span.style.top = `${(line.y * 100).toFixed(3)}%`;
    span.style.width = `${(line.width * 100).toFixed(3)}%`;
    span.style.height = `${(line.height * 100).toFixed(3)}%`;
    span.style.fontSize = `${fontPx}px`;
    span.style.lineHeight = `${Math.max(1, Math.round(line.height * height))}px`;
    span.style.whiteSpace = 'pre';
    span.style.overflow = 'hidden';
    // Match visual width approximately so drag-selecting across the scanned line tracks cursor position.
    if (width > 0 && line.width > 0) {
      span.style.letterSpacing = '0px';
    }
    textLayer.appendChild(span);
    if (i < lines.length - 1) {
      textLayer.appendChild(document.createElement('br'));
    }
  }
}
