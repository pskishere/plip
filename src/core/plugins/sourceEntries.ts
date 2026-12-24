import type { ExternalPluginSummary } from '../../lib/native/externalPluginBridge';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';

export interface ShelfSourceEntries {
  /** Installed book-search `.plipx` plugins registered as standalone workspace nav tabs/pages. */
  readonly navBookPlugins: ReadonlyArray<ExternalPluginSummary>;
  /** Installed `plip.youtube` `.plipx` plugin rendered as the shelf's YouTube icon button. */
  readonly externalYoutubePlugin: ExternalPluginSummary | null;
  /** Additional installed non-YouTube media source plugins rendered as shelf toolbar buttons. */
  readonly extraShelfPlugins: ReadonlyArray<ExternalPluginSummary>;
  /** Installed source plugins ordered deterministically for CommandPalette and shelf search fallback. */
  readonly commandPlugins: ReadonlyArray<ExternalPluginSummary>;
}

/**
 * Partition installed `.plipx` external plugins into:
 * - standalone workspace nav tabs/pages (book-search plugins like Zlib)
 * - shelf toolbar buttons (YouTube and other media-source plugins)
 * - CommandPalette / shelf-search entries
 * Feature plugins (`plip.notes`, `plip.ai`) manage their own workspace slots and are excluded here.
 */
export function resolveShelfSourceEntries(
  externalPlugins: ReadonlyArray<ExternalPluginSummary> = [],
): ShelfSourceEntries {
  const sourcePlugins = externalPlugins.filter(
    (plugin) => !plugin.isFeature && (plugin.hasBookSearch || plugin.hasMediaSource),
  );

  const navBookPlugins = sourcePlugins
    .filter((plugin) => plugin.hasBookSearch)
    .sort((a, b) => a.id.localeCompare(b.id));

  const externalYoutubePlugin =
    sourcePlugins.find((plugin) => plugin.id === YOUTUBE_SOURCE_PLUGIN_ID && plugin.hasMediaSource) ?? null;

  const extraShelfPlugins = sourcePlugins
    .filter(
      (plugin) =>
        !plugin.hasBookSearch
        && plugin.hasMediaSource
        && plugin.id !== externalYoutubePlugin?.id,
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  const commandPlugins = [...sourcePlugins].sort((a, b) => {
    const rank = (p: ExternalPluginSummary) => (p.hasBookSearch ? 0 : 1);
    return (rank(a) - rank(b)) || a.id.localeCompare(b.id);
  });

  return {
    navBookPlugins,
    externalYoutubePlugin,
    extraShelfPlugins,
    commandPlugins,
  };
}
