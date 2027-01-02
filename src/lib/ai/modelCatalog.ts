import type { ChatProvider } from '../../types/book';

export interface ModelCapabilitySpec {
  pattern: RegExp;
  provider?: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsThinking: boolean;
  supportsNativeWebSearch: boolean;
}

export interface ResolvedModelCapabilities {
  modelId: string;
  provider?: string;
  matchedPattern?: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsThinking: boolean;
  supportsNativeWebSearch: boolean;
}

export interface HarnessContextBudget {
  historyBudgetTokens: number;
  compactionThresholdTokens: number;
  toolOutputMaxChars: number;
  maxHistoryTurnsKept: number;
}

const DEFAULT_FALLBACK_CAPABILITIES = {
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  supportsTools: true,
  supportsVision: false,
  supportsThinking: false,
  supportsNativeWebSearch: false,
} as const;

const KNOWN_ROUTING_PREFIX_RE =
  /^(?:auto|openai|anthropic|claude|google|gemini|deepseek|qwen|dashscope|zhipu|glm|moonshot|moonshotai|kimi|minimax|mistral|mistralai|ollama|meta-llama)\//i;

const OLLAMA_TAG_RE = /:(?:\d+(?:\.\d+)?b|latest|fp16|bf16|q\d[\w.-]*|instruct|chat|vision|mini|small)$/i;
const LOCAL_FAMILY_RE = /^(?:llama[\d.]*|gemma[\d.]*|phi[\d.]*|llava|bakllava|moondream|minicpm-v|nomic)(?:$|[-._:])/i;

/**
 * Declarative capability catalog covering all Plip chat providers and model families.
 * Ordered from most-specific family patterns to general family fallbacks within each provider.
 */
