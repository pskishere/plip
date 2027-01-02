/**
 * Canonical versioned AI Host SDK (`@plip-host/sdk/ai`, API v1) for AI-capable
 * Plip feature `.plipx` plugins (`ai-assistant` / `rag-knowledge`).
 *
 * Loaded lazily by `featureHostBridge.ts` ONLY when a feature plugin declares
 * `ai-assistant` or `rag-knowledge`. Kept strictly pure-TypeScript (zero `.tsx`
 * or `src/plugins/` imports) so headless Node tests and Vite/Rolldown
 * tree-shaking work cleanly across Web, Desktop, and App Store builds.
 */
import { PLIP_PLUGIN_API_VERSION } from './pluginContext';

export const HOST_AI_SDK_VERSION = PLIP_PLUGIN_API_VERSION;

// Agent tool composition
export {
  composeAgentTools,
  loadAgentToolContributions,
  type AgentPluginToolHost,
  type AgentToolContribution,
} from './agentTools';

// AI model runtime, settings, conversations, translation & media helpers
export {
  deriveConversationTitle,
  loadAgentConversations,
  saveAgentConversations,
  type AgentConversationRecord,
} from '../../lib/ai/agentConversations';
export { loadAiEmbeddingRuntime } from '../../lib/ai/aiSdkLoader';
export {
  normalizeTranslationEngine,
  translationLanguages,
  type TranslationLanguage,
} from '../../lib/ai/bookTranslation';
export { sanitizeAgentMessagesForStorage } from '../../lib/ai/conversationSanitizer';
export { fileToJpegDataUrl } from '../../lib/ai/imageCapture';
export { loadMermaid } from '../../lib/ai/mermaidLoader';
export {
  deriveHarnessContextBudget,
  resolveModelCapabilities,
  type HarnessContextBudget,
  type ResolvedModelCapabilities,
} from '../../lib/ai/modelCatalog';
export {
  createChatLanguageModel,
  type ResolvedChatModel,
} from '../../lib/ai/modelRuntime';
export {
  chatModelName,
  embeddingKey,
  isLocalEmbeddingAddress,
  missingChatField,
  serviceOrigin,
} from '../../lib/ai/modelSettings';

// Audio & narration voices / offline audiobook packs
export {
  EDGE_NEURAL_VOICES,
  getEdgeVoiceById,
  narrationVoice,
  supportsLocalZipVoice,
} from '../../lib/audio/edgeVoices';
export {
  LOCAL_QWEN3_VOICES,
  LOCAL_ZIPVOICE_VOICES,
  getLocalVoiceById,
  resolveLocalPlaybackVoice,
  type LocalVoiceLang,
} from '../../lib/audio/localVoices';
export {
  deleteOfflineAudiobookPack,
  listCloudOfflineAudiobookPacks,
} from '../../lib/audio/offlineAudiobook';

// Ephemeral books & desktop compute jobs / worker policy
export { isEphemeralBookId } from '../../lib/books/ephemeralBook';
export {
  enqueueDesktopAudiobookPackJob,
  enqueueDesktopBookTranslationJob,
  isCloudDriveConnected,
  loadDesktopComputeJobs,
  removeDesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
export {
  bookHasNoTranslation,
  compareDesktopTaskOrder,
  isImageBookTranslation,
  isListedDesktopTask,
  type QueueBook,
} from '../../lib/media/desktopWorkerPolicy';

// Web access & external source plugin bridge / cloud library / local embeddings
export {
  fetchWebPageForAgent,
  isUnfetchableRedirectUrl,
  searchWebForAgent,
  validateAgentPublicUrl,
  type AgentWebAccessTransport,
} from '../../lib/web/agentWebAccess';
export {
  createDefaultAgentSourcePluginBridge,
  createExternalKnowledgeProviders,
  getRecentSourceBookSearchBatch,
  getRememberedSourceBookHit,
  isSourceBookFormatSupported,
  rememberSourceBookHits,
  resolveAgentSourcePlugin,
  type AgentBookImportHandler,
  type AgentWebArticleImportHandler,
  type AgentSourcePluginBridge,
  type AgentSourcePluginInfo,
} from '../../lib/native/agentSourcePlugins';
export { nativeCloudLibraryStatus } from '../../lib/native/cloudLibrary';
export {
  embedTextsLocally,
  getLocalEmbedStatus,
  isLocalEmbedSupported,
  type LocalEmbedOptions,
  type LocalEmbedResponse,
  type LocalEmbedStatus,
} from '../../lib/native/localEmbed';
