/**
 * Desktop-only, App-Store-safe client bridge for Plip's native local GGUF
 * embedding runtime (backed by the shared `llama-server` binary).
 *
 * In `app-store` builds, `LOCAL_EMBED_BUILD_ENABLED` folds to `false` at build
 * time so all `local_embed_*` Tauri invoke calls are dead-code eliminated from
 * the bundle.
 */

import { invoke } from '@tauri-apps/api/core';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from './tauriBridge';

export interface LocalEmbedStatus {
  readonly supported: boolean;
  readonly ready: boolean;
  readonly runtimeReady: boolean;
  readonly modelReady: boolean;
  readonly running: boolean;
  readonly runtimePath: string | null;
  readonly modelsDir: string | null;
  readonly activeModel: string | null;
  readonly selectedModel: string | null;
  readonly availableModels: readonly string[];
  readonly message: string;
}

export interface LocalEmbedResponse {
  readonly modelName: string;
  readonly dimensions: number;
  readonly embeddings: number[][];
}

export interface LocalEmbedOptions {
  readonly modelName?: string | null;
  readonly normalize?: boolean;
}

const LOCAL_EMBED_BUILD_ENABLED =
  typeof import.meta.env === 'undefined' || import.meta.env.MODE !== 'app-store';

const MAX_MODEL_NAME_LENGTH = 255;

const UNSUPPORTED_LOCAL_EMBED_STATUS: LocalEmbedStatus = Object.freeze({
  supported: false,
  ready: false,
  runtimeReady: false,
  modelReady: false,
  running: false,
  runtimePath: null,
  modelsDir: null,
  activeModel: null,
  selectedModel: null,
  availableModels: Object.freeze([]),
  message: 'Local GGUF embeddings are only available on desktop non-App-Store builds.',
});

/**
 * Validates an optional GGUF model filename override before crossing Tauri IPC.
 * Returns the trimmed single-segment `.gguf` filename, or `null` when omitted/blank.
 */
export function normalizeLocalEmbedModelName(modelName?: string | null): string | null {
  if (modelName == null) return null;
  const trimmed = modelName.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    trimmed.length > MAX_MODEL_NAME_LENGTH
    || trimmed.startsWith('.')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || trimmed.includes(':')
    || /[\u0000-\u001f\u007f]/.test(trimmed)
    || !lower.endsWith('.gguf')
    || trimmed.length <= '.gguf'.length
    || lower.includes('.part.')
    || lower.includes('.tmp.')
  ) {
    throw new Error(`local_embed_invalid_model_name: ${trimmed}`);
  }
  return trimmed;
}

export function isLocalEmbedSupported(): boolean {
  if (!LOCAL_EMBED_BUILD_ENABLED) return false;
  if (!isTauriApp()) return false;
  return !isIosRuntime() && !isAndroidRuntime();
}

export async function getLocalEmbedStatus(): Promise<LocalEmbedStatus> {
  if (!LOCAL_EMBED_BUILD_ENABLED || !isLocalEmbedSupported()) {
    return UNSUPPORTED_LOCAL_EMBED_STATUS;
  }
  return invoke<LocalEmbedStatus>('local_embed_status');
}

export async function embedTextsLocally(
  texts: readonly string[],
  options?: LocalEmbedOptions,
): Promise<LocalEmbedResponse> {
  const validatedModelName = normalizeLocalEmbedModelName(options?.modelName);
  if (texts.length === 0) {
    return {
      modelName: validatedModelName ?? '',
      dimensions: 0,
      embeddings: [],
    };
  }
  if (!LOCAL_EMBED_BUILD_ENABLED || !isLocalEmbedSupported()) {
    throw new Error('local_embed_unsupported');
  }
  return invoke<LocalEmbedResponse>('local_embed_texts', {
    texts: Array.from(texts),
    modelName: validatedModelName,
    normalize: options?.normalize ?? true,
  });
}

export async function shutdownLocalEmbed(): Promise<void> {
  if (!LOCAL_EMBED_BUILD_ENABLED || !isLocalEmbedSupported()) {
    return;
  }
  await invoke<void>('local_embed_shutdown');
}
