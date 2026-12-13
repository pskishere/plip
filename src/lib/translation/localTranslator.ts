import { sha256 } from '@noble/hashes/sha2.js';
import { gunzipSync } from 'fflate';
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
  constructor(readonly code: 'unsupported' | 'download' | 'engine', message: string, options?: ErrorOptions) {
    super(message, options);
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

export async function removeLocalTranslationPack(from: string, to: string): Promise<void> {
  const pair = pairKey(from, to);
  if (!PAIR_PATTERN.test(pair)) throw new Error('Invalid local translation model pair');
  const state = packCacheState(pair);
  // Invalidate downloads begun before deletion, even when their network reply
  // arrives after all previously cached files have been removed.
  state.revision++;
  await mutatePackCache(state, async () => {
    const cache = await openPackCache();
    if (!cache) throw new Error('Offline translation cache is not accessible');
    const requests = (await cache.keys()).filter(request => cachedModelPair(request) === pair);
    await Promise.all(requests.map(request => cache.delete(request)));
    window.dispatchEvent(new Event(LOCAL_TRANSLATION_PACKS_CHANGED));
  });
}

async function withDownloadTimeout<T>(signal: AbortSignal, milliseconds: number, download: (signal: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const timer = window.setTimeout(() => controller.abort(new DOMException('Translation download timed out', 'TimeoutError')), milliseconds);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await download(controller.signal);
  } finally {
    signal.removeEventListener('abort', abort);
    window.clearTimeout(timer);
    controller.abort();
  }
}

async function fetchModelAsset(url: URL, signal: AbortSignal, cache: RequestCache = 'default') {
  const options = { signal, cache, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' } satisfies RequestInit;
  // A packaged WebView has a custom origin, which the official model storage does not accept for browser CORS.
  const packaged = isTauriApp() && (location.protocol === 'tauri:' || location.hostname === 'tauri.localhost');
  if (packaged) {
    const response = await (await import('@tauri-apps/plugin-http')).fetch(url, { ...options, maxRedirections: 0, connectTimeout: 20_000 });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }
  const requestUrl = !isTauriApp() && url.href.startsWith(MODEL_HOST)
    ? new URL(`api/translation-models/${url.href.slice(MODEL_HOST.length)}`, document.baseURI)
    : url;
  const response = await fetch(requestUrl, {
    ...options,
    credentials: requestUrl.origin === location.origin ? 'same-origin' : 'omit',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

/**
 * The worker that runs the offline translation models.
 *
 * The worker holds the loaded Bergamot models in its own heap, which the page
 * cannot see and cannot free. The page therefore asks the worker to drop the
 * models it no longer needs, and asks it to go idle when the reader is left
 * alone for a while, so a phone does not keep tens of megabytes of model data
 * alive behind a closed translation panel.
 */
const WORKER_IDLE_UNLOAD_MS = 120_000;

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
      return await decodeModelFile(cached, file, signal);
    } catch {
      signal.throwIfAborted();
      await mutatePackCache(state, async () => {
        if (state.revision === revision) await cache?.delete(key.href);
      }).catch(() => {});
    }
  }

  const response = await fetchModelAsset(url, signal, cache ? 'no-store' : 'force-cache');
  if (!cache) return decodeModelFile(response, file, signal);
  const compressed = await response.blob();
  const data = await decodeModelFile(new Response(compressed), file, signal);
  await mutatePackCache(state, async () => {
    if (state.revision !== revision || signal.aborted) return;
    await cache.put(key.href, new Response(compressed));
    window.dispatchEvent(new Event(LOCAL_TRANSLATION_PACKS_CHANGED));
  }).catch(() => {});
  return data;
}

async function decodeModelFile(response: Response, file: ModelFile, signal: AbortSignal): Promise<ArrayBuffer> {
  const buffer = typeof DecompressionStream === 'function' && response.body
    ? await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    : gunzipSync(new Uint8Array(await response.arrayBuffer())).buffer as ArrayBuffer;
  signal.throwIfAborted();
  if (file.uncompressedSize !== undefined && buffer.byteLength !== file.uncompressedSize) {
    throw new Error('Mozilla model size verification failed');
  }
  if (file.uncompressedHash) {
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

export async function createLocalTranslator(signal: AbortSignal): Promise<{
  translate(from: string, to: string, texts: string[]): Promise<string[]>;
  dispose(): void;
}> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const localSignal = controller.signal;
  let worker: Worker | undefined;
  let sequence = 0;
  let registry: Map<string, Model> | undefined;
  let operation: Promise<void> = Promise.resolve();
  const loaded = new Map<string, Pick<Model, 'from' | 'to'>>();
  /** The models the worker still holds; emptied when the worker goes idle. */
  const workerModels = new Map<string, Pick<Model, 'from' | 'to'>>();
  let idleTimer = 0;

  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    controller.abort(signal.reason);
    window.clearTimeout(idleTimer);
    idleTimer = 0;
    worker?.terminate();
    loaded.clear();
    workerModels.clear();
  };
  signal.addEventListener('abort', dispose, { once: true });

  function callWorker<T>(currentWorker: Worker, name: string, args: unknown[], transfers: Transferable[] = []) {
    localSignal.throwIfAborted();
    const id = ++sequence;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        currentWorker.removeEventListener('message', onMessage);
        currentWorker.removeEventListener('error', onError);
        currentWorker.removeEventListener('messageerror', onError);
        localSignal.removeEventListener('abort', onAbort);
        window.clearTimeout(timer);
      };
      const fail = (cause: unknown) => {
        cleanup();
        reject(cause);
      };
      const onMessage = ({ data }: MessageEvent<WorkerReply<T>>) => {
        if (data.id !== id) return;
        if (data.error) {
          fail(new LocalTranslationError('engine', data.error.message ?? 'Translation worker failed'));
          return;
        }
        cleanup();
        resolve(data.result as T);
      };
      const onError = () => fail(new LocalTranslationError('engine', 'Translation worker failed'));
      const onAbort = () => fail(localSignal.reason);
      const timer = window.setTimeout(() => fail(new LocalTranslationError('engine', 'Translation worker timed out')), 60_000);
      currentWorker.addEventListener('message', onMessage);
      currentWorker.addEventListener('error', onError);
      currentWorker.addEventListener('messageerror', onError);
      localSignal.addEventListener('abort', onAbort, { once: true });
      try {
        currentWorker.postMessage({ id, name, args }, transfers);
      } catch (cause) {
        fail(new LocalTranslationError('engine', 'Could not message translation worker', { cause }));
      }
    });
  }

  async function translateBatch(from: string, to: string, texts: string[]) {
    localSignal.throwIfAborted();
    if (!texts.length || from === to) return texts.slice();
    registry ??= await loadRegistry(localSignal);
    const models = findModels(registry, from, to);
    try {
      if (!worker) {
        worker = new Worker(new URL(ENGINE_PATH, document.baseURI));
        await callWorker(worker, 'initialize', [{ cacheSize: 2048 }]);
      }
      const currentWorker = worker;
      const wanted = new Set(models.map(model => pairKey(model.from, model.to)));
      for (const [key, model] of loaded) {
        if (wanted.has(key)) continue;
        await callWorker(currentWorker, 'freeTranslationModel', [model]);
        loaded.delete(key);
        workerModels.delete(key);
      }
      for (const model of models) {
        const key = pairKey(model.from, model.to);
        if (loaded.has(key)) continue;
        const files = await loadModel(model, localSignal);
        const pair = { from: model.from, to: model.to };
        await callWorker(currentWorker, 'loadTranslationModel', [pair, files], [files.model, files.shortlist, ...files.vocabs]);
        loaded.set(key, pair);
        workerModels.set(key, pair);
      }
      const responses = await callWorker<WorkerTranslation[]>(currentWorker, 'translate', [{
        models: models.map(({ from, to }) => ({ from, to })),
        texts: texts.map(text => ({ text, html: false, qualityScores: false })),
      }]);
      const translations = responses.map(response => response.target.text);
      if (translations.length !== texts.length || translations.some(text => typeof text !== 'string' || !text.trim())) {
        throw new Error('Incomplete local translation');
      }
      // The worker keeps the models in its own heap. When the reader leaves the
      // translation alone for a while, they are freed so a phone does not keep
      // tens of megabytes of model data behind a closed panel.
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        if (!worker) return;
        for (const model of workerModels.values()) {
          try {
            worker.postMessage({ id: ++sequence, name: 'freeTranslationModel', args: [model] });
          } catch {
            // The worker is gone; nothing to release.
          }
        }
        workerModels.clear();
        loaded.clear();
      }, WORKER_IDLE_UNLOAD_MS);
      return translations;
    } catch (cause) {
      if (cause instanceof LocalTranslationError && cause.code === 'download') throw cause;
      worker?.terminate();
      worker = undefined;
      loaded.clear();
      localSignal.throwIfAborted();
      if (cause instanceof LocalTranslationError) throw cause;
      throw new LocalTranslationError('engine', 'Local translation failed', { cause });
    }
  }

  return {
    translate(from, to, texts) {
      const result = operation.then(() => translateBatch(from, to, texts));
      operation = result.then(() => {}, () => {});
      return result;
    },
    dispose,
  };
}
