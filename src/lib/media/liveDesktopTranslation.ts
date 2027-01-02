import type {
  TranslationContextItem,
  TranslationEngine,
  TranslationGlossaryEntry,
  TranslationLanguage,
} from '../ai/bookTranslation';
import { decryptBusPayload, encryptBusPayload, type EncryptedBusEnvelope } from './deviceBusCrypto';
import {
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  ensureDeviceBusConnected,
  getActiveDeviceBusSecret,
  getDeviceBusSnapshot,
  type DeviceBusEvent,
} from './deviceEventBus';

interface LiveTranslateItem {
  index: number;
  text: string;
}

export interface LiveTranslateRequestPayload {
  reqId: string;
  bookId: string;
  bookTitle?: string;
  bookAuthor?: string;
  bookLanguage?: string | string[];
  chapterIndex: number;
  chapterTitle?: string;
  signature: string;
  targetLanguage: TranslationLanguage;
  isPrivate?: boolean;
  items: LiveTranslateItem[];
  contextBefore?: TranslationContextItem[];
  glossary?: TranslationGlossaryEntry[];
}

export type LiveTranslateErrorCode =
  | 'same'
  | 'unknown'
  | 'unsupported'
  | 'ai_unconfigured'
  | 'hy_mt_not_ready'
  | 'offline'
  | 'timeout'
  | 'busy'
  | 'payload_too_large'
  | 'engine';

export interface LiveTranslateResponsePayload {
  reqId: string;
  ok: boolean;
  engine?: TranslationEngine;
  paragraphs?: Record<number, string>;
  errorCode?: LiveTranslateErrorCode;
  errorMessage?: string;
}

interface LiveTranslateWireEnvelope extends EncryptedBusEnvelope {
  reqId: string;
}

export class DesktopLiveTranslationError extends Error {
  readonly code: LiveTranslateErrorCode;
  readonly fallbackable: boolean;

  constructor(code: LiveTranslateErrorCode, message?: string) {
    super(message || code);
    this.name = 'DesktopLiveTranslationError';
    this.code = code;
    this.fallbackable = code !== 'same' && code !== 'unknown';
  }
}

/** Max plaintext JSON budget so base64 AES-GCM stays well below the 60 KiB bus cap. */
const MAX_REQUEST_PLAINTEXT_CHARS = 16_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 28_000;

