import * as React from 'react';
import * as ReactJsxRuntime from 'react/jsx-runtime';
import * as ReactDom from 'react-dom';
import * as zod from 'zod';
import * as hostSdk from '../../core/plugins/hostSdk';
import * as Drawer from '../../components/common/Drawer';
import * as MotionPresence from '../../components/common/MotionPresence';
import * as IconfontIcons from '../../components/icons/IconfontIcons';
import * as ReaderSlideDrawer from '../../components/reader/ReaderSlideDrawer';
import * as agentTools from '../../core/plugins/agentTools';
import * as builtinPluginsContext from '../../core/plugins/builtinPluginsContext';
import * as useExitTransition from '../../hooks/useExitTransition';
import * as i18n from '../i18n';
import * as libraryLabels from '../i18n/libraryLabels';
import * as tauriBridge from './tauriBridge';
import * as db from '../storage/db';
import * as utils from '../utils';
import * as chapterTitles from '../utils/chapterTitles';
import * as typesBook from '../../types/book';
import type { PluginCapability } from '../../core/plugins/sourceProtocol';

type HostModuleResolver = (specifier: string) => unknown;

/**
 * Canonical versioned Host SDK (`@plip-host/sdk`) + peer runtime libraries, plus the
 * minimal legacy path table still required by `plip.ai`. Unused internal host paths are
 * pruned so plugins converge onto `@plip-host/sdk`.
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
    // Legacy compatibility aliases retained for `plip.ai` components.
    ['@plip-host/src/components/common/Drawer', Drawer],
    ['@plip-host/src/components/common/MotionPresence', MotionPresence],
    ['@plip-host/src/components/icons/IconfontIcons', IconfontIcons],
    ['@plip-host/src/components/reader/ReaderSlideDrawer', ReaderSlideDrawer],
    ['@plip-host/src/core/plugins/agentTools', agentTools],
    ['@plip-host/src/core/plugins/builtinPluginsContext', builtinPluginsContext],
    ['@plip-host/src/hooks/useExitTransition', useExitTransition],
    ['@plip-host/src/lib/i18n', i18n],
    ['@plip-host/src/lib/i18n/libraryLabels', libraryLabels],
    ['@plip-host/src/lib/native/tauriBridge', tauriBridge],
    ['@plip-host/src/lib/storage/db', db],
    ['@plip-host/src/lib/utils', utils],
    ['@plip-host/src/lib/utils/chapterTitles', chapterTitles],
    ['@plip-host/src/types/book', typesBook],
  ]);
}

let aiModulesPromise: Promise<Array<[string, unknown]>> | null = null;

async function loadAiExtraModules(): Promise<Array<[string, unknown]>> {
  if (!aiModulesPromise) {
    aiModulesPromise = Promise.all([
      import('ai'),
      import('@tauri-apps/api/core'),
      import('../../components/profile/SettingsModule'),
      import('../ai/agentConversations'),
      import('../ai/aiSdkLoader'),
      import('../ai/bookTranslation'),
      import('../ai/imageCapture'),
      import('../ai/mermaidLoader'),
      import('../ai/modelRuntime'),
      import('../ai/modelSettings'),
      import('../audio/edgeVoices'),
      import('../audio/localVoices'),
      import('../audio/offlineAudiobook'),
      import('../books/ephemeralBook'),
      import('../foldable'),
      import('../iosKeyboard'),
      import('../media/desktopComputeJobs'),
      import('../media/desktopWorkerPolicy'),
      import('./cloudLibrary'),
      import('./localizedErrors'),
    ]).then(([
      ai,
      tauriCore,
      SettingsModule,
      agentConversations,
      aiSdkLoader,
      bookTranslation,
      imageCapture,
      mermaidLoader,
      modelRuntime,
      modelSettings,
      edgeVoices,
      localVoices,
      offlineAudiobook,
      ephemeralBook,
      foldable,
      iosKeyboard,
      desktopComputeJobs,
      desktopWorkerPolicy,
      cloudLibrary,
      localizedErrors,
    ]) => [
      ['@plip-host/ai', ai],
      ['@plip-host/tauri-core', tauriCore],
      ['@plip-host/src/components/profile/SettingsModule', SettingsModule],
      ['@plip-host/src/lib/ai/agentConversations', agentConversations],
      ['@plip-host/src/lib/ai/aiSdkLoader', aiSdkLoader],
      ['@plip-host/src/lib/ai/bookTranslation', bookTranslation],
      ['@plip-host/src/lib/ai/imageCapture', imageCapture],
      ['@plip-host/src/lib/ai/mermaidLoader', mermaidLoader],
      ['@plip-host/src/lib/ai/modelRuntime', modelRuntime],
      ['@plip-host/src/lib/ai/modelSettings', modelSettings],
      ['@plip-host/src/lib/audio/edgeVoices', edgeVoices],
      ['@plip-host/src/lib/audio/localVoices', localVoices],
      ['@plip-host/src/lib/audio/offlineAudiobook', offlineAudiobook],
      ['@plip-host/src/lib/books/ephemeralBook', ephemeralBook],
      ['@plip-host/src/lib/foldable', foldable],
      ['@plip-host/src/lib/iosKeyboard', iosKeyboard],
      ['@plip-host/src/lib/media/desktopComputeJobs', desktopComputeJobs],
      ['@plip-host/src/lib/media/desktopWorkerPolicy', desktopWorkerPolicy],
      ['@plip-host/src/lib/native/cloudLibrary', cloudLibrary],
      ['@plip-host/src/lib/native/localizedErrors', localizedErrors],
    ]);
  }
  return aiModulesPromise;
}

/**
 * Build a scoped synchronous `require()` resolver for an external UI feature `.plipx`
 * package. Heavy AI SDK modules are loaded lazily only when the plugin declares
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
