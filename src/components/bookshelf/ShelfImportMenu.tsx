import { memo, useEffect, useRef, type ReactNode } from 'react';
import { resolvePluginDisplayName } from '../../core/plugins/sourceProtocol';
import { translate, type Locale } from '../../lib/i18n';
import type { ExternalPluginSummary } from '../../lib/native/externalPluginBridge';
import { PopoverPresence } from '../common/MotionPresence';
import { BookOpen, Globe, Layers, Search, Wifi } from '../icons/IconfontIcons';
import { YoutubeIcon } from '../icons/YoutubeIcon';

export interface ShelfImportMenuProps {
  open: boolean;
  locale: Locale;
  canWifiTransfer: boolean;
  externalYoutubePlugin?: ExternalPluginSummary | null;
  extraShelfPlugins: readonly ExternalPluginSummary[];
  onClose: () => void;
  onTriggerLocalImport: () => void;
  onOpenWebImport: () => void;
  onOpenWifiTransfer: () => void;
  onOpenExternalPlugin?: (plugin: ExternalPluginSummary) => void;
}

interface ImportEntry {
  id: string;
  label: string;
  icon: ReactNode;
  accent?: boolean;
  group: 'builtin' | 'plugin';
  onSelect: () => void;
}

function buildImportEntries(
  {
    locale,
    canWifiTransfer,
    externalYoutubePlugin,
    extraShelfPlugins,
    onTriggerLocalImport,
    onOpenWebImport,
    onOpenWifiTransfer,
    onOpenExternalPlugin,
  }: Omit<ShelfImportMenuProps, 'open' | 'onClose'>,
  variant: 'popover' | 'sheet',
): ImportEntry[] {
  const iconClass = variant === 'sheet' ? 'size-4 shrink-0' : 'size-3.5 shrink-0';

  const entries: ImportEntry[] = [
    {
      id: 'local',
      label: translate('本地书籍'),
      icon: <BookOpen className={iconClass} aria-hidden="true" />,
      accent: true,
      group: 'builtin',
      onSelect: onTriggerLocalImport,
    },
    {
      id: 'web',
      label: translate('网页链接'),
      icon: <Globe className={iconClass} aria-hidden="true" />,
      group: 'builtin',
      onSelect: onOpenWebImport,
    },
  ];

  if (canWifiTransfer) {
    entries.push({
      id: 'wifi',
      label: translate('Wi-Fi 传书'),
      icon: <Wifi className={iconClass} aria-hidden="true" />,
      group: 'builtin',
      onSelect: onOpenWifiTransfer,
    });
  }

  if (externalYoutubePlugin && onOpenExternalPlugin) {
    entries.push({
      id: externalYoutubePlugin.id,
      label: resolvePluginDisplayName(externalYoutubePlugin, locale),
      icon: <YoutubeIcon className={variant === 'sheet' ? 'size-4 shrink-0' : 'size-[15px] shrink-0'} />,
      group: 'plugin',
      onSelect: () => onOpenExternalPlugin(externalYoutubePlugin),
    });
  }

  if (onOpenExternalPlugin) {
    for (const plugin of extraShelfPlugins) {
      entries.push({
        id: plugin.id,
        label: resolvePluginDisplayName(plugin, locale),
        icon: plugin.hasBookSearch
          ? <Search className={iconClass} aria-hidden="true" />
          : <Layers className={iconClass} aria-hidden="true" />,
        group: 'plugin',
        onSelect: () => onOpenExternalPlugin(plugin),
      });
    }
  }

  return entries;
}

/**
 * Desktop anchored dropdown menu for shelf import sources, styled identically
 * to Plip's native `BookActionMenu` and `SelectMenu` popovers.
 */
export const ShelfImportPopover = memo(function ShelfImportPopover({
  open,
  triggerRef,
  onClose,
  ...rest
}: ShelfImportMenuProps & {
  triggerRef: React.RefObject<HTMLElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose, triggerRef]);

  const entries = open ? buildImportEntries(rest, 'popover') : null;
  const builtinEntries = entries ? entries.filter((entry) => entry.group === 'builtin') : null;
  const pluginEntries = entries ? entries.filter((entry) => entry.group === 'plugin') : null;

  return (
    <PopoverPresence>
      {open && builtinEntries && pluginEntries && (
        <div
          ref={panelRef}
          role="menu"
          aria-label={translate('导入到书架')}
          style={{ '--plip-popover-origin': 'calc(100% - 18px) 0%', '--plip-popover-offset': '-5px' } as React.CSSProperties}
          className="plip-menu absolute right-0 top-[calc(100%+6px)] z-[var(--plip-z-popover)] min-w-[10.5rem]"
        >
          {builtinEntries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              data-accent={entry.accent ? 'true' : undefined}
              onClick={() => {
                onClose();
                entry.onSelect();
              }}
              className="plip-menu-item"
            >
              <span className="plip-menu-slot" aria-hidden="true">{entry.icon}</span>
              <span className="min-w-0 flex-1 whitespace-nowrap">{entry.label}</span>
            </button>
          ))}
          {pluginEntries.length > 0 && (
            <>
              <div className="plip-menu-sep" role="separator" />
              {pluginEntries.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    entry.onSelect();
                  }}
                  className="plip-menu-item"
                >
                  <span className="plip-menu-slot" aria-hidden="true">{entry.icon}</span>
                  <span className="min-w-0 flex-1 whitespace-nowrap">{entry.label}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </PopoverPresence>
  );
});
