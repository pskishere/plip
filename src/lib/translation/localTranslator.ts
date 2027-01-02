import { sha256 } from '@noble/hashes/sha2.js';
import { gunzipSync } from 'fflate';
import {
  fetchModelMirrorsManifest,
  invalidateDownloadRouteProbe,
  resolveEffectiveDownloadRoute,
} from '../downloadRoute';
import { isTauriApp } from '../native/tauriBridge';

const MODEL_HOST = 'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const ENGINE_PATH = 'translation-engine/0.4.9/translator-worker.js';
const RELEASES = ['Release Android', 'Release', 'Release Desktop', 'Nightly'];
const PACK_CACHE = 'plip-translation-models-v1';
const PAIR_PATTERN = /^[a-z]{2,3}(?:_[a-z]+)?-[a-z]{2,3}(?:_[a-z]+)?$/;
const MODEL_CACHE_ROOT = new URL('models/', MODEL_HOST);

export const LOCAL_TRANSLATION_PACKS_CHANGED = 'plip:local-translation-packs-changed';

type PackCacheState = { revision: number; pending: Promise<void> };
const packCacheStates = new Map<string, PackCacheState>();

type ModelFile = { path: string; uncompressedSize?: number; uncompressedHash?: string };
type ModelFiles = {
  model: ModelFile;
  lexicalShortlist: ModelFile;
  vocab?: ModelFile;
  srcVocab?: ModelFile;
  trgVocab?: ModelFile;
};
type Model = { from: string; to: string; files: ModelFiles };
type Registry = { models: Record<string, { releaseStatus: string | null; files: ModelFiles }[]> };
type WorkerReply<T> = { id: number; result?: T; error?: { message?: string } };
type WorkerTranslation = { target: { text: string } };

class LocalTranslationError extends Error {
  readonly code: 'unsupported' | 'download' | 'engine';
  constructor(code: 'unsupported' | 'download' | 'engine', message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = 'LocalTranslationError';
  }
}

const pairKey = (from: string, to: string) => `${from}-${to}`;

async function openPackCache() {
  try { return await globalThis.caches?.open(PACK_CACHE); } catch { return undefined; }
}

function packCacheState(pair: string): PackCacheState {
  let state = packCacheStates.get(pair);
  if (!state) {
    state = { revision: 0, pending: Promise.resolve() };
    packCacheStates.set(pair, state);
  }
  return state;
}

function mutatePackCache(state: PackCacheState, action: () => Promise<void>) {
  const result = state.pending.then(action);
  state.pending = result.catch(() => {});
  return result;
}

function cachedModelPair(request: Request): string | undefined {
  const url = new URL(request.url);
  if (url.origin !== MODEL_CACHE_ROOT.origin || !url.pathname.startsWith(MODEL_CACHE_ROOT.pathname)) return;
  const path = url.pathname.slice(MODEL_CACHE_ROOT.pathname.length);
  const pair = /^([^/]+)\/.+\.gz$/.exec(path)?.[1];
  if (pair && PAIR_PATTERN.test(pair)) return pair;
}

export async function listLocalTranslationPacks(): Promise<{ from: string; to: string }[]> {
  const cache = await openPackCache();
  if (!cache) return [];
  const pairs = new Set((await cache.keys()).map(cachedModelPair).filter(pair => pair !== undefined));
  return [...pairs].sort().map(pair => {
    const [from, to] = pair.split('-');
    return { from, to };
  });
}

function dispatchPacksChanged() {
  const target = typeof window !== 'undefined' ? window : globalThis;
  if (typeof target.dispatchEvent === 'function') {
    target.dispatchEvent(new Event(LOCAL_TRANSLATION_PACKS_CHANGED));
  }
}

function getBaseUri() {
  if (typeof document !== 'undefined' && document.baseURI) return document.baseURI;
  if (typeof location !== 'undefined' && location.href) return location.href;
  return 'https://plip.local/';
}