function createLiveRequestId(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `lt_${Date.now().toString(36)}_${hex}`;
  }
  return `lt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Bound a viewport batch to fit cleanly within the encrypted relay envelope.
 * Always keeps at least the first paragraph unless it exceeds the hard cap.
 */
function fitLiveTranslateItems(
  items: readonly LiveTranslateItem[],
  maxChars = MAX_REQUEST_PLAINTEXT_CHARS,
): LiveTranslateItem[] {
  const selected: LiveTranslateItem[] = [];
  let budget = 0;
  for (const item of items) {
    const clean = item.text;
    const cost = clean.length + 32;
    if (selected.length > 0 && budget + cost > maxChars) break;
    if (cost > maxChars) {
      if (selected.length === 0) return [];
      break;
    }
    selected.push({ index: item.index, text: clean });
    budget += cost;
  }
  return selected;
}

async function encodeEncryptedLiveTranslateRequest(
  secret: string,
  payload: LiveTranslateRequestPayload,
): Promise<LiveTranslateWireEnvelope | null> {
  const box = await encryptBusPayload(secret, payload);
  if (!box) return null;
  return { reqId: payload.reqId, iv: box.iv, ct: box.ct };
}

export async function parseEncryptedLiveTranslateRequest(
  secret: string,
  wire: Record<string, unknown> | undefined,
): Promise<LiveTranslateRequestPayload | null> {
  if (!wire || typeof wire.reqId !== 'string' || !wire.reqId) return null;
  const decoded = await decryptBusPayload<LiveTranslateRequestPayload>(secret, {
    iv: wire.iv,
    ct: wire.ct,
  });
  if (!decoded || decoded.reqId !== wire.reqId) return null;
  if (
    typeof decoded.bookId !== 'string'
    || !decoded.bookId
    || typeof decoded.chapterIndex !== 'number'
    || !Number.isInteger(decoded.chapterIndex)
    || decoded.chapterIndex < -1
    || typeof decoded.signature !== 'string'
    || !decoded.signature
    || typeof decoded.targetLanguage !== 'string'
    || !Array.isArray(decoded.items)
    || decoded.items.length === 0
  ) {
    return null;
  }
  const items = decoded.items.filter(
    (item): item is LiveTranslateItem =>
      Boolean(item && typeof item.index === 'number' && Number.isInteger(item.index) && typeof item.text === 'string' && item.text.trim().length > 0),
  );
  if (items.length === 0) return null;
  return { ...decoded, items };
}

export async function encodeEncryptedLiveTranslateResponse(
  secret: string,
  payload: LiveTranslateResponsePayload,
): Promise<LiveTranslateWireEnvelope | null> {
  const box = await encryptBusPayload(secret, payload);
  if (!box) return null;
  return { reqId: payload.reqId, iv: box.iv, ct: box.ct };
}

async function parseEncryptedLiveTranslateResponse(
  secret: string,
  wire: Record<string, unknown> | undefined,
): Promise<LiveTranslateResponsePayload | null> {
  if (!wire || typeof wire.reqId !== 'string' || !wire.reqId) return null;
  const decoded = await decryptBusPayload<LiveTranslateResponsePayload>(secret, {
    iv: wire.iv,
    ct: wire.ct,
  });
  if (!decoded || decoded.reqId !== wire.reqId || typeof decoded.ok !== 'boolean') return null;
  return decoded;
}

interface RequestDesktopLiveTranslationParams {
  bookId: string;
  bookTitle?: string;
  bookAuthor?: string;
  bookLanguage?: string | string[];
  chapterIndex: number;
  chapterTitle?: string;
  signature: string;
  targetLanguage: TranslationLanguage;
  isPrivate?: boolean;
  items: readonly LiveTranslateItem[];
  contextBefore?: TranslationContextItem[];
  glossary?: TranslationGlossaryEntry[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface DesktopLiveTranslationResult {
  engine: TranslationEngine;
  paragraphs: Record<number, string>;
}

/**
 * Ask an online desktop peer to translate a small batch of visible paragraphs
 * on the fly (end-to-end encrypted with the shared WebDAV `busSecret`).
 */
export async function requestDesktopLiveTranslation(
  params: RequestDesktopLiveTranslationParams,
): Promise<DesktopLiveTranslationResult> {
  const { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = params;
  signal?.throwIfAborted();

  let bus = getDeviceBusSnapshot();
  if (!bus.connected) {
    await ensureDeviceBusConnected(3_500, signal);
    signal?.throwIfAborted();
    bus = getDeviceBusSnapshot();
  }
  const secret = getActiveDeviceBusSecret();
  if (!bus.connected || !bus.hasLiveTranslationDesktop || !secret) {
    throw new DesktopLiveTranslationError('offline');
  }

  const fitted = fitLiveTranslateItems(params.items);
  if (fitted.length === 0) {
    throw new DesktopLiveTranslationError('payload_too_large');
  }

  const reqId = createLiveRequestId();
  const trimmedContext = params.contextBefore
    ?.filter((item) => item.source.trim())
    .slice(-3)
    .map((item) => ({
      source: item.source.trim().slice(0, 240),
      ...(item.translated?.trim() ? { translated: item.translated.trim().slice(0, 240) } : {}),
    }));
  const trimmedGlossary = params.glossary?.slice(0, 30);

  const wire = await encodeEncryptedLiveTranslateRequest(secret, {
    reqId,
    bookId: params.bookId,
    ...(params.bookTitle ? { bookTitle: params.bookTitle.slice(0, 140) } : {}),
    ...(params.bookAuthor ? { bookAuthor: params.bookAuthor.slice(0, 100) } : {}),
    ...(params.bookLanguage ? { bookLanguage: params.bookLanguage } : {}),
    chapterIndex: params.chapterIndex,
    ...(params.chapterTitle ? { chapterTitle: params.chapterTitle.slice(0, 140) } : {}),
    signature: params.signature,
    targetLanguage: params.targetLanguage,
    ...(params.isPrivate ? { isPrivate: true } : {}),
    items: fitted,
    ...(trimmedContext?.length ? { contextBefore: trimmedContext } : {}),
    ...(trimmedGlossary?.length ? { glossary: trimmedGlossary } : {}),
  });
  if (!wire) {
    throw new DesktopLiveTranslationError('offline');
  }

  if (typeof window === 'undefined') {
    throw new DesktopLiveTranslationError('offline');
  }

  return new Promise<DesktopLiveTranslationResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener(DEVICE_BUS_EVENT, onEvent);
      signal?.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value: DesktopLiveTranslationResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      finishReject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const onEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail || detail.type !== 'translate.response') return;
      if (detail.payload?.reqId !== reqId) return;
      void parseEncryptedLiveTranslateResponse(secret, detail.payload).then((res) => {
        if (!res || settled) return;
        if (res.ok && res.paragraphs && typeof res.paragraphs === 'object') {
          const normalized: Record<number, string> = {};
          for (const [k, v] of Object.entries(res.paragraphs)) {
            const idx = Number(k);
            if (Number.isInteger(idx) && typeof v === 'string' && v.trim()) {
              normalized[idx] = v;
            }
          }
          if (Object.keys(normalized).length > 0) {
            finishResolve({
              engine: res.engine ?? 'hy_mt',
              paragraphs: normalized,
            });
            return;
          }
        }
        finishReject(
          new DesktopLiveTranslationError(res.errorCode ?? 'engine', res.errorMessage),
        );
      });
    };

    const timer = window.setTimeout(() => {
      finishReject(new DesktopLiveTranslationError('timeout'));
    }, timeoutMs);

    window.addEventListener(DEVICE_BUS_EVENT, onEvent);
    signal?.addEventListener('abort', onAbort, { once: true });

    void emitDeviceEvent('translate.request', { ...wire }).then(async (sent) => {
      if (sent || settled) return;
      const recovered = await ensureDeviceBusConnected(2_000, signal);
      if (settled) return;
      if (recovered && await emitDeviceEvent('translate.request', { ...wire })) return;
      if (!settled) {
        finishReject(new DesktopLiveTranslationError('offline'));
      }
    });
  });
}
