import type { ExternalPluginSummary } from '../../lib/native/externalPluginBridge';

export interface ShelfSourceEntriesInput {
  readonly externalPlugins?: ReadonlyArray<ExternalPluginSummary>;
  readonly builtinZlibEnabled: boolean;
  readonly builtinYoutubeEnabled: boolean;
}

export interface ShelfSourceEntries {
  /** Whether to show the built-in YouTube import drawer button on the shelf. */
  readonly showBuiltinYoutubeButton: boolean;
  /** External YouTube `.plipx` plugin that supersedes the built-in YouTube button when installed. */
  readonly externalYoutubePlugin: ExternalPluginSummary | null;
  /** Additional installed external plugins rendered as compact quick-access shelf buttons. */
  readonly extraShelfPlugins: ReadonlyArray<ExternalPluginSummary>;
  /** Whether CommandPalette should keep the built-in Zlib command (suppressed when external `plip.zlib` is installed). */
  readonly showBuiltinZlibCommand: boolean;
  /** Installed external plugins ordered deterministically for CommandPalette. */
  readonly commandPlugins: ReadonlyArray<ExternalPluginSummary>;
}

/**
 * Reconcile built-in Zlib / YouTube entries with installed `.plipx` external plugins so
 * installing official packages seamlessly upgrades existing entry points without duplicate buttons.
 */
export function resolveShelfSourceEntries({
  externalPlugins = [],
  builtinZlibEnabled,
  builtinYoutubeEnabled,
}: ShelfSourceEntriesInput): ShelfSourceEntries {
  const externalYoutubePlugin =
    externalPlugins.find((plugin) => plugin.id === 'plip.youtube' && plugin.hasMediaSource) ?? null;
  const hasExternalZlib = externalPlugins.some(
    (plugin) => plugin.id === 'plip.zlib' && plugin.hasBookSearch,
  );

  const ordered = [...externalPlugins].sort((a, b) => {
    const rank = (p: ExternalPluginSummary) => (p.hasBookSearch ? 0 : 1);
    return (rank(a) - rank(b)) || a.id.localeCompare(b.id);
  });

  const extraShelfPlugins = externalYoutubePlugin
    ? ordered.filter((plugin) => plugin.id !== externalYoutubePlugin.id)
    : ordered;

  return {
    showBuiltinYoutubeButton: builtinYoutubeEnabled && !externalYoutubePlugin,
    externalYoutubePlugin,
    extraShelfPlugins,
    showBuiltinZlibCommand: builtinZlibEnabled && !hasExternalZlib,
    commandPlugins: ordered,
  };
}
