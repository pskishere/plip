import type { ComponentType, CSSProperties } from 'react';
import { Moon, Sun } from '../icons/IconfontIcons';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';

export interface DuoNavItem {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
}

interface DuoNavRailProps {
  items: ReadonlyArray<DuoNavItem>;
  activeTab: string;
  onSelect: (id: string) => void;
  isDark: boolean;
  onToggleAppearance: () => void;
  /** The wide screen has no status column to sit in, so the rail takes its own
   *  column on the right edge instead. */
  wide?: boolean;
  /** Custom properties that place the sliding highlight. */
  highlightStyle?: CSSProperties;
}

/**
 * The Duo's navigation rail: one floating pill that holds every section, with
 * the appearance toggle on its own below. It always sits on the right edge —
 * in the status column on the narrow screen, in its own column on the wide one.
 */
export function DuoNavRail({
  items,
  activeTab,
  onSelect,
  isDark,
  onToggleAppearance,
  wide,
  highlightStyle,
}: DuoNavRailProps) {
  return (
    <div
      className={`pointer-events-none absolute right-0 top-[184px] bottom-[max(16px,env(safe-area-inset-bottom,0px))] z-30 flex flex-col items-center justify-between py-2 ${
        wide ? 'w-[var(--plip-duo-rail,84px)]' : 'w-[env(safe-area-inset-right,84px)]'
      }`}
    >
      <div className="flex flex-1 flex-col items-center justify-center">
        <nav
          aria-label={translate("主导航")}
          style={highlightStyle}
          className="plip-mobile-navigation pointer-events-auto relative flex w-[62px] flex-col items-center gap-1 rounded-[26px] p-1"
        >
          <span aria-hidden="true" className="pointer-events-none absolute inset-1">
            <span className="plip-tab-highlight-vertical" />
          </span>
          {items.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onSelect(item.id);
                }}
                aria-current={active ? 'page' : undefined}
                className={`relative flex h-[56px] w-full flex-col items-center justify-center gap-1 rounded-[18px] text-[11.5px] leading-none transition-colors cursor-pointer ${
                  active
                    ? 'text-[var(--plip-accent)] font-semibold'
                    : 'text-[var(--plip-ink-soft)] font-medium hover:text-[var(--plip-ink)]'
                }`}
              >
                <Icon className="size-[20px]" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
      <button
        type="button"
        onClick={() => {
          triggerHaptic('selection');
          onToggleAppearance();
        }}
        aria-label={isDark ? translate("切换浅色外观") : translate("切换深色外观")}
        className="plip-mobile-navigation plip-nav-hit relative pointer-events-auto flex size-10 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] transition cursor-pointer"
      >
        {isDark ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
      </button>
    </div>
  );
}
