/**
 * Declarative `reader.selection.action` registry for the reader selection toolbar.
 *
 * Host and built-in plugins (Notes, AI, TTS) contribute selection actions with
 * explicit ordering and privacy/feature gates instead of hardcoding UI branches.
 */

export type SelectionActionGroup = 'core' | 'notes' | 'ai';

export interface SelectionActionContext {
  readonly isPrivate?: boolean;
  readonly notesEnabled?: boolean;
  readonly aiEnabled?: boolean;
}

export interface ReaderSelectionAction<Icon = unknown> {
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