export async function removeLocalTranslationPack(from: string, to: string): Promise<void> {
  const pair = pairKey(from, to);
  if (!PAIR_PATTERN.test(pair)) throw new Error('Invalid local translation model pair');
  const state = packCacheState(pair);
  // Invalidate downloads begun before deletion, even when their network reply
  // arrives after all previously cached files have been removed.
  state.revision++;
  sharedRuntime.evictPair(pair);
  await mutatePackCache(state, async () => {
    const cache = await openPackCache();
    if (!cache) throw new Error('Offline translation cache is not accessible');
    const requests = (await cache.keys()).filter(request => cachedModelPair(request) === pair);
    await Promise.all(requests.map(request => cache.delete(request)));
    dispatchPacksChanged();
  });
}

async function withDownloadTimeout<T>(signal: AbortSignal, milliseconds: number, download: (signal: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const timer = globalThis.setTimeout(() => controller.abort(new DOMException('Translation download timed out', 'TimeoutError')), milliseconds);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await download(controller.signal);
  } finally {
    signal.removeEventListener('abort', abort);
    globalThis.clearTimeout(timer);
    controller.abort();
  }
}

async function fetchModelAsset(url: URL, signal: AbortSignal, cache: RequestCache = 'default') {
  signal.throwIfAborted();
  const assetPath = url.href.startsWith(MODEL_HOST) ? url.href.slice(MODEL_HOST.length) : null;

  // On native Tauri builds, delegate to the unified Rust downloader so Bergamot
  // benefits from automatic network-based mirror switching (ModelScope / site / GCS)
  // and safe redirect handling without static capability URL lock-in.
  if (isTauriApp() && assetPath) {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<ArrayBuffer | number[]>('fetch_translation_model_asset', { assetPath });
    signal.throwIfAborted();
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw);
    return new Response(bytes, { status: 200 });
  }

  const options = { signal, cache, credentials: 'omit', referrerPolicy: 'no-referrer' } satisfies RequestInit;
  const loc = typeof location !== 'undefined' ? location : undefined;

  if (!assetPath) {
    const response = await fetch(url, { ...options, redirect: 'error' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }

  const [manifest, effectiveRoute] = await Promise.all([
    fetchModelMirrorsManifest().catch(() => ({ bergamotBases: [] as string[] })),
    resolveEffectiveDownloadRoute().catch(() => 'cn' as const),
  ]);
  signal.throwIfAborted();

  const proxyUrl = new URL(`api/translation-models/${assetPath}`, getBaseUri());
  const domesticUrls = [
    ...manifest.bergamotBases.map(base => new URL(assetPath, base)),
    proxyUrl,
  ];
  const ordered = effectiveRoute === 'official'
    ? [url, ...domesticUrls]
    : [...domesticUrls, url];
  const seen = new Set<string>();
  const candidates = ordered.filter(candidate => {
    if (seen.has(candidate.href)) return false;
    seen.add(candidate.href);
    return true;
  });

  let lastError: unknown = new Error('Could not download translation model asset');
  for (let i = 0; i < candidates.length; i += 1) {
    signal.throwIfAborted();
    const candidate = candidates[i]!;
    const isSameOrigin = Boolean(loc && candidate.origin === loc.origin);
    const isOfficial = candidate.href === url.href;
    try {
      const response = await fetch(candidate, {
        ...options,
        redirect: isOfficial ? 'error' : 'follow',
        credentials: isSameOrigin ? 'same-origin' : 'omit',
      });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
    }
    if (i === 0) invalidateDownloadRouteProbe();
  }
  throw lastError;
}

/**
 * The worker that runs the offline translation models.
 *
 * The worker holds the loaded Bergamot models in its own heap, which the page
 * cannot see and cannot free. A shared warm worker is reused across chapter
 * translations and consecutive word lookups, then freed and terminated after an
 * idle timeout so a phone does not keep tens of megabytes of model data alive
 * behind a closed translation panel.
 */
export const WORKER_IDLE_UNLOAD_MS = 120_000;

async function loadRegistry(signal: AbortSignal) {
  try {
    const url = new URL('db/models.json', MODEL_HOST);
    const cache = await openPackCache();
    const cached = await cache?.match(url.href).catch(() => undefined);
    const registry = await withDownloadTimeout<Registry>(signal, 20_000, async downloadSignal => {
      const savedAt = Number(cached?.headers.get('x-plip-saved-at'));
      if (cached && Date.now() - savedAt < 86_400_000) return cached.json();
      try {
        const response = await fetchModelAsset(url, downloadSignal);
        const data: Registry = await response.json();
        await cache?.put(url.href, new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', 'x-plip-saved-at': String(Date.now()) },
        })).catch(() => {});
        return data;
      } catch (error) {
        signal.throwIfAborted();
        if (cached) return cached.json();
        throw error;
      }
    });
    const models = new Map<string, Model>();
    for (const [pair, candidates] of Object.entries(registry.models)) {
      if (!PAIR_PATTERN.test(pair)) continue;
      const [from, to] = pair.split('-');
      const preferred = RELEASES.map(status => candidates.find(model => model.releaseStatus === status)).find(Boolean);
      if (preferred) models.set(pair, { from, to, files: preferred.files });
    }
    return models;
  } catch (cause) {
    signal.throwIfAborted();
    throw new LocalTranslationError('download', 'Could not load the Mozilla translation model registry', { cause });
  }
}

