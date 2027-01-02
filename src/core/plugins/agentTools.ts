import type { z } from 'zod';
import type { Annotation, BookMeta, ChapterData } from '../../types/book';

export type ToolPrivacy = 'public-only' | 'all';
export type AgentToolRiskLevel = 'read' | 'write-reversible' | 'high-risk';

export interface AgentToolMeta {
  readonly riskLevel?: AgentToolRiskLevel;
  readonly requiresApproval?: boolean;
  readonly category?: string;
  readonly pluginId?: string;
}

/**
 * Host services the AI agent exposes to plugin-contributed tools. Core data (books,
 * `Annotation` rows, chapter content) stays in the host; plugins only receive the
 * privacy-filtered views below.
 */
export interface AgentPluginToolHost<TTool> {
  readonly visibleBooks: readonly BookMeta[];
  readonly visibleNotes: Annotation[];
  readonly resolveBook: (bookIdOrQuery?: string) => BookMeta | undefined;
  readonly getBookChapter: (bookId: string, chapterIndex: number) => Promise<ChapterData | undefined>;
  readonly saveAnnotation: (annotation: Annotation) => Promise<void>;
  readonly onAnnotationsMutated: () => Promise<void>;
  readonly recordAction: (summary: string) => void;
  readonly createTool: <T extends z.ZodType>(
    fn: (args: z.infer<T>) => Promise<string>,
    spec: { name: string; description: string; schema: T },
  ) => TTool;
}

export interface AgentToolContribution<TContext, TTool> {
  /** Globally unique tool name exposed to the model. */
  readonly name: string;
  /** Localized display label for step tracers. */
  readonly label?: string;
  /** Whether this tool may run while inspecting a private book. Defaults to 'public-only'. */
  readonly privacy?: ToolPrivacy;
  /** Declarative safety classification used by host approval & audit flows. */
  readonly riskLevel?: AgentToolRiskLevel;
  /** When true, the host should confirm with the user before executing this tool. */
  readonly requiresApproval?: boolean;
  /** Optional grouping category (e.g. `'notes'`, `'library'`, `'knowledge'`). */
  readonly category?: string;
  /** Contributing plugin identifier (stamped automatically by `loadAgentToolContributions`). */
  readonly pluginId?: string;
  /** Optional guard evaluated right before a round starts. */
  readonly when?: (ctx: TContext) => boolean;
  /** Build the guarded tool instance for the current run. */
  readonly create: (ctx: TContext) => TTool;
}

export interface ComposeAgentToolsResult<TTool> {
  tools: Record<string, TTool>;
  labels: Record<string, string>;
  meta: Record<string, AgentToolMeta>;
}

/**
 * Compose base tools with plugin-contributed tools while enforcing uniqueness,
 * optional capability guards, and centralized privacy filtering.
 */
export function composeAgentTools<TContext, TTool>(
  baseTools: Record<string, TTool>,
  contributions: ReadonlyArray<AgentToolContribution<TContext, TTool>>,
  ctx: TContext,
  options?: {
    isPrivateContext?: boolean;
    baseLabels?: Record<string, string>;
    baseMeta?: Record<string, AgentToolMeta>;
  },
): ComposeAgentToolsResult<TTool> {
  const isPrivate = Boolean(options?.isPrivateContext);
  const tools: Record<string, TTool> = { ...baseTools };
  const labels: Record<string, string> = { ...(options?.baseLabels ?? {}) };
  const meta: Record<string, AgentToolMeta> = { ...(options?.baseMeta ?? {}) };

  for (const contribution of contributions) {
    if (!contribution.name) throw new Error('Agent tool contribution is missing a name');
    if (Object.hasOwn(tools, contribution.name)) {
      throw new Error(`Duplicate agent tool name: ${contribution.name}`);
    }
    const privacy = contribution.privacy ?? 'public-only';
    if (isPrivate && privacy === 'public-only') continue;
    if (contribution.when && !contribution.when(ctx)) continue;
    tools[contribution.name] = contribution.create(ctx);
    if (contribution.label) labels[contribution.name] = contribution.label;
    const entryMeta: {
      riskLevel?: AgentToolRiskLevel;
      requiresApproval?: boolean;
      category?: string;
      pluginId?: string;
    } = {};
    if (contribution.riskLevel !== undefined) entryMeta.riskLevel = contribution.riskLevel;
    if (contribution.requiresApproval !== undefined) {
      entryMeta.requiresApproval = contribution.requiresApproval;
    }
    if (contribution.category !== undefined) entryMeta.category = contribution.category;
    if (contribution.pluginId !== undefined) entryMeta.pluginId = contribution.pluginId;
    if (Object.keys(entryMeta).length > 0) {
      meta[contribution.name] = Object.freeze(entryMeta);
    }
  }

  return { tools, labels, meta };
}

/**
 * A plugin's agent tool provider. Plugins register themselves (inversion of control),
 * so the agent engine never imports plugin modules directly. `load` may lazy-import the
 * plugin's tool implementation to keep it out of the startup bundle.
 */
export interface AgentToolProvider {
  readonly pluginId: string;
  readonly load: <TTool>() =>
    | ReadonlyArray<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>>
    | Promise<ReadonlyArray<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>>>;
}

const agentToolProviders = new Map<string, AgentToolProvider>();

/** Register (or replace, e.g. on HMR) a plugin's agent tools. Returns an unregister function. */
export function registerAgentToolProvider(provider: AgentToolProvider): () => void {
  if (!provider.pluginId) throw new Error('Agent tool provider is missing a pluginId');
  agentToolProviders.set(provider.pluginId, provider);
  return () => {
    if (agentToolProviders.get(provider.pluginId) === provider) {
      agentToolProviders.delete(provider.pluginId);
    }
  };
}

/** Load contributions from every registered provider whose plugin is currently enabled. */
export async function loadAgentToolContributions<TTool>(
  isPluginEnabled: (pluginId: string) => boolean = () => true,
): Promise<Array<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>>> {
  const providers = [...agentToolProviders.values()]
    .filter((provider) => isPluginEnabled(provider.pluginId))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  const loaded = await Promise.all(
    providers.map(async (provider) => {
      const items = await provider.load<TTool>();
      return items.map((item) => ({
        ...item,
        pluginId: provider.pluginId,
      }));
    }),
  );
  return loaded.flat();
}
