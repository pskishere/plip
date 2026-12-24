export type ToolPrivacy = 'public-only' | 'all';

export interface AgentToolContribution<TContext, TTool> {
  /** Globally unique tool name exposed to the model. */
  readonly name: string;
  /** Localized display label for step tracers. */
  readonly label?: string;
  /** Whether this tool may run while inspecting a private book. Defaults to 'public-only'. */
  readonly privacy?: ToolPrivacy;
  /** Optional guard evaluated right before a round starts. */
  readonly when?: (ctx: TContext) => boolean;
  /** Build the guarded tool instance for the current run. */
  readonly create: (ctx: TContext) => TTool;
}

export interface ComposeAgentToolsResult<TTool> {
  tools: Record<string, TTool>;
  labels: Record<string, string>;
}

/**
 * Compose base tools with plugin-contributed tools while enforcing uniqueness,
 * optional capability guards, and centralized privacy filtering.
 */
export function composeAgentTools<TContext, TTool>(
  baseTools: Record<string, TTool>,
  contributions: ReadonlyArray<AgentToolContribution<TContext, TTool>>,
  ctx: TContext,
  options?: { isPrivateContext?: boolean; baseLabels?: Record<string, string> },
): ComposeAgentToolsResult<TTool> {
  const isPrivate = Boolean(options?.isPrivateContext);
  const tools: Record<string, TTool> = { ...baseTools };
  const labels: Record<string, string> = { ...(options?.baseLabels ?? {}) };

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
  }

  return { tools, labels };
}