async function loadModelFile(
  file: ModelFile, pair: string, signal: AbortSignal, storage: { cache?: Cache; state: PackCacheState; revision: number },
): Promise<ArrayBuffer> {
  const prefix = `models/${pair}/`;
  if (!file.path.startsWith(prefix) || !/^[a-zA-Z0-9_./-]+\.gz$/.test(file.path) ||
      file.path.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Invalid Mozilla model asset path');
  }

  const url = new URL(file.path, MODEL_HOST);
  const key = new URL(url);
  if (file.uncompressedHash) key.searchParams.set('sha256', file.uncompressedHash);
  const { cache, state, revision } = storage;
  const cached = await cache?.match(key.href).catch(() => undefined);
  if (cached) {
    try {
      // Cache entries under `?sha256=<hash>` were verified before storage; skip
      // redundant SHA-256 re-hashing on cache hits while retaining size checks.
      return await decodeModelFile(cached, file, signal, { verifyHash: false });
    } catch {
      signal.throwIfAborted();
      await mutatePackCache(state, async () => {
        if (state.revision === revision) await cache?.delete(key.href);
      }).catch(() => {});
    }
  }

  const response = await fetchModelAsset(url, signal, cache ? 'no-store' : 'force-cache');
  if (!cache) return decodeModelFile(response, file, signal, { verifyHash: true });
  const compressed = await response.blob();
  const data = await decodeModelFile(new Response(compressed), file, signal, { verifyHash: true });
  await mutatePackCache(state, async () => {
    if (state.revision !== revision || signal.aborted) return;
    await cache.put(key.href, new Response(compressed));
    dispatchPacksChanged();
  }).catch(() => {});
  return data;
}

async function decodeModelFile(
  response: Response,
  file: ModelFile,
  signal: AbortSignal,
  options: { verifyHash: boolean },
): Promise<ArrayBuffer> {
  let buffer: ArrayBuffer;
  if (typeof DecompressionStream === 'function' && response.body) {
    buffer = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  } else {
    const inflated = gunzipSync(new Uint8Array(await response.arrayBuffer()));
    buffer = inflated.byteOffset === 0 && inflated.byteLength === inflated.buffer.byteLength
      ? inflated.buffer as ArrayBuffer
      : inflated.slice().buffer;
  }
  signal.throwIfAborted();
  if (file.uncompressedSize !== undefined && buffer.byteLength !== file.uncompressedSize) {
    throw new Error('Mozilla model size verification failed');
  }
  if (options.verifyHash && file.uncompressedHash) {
    const digest = globalThis.crypto?.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)) : sha256(new Uint8Array(buffer));
    const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    if (hex !== file.uncompressedHash) throw new Error('Mozilla model hash verification failed');
  }
  return buffer;
}

