import type { Message } from '../lib/i18n';
import type { BuiltinPluginDefinition } from '../core/plugins/builtinPlugins';
import { createPluginContext, type PlipPluginContext } from '../core/plugins/pluginContext';
import { aiPlugin } from './ai/plugin';
import { notesPlugin } from './notes/plugin';

/** First-party plugins shipped with the app, in registration order. */
export const BUILTIN_PLUGINS: ReadonlyArray<BuiltinPluginDefinition<Message, typeof aiPlugin.icon>> = [
  notesPlugin,
  aiPlugin,
];

const activeContexts = new Map<string, PlipPluginContext>();

/** Register runtime contributions of every built-in plugin with its own auto-disposing context. */
export function activateBuiltinPlugins(): void {
  if (activeContexts.size > 0) return;
  for (const plugin of BUILTIN_PLUGINS) {
    const ctx = createPluginContext(plugin.id);
    activeContexts.set(plugin.id, ctx);
    const cleanup = plugin.activate?.(ctx);
    if (typeof cleanup === 'function') {
      ctx.onDispose(cleanup);
    }
  }
}

export function disposeBuiltinPlugins(): void {
  for (const ctx of activeContexts.values()) {
    ctx.dispose();
  }
  activeContexts.clear();
}
