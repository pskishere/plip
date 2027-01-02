import { useEffect, useRef, type RefObject } from 'react';
import {
  createChapterTranslator,
  isBaihuaTranslationLanguage,
  LLM_TRANSLATION_PROMPT_VERSION,
  loadBookGlossary,
  normalizeTranslationEngine,
  TranslationConfigError,
  TranslationLanguageError,
  TranslationLocalMtNotReadyError,
  type ChapterTranslation,
  type DefaultTranslationPreferences,
  type TranslationEngine,
  type TranslationLanguage,
} from '../lib/ai/bookTranslation';
import { missingChatField } from '../lib/ai/modelSettings';
import { hasReusableChapterTranslation } from '../lib/ai/wholeBookTranslationCore';
import { emitChapterTranslationUpdated } from '../lib/ai/translationEvents';
import { isEphemeralBookId } from '../lib/books/ephemeralBook';
import { canRunDesktopComputeJobs } from '../lib/media/desktopComputeJobs';
import {
  adjustLocalWorkloadCount,
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  getActiveDeviceBusSecret,
  getOrCreateDeviceId,
  setLocalWorkloadCount,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import {
  encodeEncryptedLiveTranslateResponse,
  parseEncryptedLiveTranslateRequest,
  type LiveTranslateErrorCode,
  type LiveTranslateRequestPayload,
  type LiveTranslateResponsePayload,
} from '../lib/media/liveDesktopTranslation';
import { isLocalTranslationEngine, localModelCoordinator } from '../lib/native/localModelResourceGuard';
import { getLocalMtStatus } from '../lib/native/tauriBridge';
import {
  getAiSettings,
  getChapterTranslation,
  getDefaultTranslationPreferences,
  saveChapterTranslation,
} from '../lib/storage/db';
import type { AiSettings, BookMeta } from '../types/book';

const TRANSLATOR_IDLE_TTL_MS = 90_000;
const CONFIG_CACHE_TTL_MS = 30_000;
const MAX_QUEUED_REQUESTS = 4;
const MAX_REQUEST_AGE_MS = 22_000;
const MAX_SEEN_REQUEST_IDS = 80;

interface CachedValue<T> {
  loaded: boolean;
  value: T;
  fetchedAt: number;
}

interface QueuedLiveRequest {
  fromDevice: string;
  receivedAt: number;
  request: LiveTranslateRequestPayload;
}

interface CachedTranslatorEntry {
  key: string;
  engine: TranslationEngine;
  translator: Awaited<ReturnType<typeof createChapterTranslator>>;
  controller: AbortController;
  idleTimer: number;
}

function aiSettingsKey(aiSettings: AiSettings | undefined): string {
  return `${aiSettings?.chatProvider ?? ''}|${aiSettings?.baseUrl ?? ''}|${aiSettings?.model ?? ''}|${aiSettings?.chatGptModel ?? ''}|${aiSettings?.claudeModel ?? ''}|${aiSettings?.geminiModel ?? ''}|${aiSettings?.miniMaxModel ?? ''}|${aiSettings?.kimiModel ?? ''}|${aiSettings?.qwenModel ?? ''}|${aiSettings?.mistralModel ?? ''}`;
}

export async function resolveLiveDesktopTranslationEngine(
  targetLanguage: TranslationLanguage,
  isPrivate: boolean,
  deps: {
    defaults?: { engine?: string };
    localMtReady: boolean;
    aiConfigured: boolean;
  },
): Promise<TranslationEngine | null> {
  const preferred = deps.defaults?.engine ? normalizeTranslationEngine(deps.defaults.engine) : null;
  const localOk = !isBaihuaTranslationLanguage(targetLanguage);
  const llmOk = !isPrivate && deps.aiConfigured;

  if (preferred === 'hy_mt' && deps.localMtReady) return 'hy_mt';
  if (preferred === 'llm' && llmOk) return 'llm';
  if (preferred === 'local' && localOk) return 'local';

  // Fallback priority: free local high-precision Hy-MT -> desktop AI -> built-in local MT.
  if (deps.localMtReady) return 'hy_mt';
  if (llmOk) return 'llm';
  if (localOk) return 'local';
  return null;
}

function classifyLiveDesktopError(error: unknown): LiveTranslateErrorCode {
  if (error instanceof TranslationLanguageError) return error.reason;
  if (error instanceof TranslationConfigError) return 'ai_unconfigured';
  if (error instanceof TranslationLocalMtNotReadyError) return 'hy_mt_not_ready';
  if (error instanceof Error && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'unsupported' || code === 'ai_unconfigured' || code === 'hy_mt_not_ready') {
      return code;
    }
  }
  return 'engine';
}

