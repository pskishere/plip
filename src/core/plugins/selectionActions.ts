import { useEffect, useState, type ComponentType } from 'react';

/**
 * Declarative `reader.selection.action` registry for the reader selection toolbar.
 *
 * Host and plugins (built-in or external feature `.plipx`) contribute selection actions
 * with explicit ordering and privacy/feature gates instead of hardcoding UI branches.
 */

export type SelectionActionGroup = 'core' | 'notes' | 'ai' | 'plugin';
export type SelectionActionIcon = ComponentType<{ className?: string }>;

export interface SelectionActionContext {
  readonly isPrivate?: boolean;
  readonly notesEnabled?: boolean;
  readonly aiEnabled?: boolean;
  readonly bookId?: string;
  readonly selectedText?: string;
  readonly chapterIndex?: number;
  readonly blockIndex?: number;
  readonly closeToolbar?: () => void;
  readonly toast?: (message: string) => void;
}

export interface ReaderSelectionAction<Icon = SelectionActionIcon> {
  readonly id: string;
  readonly label: string;
  readonly title?: string;
  readonly icon: Icon;
  readonly order: number;
  readonly group: SelectionActionGroup;
  readonly privacy?: 'all' | 'public-only';
  readonly when?: (context: SelectionActionContext) => boolean;
  readonly onSelect: () => void;
}

export interface SelectionActionProvider<Icon = SelectionActionIcon> {
  readonly pluginId: string;
  readonly getActions: (
    context: SelectionActionContext,
  ) => ReadonlyArray<ReaderSelectionAction<Icon> | null | undefined>;
}

const providers = new Map<string, SelectionActionProvider>();
const providerListeners = new Set<() => void>();

function notifyProviderListeners(): void {
  for (const listener of providerListeners) listener();
}

export function registerSelectionActionProvider(
  provider: SelectionActionProvider,
): () => void {
  if (!provider.pluginId) {
    throw new Error('Selection action provider is missing a pluginId');
  }
  providers.set(provider.pluginId, provider);
  notifyProviderListeners();
  return () => {
    if (providers.get(provider.pluginId) === provider) {
      providers.delete(provider.pluginId);
      notifyProviderListeners();
    }
  };
}

export function resolveRegisteredSelectionActions(
  context: SelectionActionContext = {},
  isPluginEnabled?: (pluginId: string) => boolean,
): ReadonlyArray<ReaderSelectionAction<SelectionActionIcon>> {
  const collected: ReaderSelectionAction<SelectionActionIcon>[] = [];
  const ordered = [...providers.values()]
    .filter((provider) => (!isPluginEnabled || isPluginEnabled(provider.pluginId)))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  for (const provider of ordered) {
    try {
      for (const action of provider.getActions(context)) {
        if (!action) continue;
        // Default plugin selection actions to public-only unless explicitly opted into `'all'`.
        collected.push({
          ...action,
          group: action.group ?? 'plugin',
          privacy: action.privacy ?? 'public-only',
        });
      }
    } catch (error) {
      console.error(`Selection action provider "${provider.pluginId}" failed:`, error);
    }
  }
  return collected;
}

export function useRegisteredSelectionActions(
  context: SelectionActionContext = {},
  isPluginEnabled?: (pluginId: string) => boolean,
): ReadonlyArray<ReaderSelectionAction<SelectionActionIcon>> {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    providerListeners.add(bump);
    return () => {
      providerListeners.delete(bump);
    };
  }, []);
  return resolveRegisteredSelectionActions(context, isPluginEnabled);
}

export function clearSelectionActionProvidersForTest(): void {
  providers.clear();
  notifyProviderListeners();
}

/**
 * Filter, privacy-check, validate uniqueness, and sort selection actions deterministically.
 */
export function resolveSelectionActions<Icon>(
  actions: ReadonlyArray<ReaderSelectionAction<Icon> | null | undefined>,
  context: SelectionActionContext = {},
): ReadonlyArray<ReaderSelectionAction<Icon>> {
  const seen = new Set<string>();
  const active: ReaderSelectionAction<Icon>[] = [];

  for (const action of actions) {
    if (!action) continue;
    if (seen.has(action.id)) {
      throw new Error(`Duplicate selection action id: ${action.id}`);
    }
    seen.add(action.id);

    if (action.group === 'notes' && context.notesEnabled === false) continue;
    if (action.group === 'ai' && (context.aiEnabled === false || context.isPrivate)) continue;
    if (action.privacy === 'public-only' && context.isPrivate) continue;
    if (action.when && !action.when(context)) continue;

    active.push(action);
  }

  active.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  return Object.freeze(active);
}
