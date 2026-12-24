export type NavPriority = 'primary' | 'secondary';

export interface NavItemContribution<Id extends string = string, Icon = unknown> {
  id: Id;
  label: string;
  icon: Icon;
  order: number;
  priority: NavPriority;
  badge?: number;
}

export interface CommandContribution {
  id: string;
  label: string;
  order: number;
  run: () => void;
}

export interface WorkspaceNavSlots<Id extends string = string, Icon = unknown> {
  /** All enabled navigation items in deterministic order (desktop rail & Duo rail). */
  all: ReadonlyArray<NavItemContribution<Id, Icon>>;
  /** Items shown directly in constrained mobile tab bars. */
  primary: ReadonlyArray<NavItemContribution<Id, Icon>>;
  /** Overflow items placed in mobile speed-dial / more menus. */
  overflow: ReadonlyArray<NavItemContribution<Id, Icon>>;
}

function compareByOrderAndId<T extends { order: number; id: string }>(a: T, b: T): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Validate uniqueness and produce a deterministically sorted navigation list.
 * Layouts consume priority/order rather than hardcoding feature IDs.
 */
export function buildNavRegistry<Id extends string, Icon>(
  items: ReadonlyArray<NavItemContribution<Id, Icon>>,
): ReadonlyArray<NavItemContribution<Id, Icon>> {
  const seen = new Set<string>();
  for (const item of items) {
    if (!item.id) throw new Error('Navigation item is missing an id');
    if (seen.has(item.id)) throw new Error(`Duplicate navigation item id: ${item.id}`);
    seen.add(item.id);
  }
  return Object.freeze([...items].sort(compareByOrderAndId));
}

/**
 * Split ordered navigation items into constrained primary slots and overflow.
 * Neither the primary bar nor the overflow drawer knows specific feature IDs.
 */
export function splitWorkspaceNav<Id extends string, Icon>(
  items: ReadonlyArray<NavItemContribution<Id, Icon>>,
  options?: { maxPrimary?: number },
): WorkspaceNavSlots<Id, Icon> {
  const ordered = buildNavRegistry(items);
  const maxPrimary = options?.maxPrimary ?? 4;
  const primary: Array<NavItemContribution<Id, Icon>> = [];
  const overflow: Array<NavItemContribution<Id, Icon>> = [];

  for (const item of ordered) {
    if (item.priority === 'primary' && primary.length < maxPrimary) {
      primary.push(item);
    } else {
      overflow.push(item);
    }
  }

  return {
    all: ordered,
    primary: Object.freeze(primary),
    overflow: Object.freeze(overflow),
  };
}

/**
 * Validate uniqueness and deterministically order command contributions.
 */
export function buildCommandRegistry<T extends { id: string; order: number }>(
  commands: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const seen = new Set<string>();
  for (const command of commands) {
    if (!command.id) throw new Error('Command contribution is missing an id');
    if (seen.has(command.id)) throw new Error(`Duplicate command id: ${command.id}`);
    seen.add(command.id);
  }
  return Object.freeze([...commands].sort(compareByOrderAndId));
}