export const MODEL_CAPABILITY_CATALOG: readonly ModelCapabilitySpec[] = [
  // OpenAI
  {
    pattern: /^gpt-5(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^gpt-4\.1(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^o[34](?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^o1(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^(?:gpt-4o|chatgpt-4o)(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^gpt-4(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^gpt-3\.5(?:$|[-._])/i,
    provider: 'openai',
    contextWindow: 16_385,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },

  // Anthropic Claude
  {
    pattern: /^(?:claude-(?:opus|sonnet|haiku)-[45]|claude-[45])(?:$|[-._])/i,
    provider: 'claude',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^claude-3[.-]7(?:$|[-._])/i,
    provider: 'claude',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^claude-3[.-]5(?:$|[-._])/i,
    provider: 'claude',
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^claude(?:$|[-._])/i,
    provider: 'claude',
    contextWindow: 200_000,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },

  // Google Gemini
  {
    pattern: /^gemini-[34](?:$|[-._])/i,
    provider: 'gemini',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^gemini-2\.5(?:$|[-._])/i,
    provider: 'gemini',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^gemini-(?:2\.0|1\.5)(?:$|[-._])/i,
    provider: 'gemini',
    contextWindow: 1_048_576,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^gemini(?:$|[-._])/i,
    provider: 'gemini',
    contextWindow: 1_048_576,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },

  // DeepSeek
  {
    pattern: /^deepseek-(?:r1|reasoner)(?:$|[-._])/i,
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^deepseek-(?:v4|flash)(?:$|[-._])/i,
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^deepseek-(?:v3|chat)(?:$|[-._])/i,
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^deepseek(?:$|[-._])/i,
    provider: 'deepseek',
    contextWindow: 64_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },

  // Alibaba Qwen
  {
    pattern: /^qwen[\d.]*-vl(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwen-long(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 1_000_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwen3(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwq(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwen2\.5(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwen-(?:plus|max|turbo|flash)(?:$|[-._])/i,
    provider: 'qwen',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^qwen(?:$|[-._\d])/i,
    provider: 'qwen',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },

  // Zhipu GLM
  {
    pattern: /^glm-[45][.\d]*v(?:$|[-._])/i,
    provider: 'glm',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^glm-5(?:$|[-._])/i,
    provider: 'glm',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^glm-(?:4\.[5-9]|z1)(?:$|[-._])/i,
    provider: 'glm',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^glm-4(?:$|[-._])/i,
    provider: 'glm',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },
  {
    pattern: /^glm(?:$|[-._])/i,
    provider: 'glm',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: true,
  },

  // Moonshot Kimi
  {
    pattern: /^kimi-k(?:3|2\.5)(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 256_000,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^kimi-k2(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^moonshot-v1-128k(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^moonshot-v1-32k(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^moonshot-v1-8k(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 8_192,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^(?:kimi|moonshot)(?:$|[-._])/i,
    provider: 'kimi',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },

  // MiniMax
  {
    pattern: /^minimax-m1(?:$|[-._])/i,
    provider: 'minimax',
    contextWindow: 1_000_000,
    maxOutputTokens: 40_000,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^minimax-m[23](?:$|[-._])/i,
    provider: 'minimax',
    contextWindow: 204_800,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^minimax(?:$|[-._])/i,
    provider: 'minimax',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },

  // Mistral
  {
    pattern: /^mistral-large(?:$|[-._])/i,
    provider: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^magistral(?:$|[-._])/i,
    provider: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^pixtral(?:$|[-._])/i,
    provider: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /^(?:mistral|ministral|codestral|devstral)(?:$|[-._])/i,
    provider: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },

  // Local Ollama defaults (tighter conservative context windows; never assume native web search)
  {
    pattern: /(?:deepseek-r1|qwq|qwen3).*:(?:0\.5|1|1\.5|2|3|4)b(?=$|[-._])/i,
    provider: 'ollama',
    contextWindow: 8_192,
    maxOutputTokens: 2_048,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /(?:llava|moondream|gemma3|qwen[\d.]*-?vl|llama3\.2-vision).*:(?:0\.5|1|1\.5|2|3|4)b(?=$|[-._])/i,
    provider: 'ollama',
    contextWindow: 8_192,
    maxOutputTokens: 2_048,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /:(?:0\.5|1|1\.5|2|3|4)b(?=$|[-._])/i,
    provider: 'ollama',
    contextWindow: 8_192,
    maxOutputTokens: 2_048,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /(?:llava|bakllava|moondream|minicpm-v|qwen[\d.]*-?vl|llama3\.2-vision|gemma3)(?:$|[-._:])/i,
    provider: 'ollama',
    contextWindow: 16_384,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: true,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /(?:deepseek-r1|qwq|qwen3)(?:$|[-._:])/i,
    provider: 'ollama',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: true,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /:(?:14|20|22|24|27|30|32|70|72)b(?=$|[-._])/i,
    provider: 'ollama',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
  {
    pattern: /.+/,
    provider: 'ollama',
    contextWindow: 16_384,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: false,
    supportsThinking: false,
    supportsNativeWebSearch: false,
  },
];

/**
 * Normalizes Plip `ChatProvider` IDs and common provider aliases into canonical catalog provider keys.
 */
export function normalizeCatalogProvider(provider?: ChatProvider | string): string | undefined {
  if (!provider || typeof provider !== 'string') return undefined;
  const raw = provider.trim().toLowerCase();
  if (!raw) return undefined;
  switch (raw) {
    case 'openai':
    case 'openai-api':
    case 'chatgpt':
      return 'openai';
    case 'claude':
    case 'claude-api':
    case 'claude-account':
    case 'anthropic':
      return 'claude';
    case 'gemini':
    case 'gemini-api':
    case 'google':
      return 'gemini';
    case 'deepseek':
    case 'deepseek-api':
      return 'deepseek';
    case 'qwen':
    case 'qwen-api':
    case 'qwen-account':
    case 'dashscope':
      return 'qwen';
    case 'glm':
    case 'glm-api':
    case 'zhipu':
      return 'glm';
    case 'kimi':
    case 'kimi-api':
    case 'kimi-account':
    case 'moonshot':
      return 'kimi';
    case 'minimax':
    case 'minimax-api':
    case 'minimax-account':
      return 'minimax';
    case 'mistral':
    case 'mistral-api':
    case 'mistral-account':
      return 'mistral';
    case 'ollama':
    case 'local':
      return 'ollama';
    case 'custom':
    case 'compatible':
    case 'magpie':
      return 'custom';
    default:
      return raw;
  }
}

function stripRoutingPrefix(modelId: string): string {
  return modelId.trim().replace(KNOWN_ROUTING_PREFIX_RE, '');
}

function toResolved(
  modelId: string,
  spec: ModelCapabilitySpec,
  providerOverride?: string,
): ResolvedModelCapabilities {
  return {
    modelId,
    provider: providerOverride ?? spec.provider,
    matchedPattern: spec.pattern.source,
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
    supportsTools: spec.supportsTools,
    supportsVision: spec.supportsVision,
    supportsThinking: spec.supportsThinking,
    supportsNativeWebSearch: spec.supportsNativeWebSearch,
  };
}

/**
 * Resolves declarative capabilities for any Plip model ID + optional provider hint.
 * Falls back safely to a conservative 32K-context profile for unknown models.
 */
export function resolveModelCapabilities(
  modelId: string,
  provider?: ChatProvider | string,
): ResolvedModelCapabilities {
  const rawModel = (modelId ?? '').trim();
  const normalizedProvider = normalizeCatalogProvider(provider);

  if (!rawModel) {
    return {
      modelId: '',
      ...(normalizedProvider ? { provider: normalizedProvider } : {}),
      ...DEFAULT_FALLBACK_CAPABILITIES,
    };
  }

  const startsWithOllamaPrefix = /^ollama\//i.test(rawModel);
  const candidateModel = stripRoutingPrefix(rawModel);
  const looksLocalOllama =
    startsWithOllamaPrefix || OLLAMA_TAG_RE.test(candidateModel) || LOCAL_FAMILY_RE.test(candidateModel);

  const effectiveProvider =
    normalizedProvider && normalizedProvider !== 'custom'
      ? normalizedProvider
      : (looksLocalOllama ? 'ollama' : normalizedProvider);

  // 1. Prefer specs scoped to the normalized/inferred provider (especially important for Ollama
  //    so `qwen3:8b` or `deepseek-r1:7b` resolves to conservative local context limits).
  if (effectiveProvider && effectiveProvider !== 'custom') {
    for (const spec of MODEL_CAPABILITY_CATALOG) {
      if (spec.provider !== effectiveProvider) continue;
      if (spec.pattern.test(candidateModel)) {
        return toResolved(rawModel, spec, effectiveProvider);
      }
    }
  }

  // 2. Match across all non-Ollama cloud family specs (handles custom/Magpie/OpenRouter proxies
  //    such as `auto/deepseek-v4.1-flash` or `anthropic/claude-sonnet-4`).
  for (const spec of MODEL_CAPABILITY_CATALOG) {
    if (spec.provider === 'ollama') continue;
    if (spec.pattern.test(candidateModel)) {
      return toResolved(rawModel, spec, normalizedProvider ?? spec.provider);
    }
  }

  return {
    modelId: rawModel,
    ...(effectiveProvider ? { provider: effectiveProvider } : {}),
    ...DEFAULT_FALLBACK_CAPABILITIES,
  };
}

interface BudgetBreakpoint {
  contextWindow: number;
  historyBudgetTokens: number;
  compactionThresholdTokens: number;
  toolOutputMaxChars: number;
  maxHistoryTurnsKept: number;
}

const HARNESS_BUDGET_BREAKPOINTS: readonly BudgetBreakpoint[] = [
  { contextWindow: 4_096,     historyBudgetTokens: 1_024,  compactionThresholdTokens: 2_400,  toolOutputMaxChars: 3_200,  maxHistoryTurnsKept: 4  },
  { contextWindow: 8_192,     historyBudgetTokens: 1_800,  compactionThresholdTokens: 4_800,  toolOutputMaxChars: 4_400,  maxHistoryTurnsKept: 4  },
  { contextWindow: 16_384,    historyBudgetTokens: 3_200,  compactionThresholdTokens: 9_000,  toolOutputMaxChars: 6_000,  maxHistoryTurnsKept: 6  },
  { contextWindow: 32_768,    historyBudgetTokens: 6_000,  compactionThresholdTokens: 16_000, toolOutputMaxChars: 8_000,  maxHistoryTurnsKept: 8  },
  { contextWindow: 65_536,    historyBudgetTokens: 10_000, compactionThresholdTokens: 28_000, toolOutputMaxChars: 11_000, maxHistoryTurnsKept: 10 },
  { contextWindow: 128_000,   historyBudgetTokens: 16_000, compactionThresholdTokens: 48_000, toolOutputMaxChars: 14_000, maxHistoryTurnsKept: 12 },
  { contextWindow: 200_000,   historyBudgetTokens: 22_000, compactionThresholdTokens: 64_000, toolOutputMaxChars: 18_000, maxHistoryTurnsKept: 16 },
  { contextWindow: 400_000,   historyBudgetTokens: 28_000, compactionThresholdTokens: 80_000, toolOutputMaxChars: 22_000, maxHistoryTurnsKept: 18 },
  { contextWindow: 1_000_000, historyBudgetTokens: 32_000, compactionThresholdTokens: 96_000, toolOutputMaxChars: 24_000, maxHistoryTurnsKept: 20 },
];

function lerpRounded(a: number, b: number, t: number, step: number): number {
  const raw = a + (b - a) * t;
  return Math.round(raw / step) * step;
}

/**
 * Dynamically derives safe harness history compaction and tool-output budgets
 * from a model's resolved context window.
 *
 * Tiny local models (4K-16K) receive tighter caps to avoid context overflows;
 * frontier models (128K-1M) receive generous budgets bounded to protect latency.
 */
export function deriveHarnessContextBudget(caps: ResolvedModelCapabilities): HarnessContextBudget {
  const rawWindow = Number.isFinite(caps.contextWindow) && caps.contextWindow > 0
    ? Math.floor(caps.contextWindow)
    : DEFAULT_FALLBACK_CAPABILITIES.contextWindow;

  const first = HARNESS_BUDGET_BREAKPOINTS[0];
  const last = HARNESS_BUDGET_BREAKPOINTS[HARNESS_BUDGET_BREAKPOINTS.length - 1];

  if (rawWindow <= first.contextWindow) {
    // Scale cleanly below 4K while preserving historyBudgetTokens < compactionThresholdTokens < rawWindow.
    const ratio = rawWindow / first.contextWindow;
    const compactionThresholdTokens = Math.max(
      256,
      Math.min(rawWindow - 1, Math.round(first.compactionThresholdTokens * ratio)),
    );
    const historyBudgetTokens = Math.max(
      128,
      Math.min(compactionThresholdTokens - 1, Math.round(first.historyBudgetTokens * ratio)),
    );
    const toolOutputMaxChars = Math.max(1_200, Math.round((first.toolOutputMaxChars * ratio) / 100) * 100);
    return {
      historyBudgetTokens,
      compactionThresholdTokens,
      toolOutputMaxChars,
      maxHistoryTurnsKept: first.maxHistoryTurnsKept,
    };
  }

  if (rawWindow >= last.contextWindow) {
    return {
      historyBudgetTokens: last.historyBudgetTokens,
      compactionThresholdTokens: last.compactionThresholdTokens,
      toolOutputMaxChars: last.toolOutputMaxChars,
      maxHistoryTurnsKept: last.maxHistoryTurnsKept,
    };
  }

  for (let i = 0; i < HARNESS_BUDGET_BREAKPOINTS.length - 1; i += 1) {
    const lo = HARNESS_BUDGET_BREAKPOINTS[i];
    const hi = HARNESS_BUDGET_BREAKPOINTS[i + 1];
    if (rawWindow >= lo.contextWindow && rawWindow <= hi.contextWindow) {
      const t = (rawWindow - lo.contextWindow) / (hi.contextWindow - lo.contextWindow);
      return {
        historyBudgetTokens: lerpRounded(lo.historyBudgetTokens, hi.historyBudgetTokens, t, 100),
        compactionThresholdTokens: lerpRounded(lo.compactionThresholdTokens, hi.compactionThresholdTokens, t, 200),
        toolOutputMaxChars: lerpRounded(lo.toolOutputMaxChars, hi.toolOutputMaxChars, t, 200),
        maxHistoryTurnsKept: Math.round(lo.maxHistoryTurnsKept + (hi.maxHistoryTurnsKept - lo.maxHistoryTurnsKept) * t),
      };
    }
  }

  return {
    historyBudgetTokens: last.historyBudgetTokens,
    compactionThresholdTokens: last.compactionThresholdTokens,
    toolOutputMaxChars: last.toolOutputMaxChars,
    maxHistoryTurnsKept: last.maxHistoryTurnsKept,
  };
}
