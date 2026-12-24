import type { PlipPluginContext } from './pluginContext';

export type BuiltinPluginId = 'feature.notes' | 'feature.ai' | (string & {});

export interface BuiltinPluginPrefs {
  /** Built-in Notes plugin (`feature.notes`): highlights, thoughts, notes center, and agent note tools. */
  notes: boolean;
  /** Built-in AI plugin (`feature.ai`): AI assistant tab/drawer, ask-AI actions, and reading insights. */
  ai: boolean;
  /** Additional built-in plugin toggles keyed by `prefKey`. */
  [key: string]: boolean;
}

export const DEFAULT_BUILTIN_PLUGIN_PREFS: BuiltinPluginPrefs = {
  notes: true,
  ai: true,
};

const STORAGE_KEY = 'plip.builtin-plugins.v1';

export function parseBuiltinPluginPrefs(raw: unknown): BuiltinPluginPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_BUILTIN_PLUGIN_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  const next: BuiltinPluginPrefs = {
    notes: typeof obj.notes === 'boolean' ? obj.notes : DEFAULT_BUILTIN_PLUGIN_PREFS.notes,
    ai: typeof obj.ai === 'boolean' ? obj.ai : DEFAULT_BUILTIN_PLUGIN_PREFS.ai,
  };
  for (const [key, value] of Object.entries(obj)) {
    if (key !== 'notes' && key !== 'ai' && typeof value === 'boolean') {
      next[key] = value;
    }
  }
  return next;
}

export function readBuiltinPluginPrefs(): BuiltinPluginPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_BUILTIN_PLUGIN_PREFS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BUILTIN_PLUGIN_PREFS };
    return parseBuiltinPluginPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_BUILTIN_PLUGIN_PREFS };
  }
}

export function writeBuiltinPluginPrefs(prefs: BuiltinPluginPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(parseBuiltinPluginPrefs(prefs)));
  } catch {
    // Ignore storage quota / restricted webview failures.
  }
}

export function isTabEnabledByBuiltinPlugins(
  tab: string,
  prefs: BuiltinPluginPrefs,
  plugins: ReadonlyArray<Pick<BuiltinPluginDefinition, 'prefKey' | 'nav'>>,
): boolean {
  const owner = plugins.find((plugin) => plugin.nav?.some((item) => item.id === tab));
  return owner ? prefs[owner.prefKey] !== false : true;
}

/** Where a plugin command or nav entry leads. The host decides how to present it. */
export interface BuiltinPluginTarget {
  /** Workspace tab contributed by the plugin. */
  readonly tab: string;
  /** When a book is open, prefer the plugin's in-reader drawer over leaving the reader. */
  readonly preferReaderDrawer?: boolean;
}

export interface BuiltinPluginNavItem<Msg = string, Icon = unknown> {
  readonly id: string;
  readonly label: Msg;
  readonly icon: Icon;
  readonly order: number;
  readonly priority: 'primary' | 'secondary';
}

export interface BuiltinPluginCommand<Msg = string, Icon = unknown> {
  readonly id: string;
  readonly label: Msg;
  readonly icon: Icon;
  readonly order: number;
  readonly accent?: boolean;
  readonly iconClassName?: string;
  readonly target: BuiltinPluginTarget;
}

/**
 * Static contribution manifest of a first-party plugin. Layouts (desktop rail, phone tab
 * bar, Duo rail, CommandPalette, settings) render these entries instead of hardcoding
 * feature IDs; disabling a plugin removes every entry it contributes.
 */
export interface BuiltinPluginDefinition<Msg = string, Icon = unknown> {
  readonly id: BuiltinPluginId;
  readonly prefKey: string;
  readonly version: string;
  readonly author: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly name: Msg;
  readonly description: Msg;
  readonly icon: Icon;
  readonly nav?: ReadonlyArray<BuiltinPluginNavItem<Msg, Icon>>;
  readonly commands?: ReadonlyArray<BuiltinPluginCommand<Msg, Icon>>;
  /** One-time registration of runtime contributions with an auto-tracked plugin context. */
  readonly activate?: (ctx: PlipPluginContext) => void | (() => void);
}

function enabledBuiltinPlugins<T extends Pick<BuiltinPluginDefinition, 'prefKey'>>(
  plugins: ReadonlyArray<T>,
  prefs: BuiltinPluginPrefs,
): T[] {
  return plugins.filter((plugin) => prefs[plugin.prefKey] !== false);
}

/** Whether a plugin id is enabled; ids not owned by a built-in plugin are always enabled. */
export function isBuiltinPluginEnabled(
  pluginId: string,
  prefs: BuiltinPluginPrefs,
  plugins: ReadonlyArray<Pick<BuiltinPluginDefinition, 'id' | 'prefKey'>>,
): boolean {
  const plugin = plugins.find((item) => item.id === pluginId);
  return plugin ? prefs[plugin.prefKey] !== false : true;
}

export function collectBuiltinNavItems<Msg, Icon>(
  plugins: ReadonlyArray<BuiltinPluginDefinition<Msg, Icon>>,
  prefs: BuiltinPluginPrefs,
): Array<BuiltinPluginNavItem<Msg, Icon>> {
  return enabledBuiltinPlugins(plugins, prefs).flatMap((plugin) => plugin.nav ?? []);
}

export function collectBuiltinCommands<Msg, Icon>(
  plugins: ReadonlyArray<BuiltinPluginDefinition<Msg, Icon>>,
  prefs: BuiltinPluginPrefs,
): Array<BuiltinPluginCommand<Msg, Icon>> {
  return enabledBuiltinPlugins(plugins, prefs).flatMap((plugin) => plugin.commands ?? []);
}