async function loadModel(model: Model, signal: AbortSignal) {
  const { files } = model;
  const vocabFiles = files.vocab ? [files.vocab] : [files.srcVocab, files.trgVocab];
  const pair = pairKey(model.from, model.to);
  const state = packCacheState(pair);
  const revision = state.revision;
  try {
    if (!files.model.uncompressedHash) throw new Error('Mozilla model hash is missing');
    await state.pending;
    const storage = { cache: await openPackCache(), state, revision };
    const [modelData, shortlist, ...vocabs] = await withDownloadTimeout(signal, 120_000, downloadSignal =>
      Promise.all([files.model, files.lexicalShortlist, ...vocabFiles].map(file => {
        if (!file) throw new Error('Mozilla model vocabulary is missing');
        return loadModelFile(file, pair, downloadSignal, storage);
      })));
    return { model: modelData, shortlist, vocabs };
  } catch (cause) {
    signal.throwIfAborted();
    throw new LocalTranslationError('download', `Could not load translation model ${pair}`, { cause });
  }
}

function findModels(registry: Map<string, Model>, from: string, to: string) {
  const direct = registry.get(pairKey(from, to));
  if (direct) return [direct];
  const toEnglish = registry.get(pairKey(from, 'en'));
  const fromEnglish = registry.get(pairKey('en', to));
  if (toEnglish && fromEnglish) return [toEnglish, fromEnglish];
  throw new LocalTranslationError('unsupported', `No local translation model for ${from} → ${to}`);
}

