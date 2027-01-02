import * as React from 'react';
import * as ReactJsxRuntime from 'react/jsx-runtime';
import * as ReactDom from 'react-dom';
import * as zod from 'zod';
import * as hostSdk from '../../core/plugins/hostSdk';
import type { PluginCapability } from '../../core/plugins/sourceProtocol';

type HostModuleResolver = (specifier: string) => unknown;

/**
 * Canonical versioned Host SDK (`@plip-host/sdk`) + peer runtime libraries.
 * Every feature plugin converges onto `@plip-host/sdk` (and lazy `@plip-host/sdk/ai`
 * for AI-capable plugins); zero internal `@plip-host/src/*` paths are exposed.
 */
function createBaseHostModules(): Map<string, unknown> {
  return new Map<string, unknown>([
    // Versioned canonical Host SDK (preferred for all feature plugins).
    ['@plip-host/sdk', hostSdk],
    // Shared runtime peer dependencies.
    ['@plip-host/react', React],
    ['@plip-host/react/jsx-runtime', ReactJsxRuntime],
    ['@plip-host/react-dom', ReactDom],
    ['@plip-host/zod', zod],
  ]);
}

let aiModulesPromise: Promise<Array<[string, unknown]>> | null = null;

async function loadAiExtraModules(): Promise<Array<[string, unknown]>> {
  if (!aiModulesPromise) {
    aiModulesPromise = Promise.all([
      import('ai'),
      import('@tauri-apps/api/core'),
      import('../../core/plugins/hostAiSdk'),
    ]).then(([ai, tauriCore, hostAiSdk]) => [
      ['@plip-host/ai', ai],
      ['@plip-host/tauri-core', tauriCore],
      ['@plip-host/sdk/ai', hostAiSdk],
    ]);
  }
  return aiModulesPromise;
}

/**
 * Build a scoped synchronous `require()` resolver for an external UI feature `.plipx`
 * package. Heavy AI SDK modules (`@plip-host/ai`, `@plip-host/tauri-core`, and
 * `@plip-host/sdk/ai`) are loaded lazily only when the plugin declares
 * `ai-assistant` or `rag-knowledge`.
 */
export async function createFeatureHostResolver(
  capabilities: ReadonlyArray<PluginCapability>,
): Promise<HostModuleResolver> {
  const table = createBaseHostModules();
  const needsAi =
    capabilities.includes('ai-assistant') || capabilities.includes('rag-knowledge');
  if (needsAi) {
    for (const [specifier, mod] of await loadAiExtraModules()) {
      table.set(specifier, mod);
    }
  }
  return (specifier: string) => {
    if (!table.has(specifier)) {
      throw new Error(`Unsupported host module requested by feature plugin: ${specifier}`);
    }
    return table.get(specifier);
  };
}
