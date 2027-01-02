import { createContext, useContext } from 'react';
import { DEFAULT_BUILTIN_PLUGIN_PREFS, type BuiltinPluginPrefs } from './builtinPlugins';

export interface BuiltinPluginsState {
  readonly prefs: BuiltinPluginPrefs;
  /** Resolves any plugin id (built-in or not) to its current enablement. */
  readonly isPluginEnabled: (pluginId: string) => boolean;
}

const DEFAULT_STATE: BuiltinPluginsState = {
  prefs: DEFAULT_BUILTIN_PLUGIN_PREFS,
  isPluginEnabled: () => true,
};

/**
 * Built-in plugin enablement, provided once by the app shell so deep consumers (reader,
 * agent drawer, settings) read it directly instead of receiving `notesEnabled` /
 * `aiEnabled` props through every layer.
 */
export const BuiltinPluginsContext = createContext<BuiltinPluginsState>(DEFAULT_STATE);

export function useBuiltinPlugins(): BuiltinPluginsState {
  return useContext(BuiltinPluginsContext);
}
