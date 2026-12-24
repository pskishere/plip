export type BuiltinPluginId = 'feature.notes' | 'feature.ai';

export interface BuiltinPluginPrefs {
  /** Built-in Notes plugin (`feature.notes`): highlights, thoughts, notes center, and agent note tools. */
  notes: boolean;
  /** Built-in AI plugin (`feature.ai`): AI assistant tab/drawer, ask-AI actions, and reading insights. */
  ai: boolean;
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
  return {
    notes: typeof obj.notes === 'boolean' ? obj.notes : DEFAULT_BUILTIN_PLUGIN_PREFS.notes,
    ai: typeof obj.ai === 'boolean' ? obj.ai : DEFAULT_BUILTIN_PLUGIN_PREFS.ai,
  };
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

export function isTabEnabledByBuiltinPlugins(tab: string, prefs: BuiltinPluginPrefs): boolean {
  if (tab === 'notes') return prefs.notes;
  if (tab === 'agent') return prefs.ai;
  return true;
}