/**
 * Answers real-time viewport translation requests from mobile peers using the
 * desktop's local models (Hy-MT) or configured AI, returning end-to-end
 * encrypted results over the device event bus.
 */
export function useDesktopLiveTranslationResponder({
  booksRef,
  cloudConnected,
}: {
  booksRef: RefObject<BookMeta[]>;
  cloudConnected: boolean;
}) {
  const desktop = canRunDesktopComputeJobs();
  const queueRef = useRef<QueuedLiveRequest[]>([]);
  const processingRef = useRef(false);
  const seenIdsRef = useRef<string[]>([]);
  const cachedTranslatorRef = useRef<CachedTranslatorEntry | null>(null);
  const activeByDeviceRef = useRef<Map<string, AbortController>>(new Map());

  useEffect(() => {
    if (!desktop || !cloudConnected) return;
    let disposed = false;

    const defaultsCache: CachedValue<DefaultTranslationPreferences | undefined> = {
      loaded: false, value: undefined, fetchedAt: 0,
    };
    const aiSettingsCache: CachedValue<AiSettings | undefined> = {
      loaded: false, value: undefined, fetchedAt: 0,
    };
    const mtStatusCache: CachedValue<Awaited<ReturnType<typeof getLocalMtStatus>> | null> = {
      loaded: false, value: null, fetchedAt: 0,
    };

    const invalidateDefaults = () => { defaultsCache.loaded = false; };
    const invalidateAiAndMt = () => {
      aiSettingsCache.loaded = false;
      mtStatusCache.loaded = false;
    };
    const invalidateAllConfig = () => {
      defaultsCache.loaded = false;
      aiSettingsCache.loaded = false;
      mtStatusCache.loaded = false;
    };

    const loadCachedConfig = async () => {
      const now = Date.now();
      const needDefaults = !defaultsCache.loaded || now - defaultsCache.fetchedAt >= CONFIG_CACHE_TTL_MS;
      const needMt = !mtStatusCache.loaded || now - mtStatusCache.fetchedAt >= CONFIG_CACHE_TTL_MS;
      const needAi = !aiSettingsCache.loaded || now - aiSettingsCache.fetchedAt >= CONFIG_CACHE_TTL_MS;

      const [defaults, mtStatus, aiSettings] = await Promise.all([
        needDefaults
          ? getDefaultTranslationPreferences().catch(() => undefined).then((val) => {
              defaultsCache.value = val;
              defaultsCache.loaded = true;
              defaultsCache.fetchedAt = Date.now();
              return val;
            })
          : Promise.resolve(defaultsCache.value),
        needMt
          ? getLocalMtStatus().catch(() => null).then((val) => {
              mtStatusCache.value = val;
              mtStatusCache.loaded = true;
              mtStatusCache.fetchedAt = Date.now();
              return val;
            })
          : Promise.resolve(mtStatusCache.value),
        needAi
          ? getAiSettings().catch(() => undefined).then((val) => {
              aiSettingsCache.value = val;
              aiSettingsCache.loaded = true;
              aiSettingsCache.fetchedAt = Date.now();
              return val;
            })
          : Promise.resolve(aiSettingsCache.value),
      ]);
      return [defaults, mtStatus, aiSettings] as const;
    };

    const disposeCachedTranslator = () => {
      const entry = cachedTranslatorRef.current;
      if (!entry) return;
      cachedTranslatorRef.current = null;
      window.clearTimeout(entry.idleTimer);
      entry.controller.abort();
      entry.translator.dispose();
    };

    const reply = async (payload: LiveTranslateResponsePayload) => {
      const secret = getActiveDeviceBusSecret();
      if (!secret || disposed) return;
      const wire = await encodeEncryptedLiveTranslateResponse(secret, payload);
      if (!wire || disposed) return;
      await emitDeviceEvent('translate.response', { ...wire });
    };

    const processRequest = async (entry: QueuedLiveRequest) => {
      const { request } = entry;
      if (disposed || Date.now() - entry.receivedAt > MAX_REQUEST_AGE_MS) return;

      const reqController = new AbortController();
      activeByDeviceRef.current.get(entry.fromDevice)?.abort();
      activeByDeviceRef.current.set(entry.fromDevice, reqController);
      const isSuperseded = () => disposed || reqController.signal.aborted;
      adjustLocalWorkloadCount('live_translation', 1);

      try {
        const [defaults, mtStatus, aiSettings] = await loadCachedConfig();
        if (isSuperseded()) return;

        const localMtReady = Boolean(mtStatus?.supported && mtStatus.ready);
        const aiConfigured = Boolean(aiSettings && missingChatField(aiSettings) === null);
        const engine = await resolveLiveDesktopTranslationEngine(
          request.targetLanguage,
          Boolean(request.isPrivate),
          { defaults, localMtReady, aiConfigured },
        );

        if (!engine) {
          await reply({
            reqId: request.reqId,
            ok: false,
            errorCode: 'ai_unconfigured',
          });
          return;
        }

        // 1. Instant cache hit on desktop when the chapter is already translated here.
        //    `chapterIndex === -1` is reserved for TOC title batches (not stored as a chapter).
        const canUseLocalCache = request.chapterIndex >= 0 && !request.isPrivate && !isEphemeralBookId(request.bookId);
        let existingCache: ChapterTranslation | undefined;
        const paragraphs: Record<number, string> = {};
        if (canUseLocalCache) {
          const saved = await getChapterTranslation(
            request.bookId,
            request.chapterIndex,
            request.targetLanguage,
          ).catch(() => undefined);
          if (isSuperseded()) return;
          if (hasReusableChapterTranslation(saved, request.signature, engine)) {
            existingCache = saved;
            for (const item of request.items) {
              const hit = saved.paragraphs[item.index];
              if (hit?.trim()) paragraphs[item.index] = hit;
            }
          }
        }

        const missing = request.items.filter((item) => !paragraphs[item.index]?.trim());
        if (missing.length === 0) {
          await reply({
            reqId: request.reqId,
            ok: true,
            engine: existingCache?.engine ?? engine,
            paragraphs,
          });
          return;
        }

        try {
          if (isLocalTranslationEngine(engine)) {
            await localModelCoordinator.claim({ kind: 'translation', engine });
            if (isSuperseded()) return;
          }

          const cacheKey = `${request.bookId}|${request.targetLanguage}|${engine}|${aiSettingsKey(aiSettings)}`;
          let handle = cachedTranslatorRef.current;
          if (!handle || handle.key !== cacheKey) {
            disposeCachedTranslator();
            const controller = new AbortController();
            const onReqAbortDuringInit = () => controller.abort(reqController.signal.reason);
            reqController.signal.addEventListener('abort', onReqAbortDuringInit, { once: true });
            let translator: Awaited<ReturnType<typeof createChapterTranslator>>;
            try {
              const glossary = request.glossary?.length
                ? request.glossary
                : (!isEphemeralBookId(request.bookId) ? loadBookGlossary(request.bookId) : []);
              const sample = [
                ...(request.contextBefore?.map((c) => c.source) ?? []),
                ...request.items.map((item) => item.text),
              ]
                .slice(0, 12)
                .map((text) => text.slice(0, 360))
                .join('\n');
              translator = await createChapterTranslator(
                request.bookLanguage,
                sample,
                request.targetLanguage,
                controller.signal,
                {
                  engine,
                  aiSettings,
                  bookContext: {
                    bookTitle: request.bookTitle,
                    bookAuthor: request.bookAuthor,
                    glossary,
                  },
                },
              );
            } finally {
              reqController.signal.removeEventListener('abort', onReqAbortDuringInit);
            }
            if (isSuperseded()) {
              translator.dispose();
              return;
            }
            const idleTimer = window.setTimeout(() => {
              if (cachedTranslatorRef.current?.key === cacheKey) {
                disposeCachedTranslator();
              }
            }, TRANSLATOR_IDLE_TTL_MS);
            handle = { key: cacheKey, engine, translator, controller, idleTimer };
            cachedTranslatorRef.current = handle;
          } else {
            window.clearTimeout(handle.idleTimer);
            handle.idleTimer = window.setTimeout(() => {
              if (cachedTranslatorRef.current?.key === cacheKey) {
                disposeCachedTranslator();
              }
            }, TRANSLATOR_IDLE_TTL_MS);
          }

          const translated = await handle.translator.translate(missing, {
            contextBefore: request.contextBefore,
            chapterTitle: request.chapterTitle,
            signal: reqController.signal,
          });
          if (isSuperseded()) return;

          Object.assign(paragraphs, translated);

          // Best-effort local persistence on desktop when this book exists on desktop's shelf.
          if (canUseLocalCache && booksRef.current.some((b) => b.id === request.bookId)) {
            const latest = await getChapterTranslation(
              request.bookId,
              request.chapterIndex,
              request.targetLanguage,
            ).catch(() => undefined);
            const baseParagraphs = hasReusableChapterTranslation(latest, request.signature, engine)
              ? latest.paragraphs
              : (existingCache?.paragraphs ?? {});
            const merged: ChapterTranslation = {
              signature: request.signature,
              engine,
              promptVersion: engine === 'llm' ? LLM_TRANSLATION_PROMPT_VERSION : undefined,
              updatedAt: Date.now(),
              paragraphs: { ...baseParagraphs, ...translated },
            };
            void saveChapterTranslation(
              request.bookId,
              request.chapterIndex,
              request.targetLanguage,
              merged,
              { silent: true },
            )
              .then(() => {
                emitChapterTranslationUpdated({
                  bookId: request.bookId,
                  engine,
                  language: request.targetLanguage,
                  chapterIndex: request.chapterIndex,
                  translation: merged,
                });
              })
              .catch(() => {});
          }

          if (isSuperseded()) return;
          await reply({
            reqId: request.reqId,
            ok: true,
            engine,
            paragraphs,
          });
        } catch (error) {
          if (isSuperseded()) return;
          invalidateAiAndMt();
          disposeCachedTranslator();
          await reply({
            reqId: request.reqId,
            ok: false,
            errorCode: classifyLiveDesktopError(error),
          });
        }
      } finally {
        adjustLocalWorkloadCount('live_translation', -1);
        if (activeByDeviceRef.current.get(entry.fromDevice) === reqController) {
          activeByDeviceRef.current.delete(entry.fromDevice);
        }
      }
    };

    const drain = async () => {
      if (processingRef.current || disposed) return;
      processingRef.current = true;
      try {
        while (!disposed && queueRef.current.length > 0) {
          const next = queueRef.current.shift()!;
          await processRequest(next);
        }
      } finally {
        processingRef.current = false;
        if (!disposed && queueRef.current.length > 0) {
          void drain();
        }
      }
    };

    const onBusEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail || detail.type !== 'translate.request') return;
      const targetDevice = typeof detail.payload?.targetDevice === 'string'
        ? detail.payload.targetDevice.trim()
        : '';
      if (targetDevice && targetDevice !== getOrCreateDeviceId()) return;
      const secret = getActiveDeviceBusSecret();
      if (!secret) return;
      void parseEncryptedLiveTranslateRequest(secret, detail.payload).then((req) => {
        if (!req || disposed) return;
        if (seenIdsRef.current.includes(req.reqId)) return;
        seenIdsRef.current.push(req.reqId);
        if (seenIdsRef.current.length > MAX_SEEN_REQUEST_IDS) {
          seenIdsRef.current.shift();
        }
        // Abort any stale in-flight request from the same device immediately
        // and replace queued requests so fast mobile page turns prioritize
        // the page the reader is on now.
        activeByDeviceRef.current.get(detail.device)?.abort();
        queueRef.current = queueRef.current.filter((item) => item.fromDevice !== detail.device);
        queueRef.current.push({
          fromDevice: detail.device,
          receivedAt: Date.now(),
          request: req,
        });
        if (queueRef.current.length > MAX_QUEUED_REQUESTS) {
          queueRef.current.shift();
        }
        void drain();
      });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') invalidateAiAndMt();
    };

    window.addEventListener(DEVICE_BUS_EVENT, onBusEvent);
    window.addEventListener('plip:translation-defaults-changed', invalidateDefaults);
    window.addEventListener('plip:library-synced', invalidateAllConfig);
    window.addEventListener('focus', invalidateAiAndMt);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      setLocalWorkloadCount('live_translation', 0);
      queueRef.current = [];
      for (const activeController of activeByDeviceRef.current.values()) {
        activeController.abort();
      }
      activeByDeviceRef.current.clear();
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
      window.removeEventListener('plip:translation-defaults-changed', invalidateDefaults);
      window.removeEventListener('plip:library-synced', invalidateAllConfig);
      window.removeEventListener('focus', invalidateAiAndMt);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      disposeCachedTranslator();
    };
  }, [booksRef, cloudConnected, desktop]);
}
