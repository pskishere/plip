import type { Message } from '../lib/i18n';
import type { BuiltinPluginDefinition } from '../core/plugins/builtinPlugins';
import { aiPlugin } from './ai/plugin';
import { notesPlugin } from './notes/plugin';

/** First-party plugins shipped with the app, in registration order. */
export const BUILTIN_PLUGINS: ReadonlyArray<BuiltinPluginDefinition<Message, typeof aiPlugin.icon>> = [
  notesPlugin,
  aiPlugin,
];

let activated = false;

/** Register runtime contributions (agent tools, …) of every built-in plugin exactly once. */
export function activateBuiltinPlugins(): void {
  if (activated) return;
  activated = true;
  for (const plugin of BUILTIN_PLUGINS) plugin.activate?.();
}
