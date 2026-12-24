import type { ExternalPluginSummary } from '../../lib/native/externalPluginBridge';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';

export interface ShelfSourceEntries {
  /** Installed `plip.youtube` `.plipx` plugin rendered as the shelf's YouTube icon button. */
  readonly externalYoutubePlugin: ExternalPluginSummary | null;
  /** Additional installed external plugins rendered as compact quick-access shelf buttons. */
  readonly extraShelfPlugins: ReadonlyArray<ExternalPluginSummary>;
  /** Installed external plugins ordered deterministically for CommandPalette. */
  readonly commandPlugins: ReadonlyArray<ExternalPluginSummary>;
}

/**
 * Partition installed `.plipx` external plugins into shelf buttons and CommandPalette entries.
 * With all built-in Zlib / YouTube fallbacks removed, source entry points appear strictly when
 * the user installs the corresponding `.plipx` extension package.
 */
export function resolveShelfSourceEntries(
  externalPlugins: ReadonlyArray<ExternalPluginSummary> = [],
): ShelfSourceEntries {
  const externalYoutubePlugin =
    externalPlugins.find((plugin) => plugin.id === YOUTUBE_SOURCE_PLUGIN_ID && plugin.hasMediaSource) ?? null;

  const ordered = [...externalPlugins].sort((a, b) => {
    const rank = (p: ExternalPluginSummary) => (p.hasBookSearch ? 0 : 1);
    return (rank(a) - rank(b)) || a.id.localeCompare(b.id);
  });

  const extraShelfPlugins = externalYoutubePlugin
    ? ordered.filter((plugin) => plugin.id !== externalYoutubePlugin.id)
    : ordered;

  return {
    externalYoutubePlugin,
    extraShelfPlugins,
    commandPlugins: ordered,
  };
}