class SharedLocalTranslatorRuntime {
  private worker: Worker | undefined;
  private workerController: AbortController | undefined;
  private sequence = 0;
  private registry: Map<string, Model> | undefined;
  private operation: Promise<void> = Promise.resolve();
  private readonly loaded = new Map<string, Pick<Model, 'from' | 'to'>>();
  private activeHandles = 0;
  private activeJobs = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  private clearIdleTimer() {
    if (this.idleTimer !== undefined) {
      globalThis.clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleUnload() {
    this.clearIdleTimer();
    if (!this.worker || this.activeJobs > 0) return;
    this.idleTimer = globalThis.setTimeout(() => {
      this.idleTimer = undefined;
      if (this.activeJobs > 0) return;
      this.resetWorker(true);
    }, WORKER_IDLE_UNLOAD_MS);
    if (typeof this.idleTimer === 'object' && this.idleTimer !== null && 'unref' in this.idleTimer) {
      (this.idleTimer as { unref(): void }).unref();
    }
  }

  private resetWorker(freeModelsFirst = false) {
    this.clearIdleTimer();
    const currentWorker = this.worker;
    this.worker = undefined;
    const controller = this.workerController;
    this.workerController = undefined;
    if (currentWorker && freeModelsFirst) {
      for (const model of this.loaded.values()) {
        try {
          currentWorker.postMessage({ id: ++this.sequence, name: 'freeTranslationModel', args: [model] });
        } catch {
          // The worker is gone; nothing to release.
        }
      }
    }
    this.loaded.clear();
    controller?.abort(new LocalTranslationError('engine', 'Translation worker was released'));
    currentWorker?.terminate();
  }

  release() {
    this.resetWorker(true);
    this.registry = undefined;
  }

  evictPair(pair: string) {
    if (!this.loaded.has(pair)) return;
    if (this.activeJobs === 0) {
      this.resetWorker(true);
    }
  }

  acquireHandle() {
    this.activeHandles++;
    this.clearIdleTimer();
  }

  releaseHandle() {
    this.activeHandles = Math.max(0, this.activeHandles - 1);
    if (this.activeHandles === 0 && this.activeJobs === 0 && this.worker && this.idleTimer === undefined) {
      this.scheduleIdleUnload();
    }
  }

  enqueueTranslate(from: string, to: string, texts: string[], localSignal: AbortSignal): Promise<string[]> {
    const result = this.operation.then(() => this.translateBatch(from, to, texts, localSignal));
    this.operation = result.then(() => {}, () => {});
    return result;
  }

  private callWorker<T>(
    currentWorker: Worker,
    workerSignal: AbortSignal,
    name: string,
    args: unknown[],
    transfers: Transferable[],
    localSignal: AbortSignal,
  ): Promise<T> {
    localSignal.throwIfAborted();
    if (workerSignal.aborted) {
      return Promise.reject(workerSignal.reason ?? new LocalTranslationError('engine', 'Translation worker was released'));
    }
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        currentWorker.removeEventListener('message', onMessage);
        currentWorker.removeEventListener('error', onError);
        currentWorker.removeEventListener('messageerror', onError);
        localSignal.removeEventListener('abort', onLocalAbort);
        workerSignal.removeEventListener('abort', onWorkerAbort);
        globalThis.clearTimeout(timer);
      };
      const fail = (cause: unknown) => {
        cleanup();
        reject(cause);
      };
      const onMessage = ({ data }: MessageEvent<WorkerReply<T>>) => {
        if (data?.id !== id) return;
        if (data.error) {
          fail(new LocalTranslationError('engine', data.error.message ?? 'Translation worker failed'));
          return;
        }
        cleanup();
        resolve(data.result as T);
      };
      const onError = () => fail(new LocalTranslationError('engine', 'Translation worker failed'));
      const onLocalAbort = () => fail(localSignal.reason);
      const onWorkerAbort = () => fail(workerSignal.reason ?? new LocalTranslationError('engine', 'Translation worker was released'));
      const timer = globalThis.setTimeout(
        () => fail(new LocalTranslationError('engine', 'Translation worker timed out')),
        60_000,
      );
      currentWorker.addEventListener('message', onMessage);
      currentWorker.addEventListener('error', onError);
      currentWorker.addEventListener('messageerror', onError);
      localSignal.addEventListener('abort', onLocalAbort, { once: true });
      workerSignal.addEventListener('abort', onWorkerAbort, { once: true });
      try {
        currentWorker.postMessage({ id, name, args }, transfers);
      } catch (cause) {
        fail(new LocalTranslationError('engine', 'Could not message translation worker', { cause }));
      }
    });
  }

  private async ensureWorker(localSignal: AbortSignal): Promise<{ worker: Worker; workerSignal: AbortSignal }> {
    if (this.worker && this.workerController) {
      return { worker: this.worker, workerSignal: this.workerController.signal };
    }
    const created = new Worker(new URL(ENGINE_PATH, getBaseUri()));
    const controller = new AbortController();
    this.worker = created;
    this.workerController = controller;
    await this.callWorker(created, controller.signal, 'initialize', [{ cacheSize: 2048 }], [], localSignal);
    return { worker: created, workerSignal: controller.signal };
  }

  private async translateBatch(from: string, to: string, texts: string[], localSignal: AbortSignal): Promise<string[]> {
    localSignal.throwIfAborted();
    if (!texts.length || from === to) return texts.slice();
    this.clearIdleTimer();
    this.activeJobs++;
    let workerStateDirty = false;
    try {
      this.registry ??= await loadRegistry(localSignal);
      const models = findModels(this.registry, from, to);
      const wanted = new Set(models.map(model => pairKey(model.from, model.to)));

      if (this.worker && this.workerController) {
        const existingWorker = this.worker;
        const existingSignal = this.workerController.signal;
        for (const [key, model] of Array.from(this.loaded.entries())) {
          if (wanted.has(key)) continue;
          workerStateDirty = true;
          await this.callWorker(existingWorker, existingSignal, 'freeTranslationModel', [model], [], localSignal);
          this.loaded.delete(key);
          workerStateDirty = false;
        }
      }

      const missingModels = models.filter(model => !this.loaded.has(pairKey(model.from, model.to)));
      const prepared = new Map<string, { model: Model; files: Awaited<ReturnType<typeof loadModel>> }>();
      if (missingModels.length > 0) {
        const fetched = await Promise.all(
          missingModels.map(async model => ({
            key: pairKey(model.from, model.to),
            model,
            files: await loadModel(model, localSignal),
          })),
        );
        for (const entry of fetched) {
          prepared.set(entry.key, { model: entry.model, files: entry.files });
        }
      }
      localSignal.throwIfAborted();

      workerStateDirty = !this.worker;
      const { worker: currentWorker, workerSignal } = await this.ensureWorker(localSignal);
      workerStateDirty = false;

      const stillMissing = models.filter(model => {
        const key = pairKey(model.from, model.to);
        return !this.loaded.has(key) && !prepared.has(key);
      });
      if (stillMissing.length > 0) {
        const refetched = await Promise.all(
          stillMissing.map(async model => ({
            key: pairKey(model.from, model.to),
            model,
            files: await loadModel(model, localSignal),
          })),
        );
        for (const entry of refetched) {
          prepared.set(entry.key, { model: entry.model, files: entry.files });
        }
        localSignal.throwIfAborted();
      }

      for (const model of models) {
        const key = pairKey(model.from, model.to);
        if (this.loaded.has(key)) continue;
        const entry = prepared.get(key);
        if (!entry) continue;
        const pair = { from: model.from, to: model.to };
        workerStateDirty = true;
        await this.callWorker(
          currentWorker,
          workerSignal,
          'loadTranslationModel',
          [pair, entry.files],
          [entry.files.model, entry.files.shortlist, ...entry.files.vocabs],
          localSignal,
        );
        this.loaded.set(key, pair);
        workerStateDirty = false;
      }

      const responses = await this.callWorker<WorkerTranslation[]>(
        currentWorker,
        workerSignal,
        'translate',
        [{
          models: models.map(({ from: src, to: dst }) => ({ from: src, to: dst })),
          texts: texts.map(text => ({ text, html: false, qualityScores: false })),
        }],
        [],
        localSignal,
      );
      const translations = responses.map(response => response.target.text);
      if (translations.length !== texts.length || translations.some(text => typeof text !== 'string' || !text.trim())) {
        throw new Error('Incomplete local translation');
      }
      return translations;
    } catch (cause) {
      if (cause instanceof LocalTranslationError && (cause.code === 'download' || cause.code === 'unsupported')) {
        throw cause;
      }
      if (localSignal.aborted) {
        if (workerStateDirty) {
          this.resetWorker(false);
        }
        localSignal.throwIfAborted();
      }
      this.resetWorker(false);
      if (cause instanceof LocalTranslationError) throw cause;
      throw new LocalTranslationError('engine', 'Local translation failed', { cause });
    } finally {
      this.activeJobs--;
      if (this.activeJobs === 0 && this.worker) {
        this.scheduleIdleUnload();
      }
    }
  }
}

const sharedRuntime = new SharedLocalTranslatorRuntime();

export function releaseSharedLocalTranslator(): void {
  sharedRuntime.release();
}

export async function createLocalTranslator(signal: AbortSignal): Promise<{
  translate(from: string, to: string, texts: string[]): Promise<string[]>;
  dispose(): void;
}> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const localSignal = controller.signal;
  let disposed = false;
  sharedRuntime.acquireHandle();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', dispose);
    controller.abort(signal.reason ?? new DOMException('Local translator disposed', 'AbortError'));
    sharedRuntime.releaseHandle();
  };
  signal.addEventListener('abort', dispose, { once: true });

  return {
    translate(from, to, texts) {
      if (localSignal.aborted) {
        return Promise.reject(localSignal.reason);
      }
      return sharedRuntime.enqueueTranslate(from, to, texts, localSignal);
    },
    dispose,
  };
}
