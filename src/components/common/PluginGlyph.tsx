import type { ComponentType } from 'react';
import { isMonochromeSvgIconDataUrl } from '../../core/plugins/pluginRegistry';
import type { IconComponent } from '../icons/IconfontIcons';

export interface PluginGlyphProps {
  className?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
}

export function PluginGlyph({
  iconDataUrl,
  fallback: Fallback,
  className = 'size-4',
}: {
  iconDataUrl?: string;
  fallback: IconComponent | ComponentType<PluginGlyphProps>;
  className?: string;
}) {
  if (iconDataUrl) {
    if (isMonochromeSvgIconDataUrl(iconDataUrl)) {
      return (
        <span
          aria-hidden="true"
          className={`inline-block shrink-0 bg-current ${className}`}
          style={{
            maskImage: `url("${iconDataUrl}")`,
            WebkitMaskImage: `url("${iconDataUrl}")`,
            maskRepeat: 'no-repeat',
            WebkitMaskRepeat: 'no-repeat',
            maskPosition: 'center',
            WebkitMaskPosition: 'center',
            maskSize: 'contain',
            WebkitMaskSize: 'contain',
          }}
        />
      );
    }
    return (
      <img
        src={iconDataUrl}
        alt=""
        draggable={false}
        className={`shrink-0 object-contain ${className}`}
      />
    );
  }
  return <Fallback className={className} aria-hidden="true" />;
}

const navIconCache = new Map<string, ComponentType<PluginGlyphProps>>();

/**
 * Create a stable React icon component for workspace navigation rails, mobile tab bars,
 * Duo rails, and CommandPalette backed by a plugin's verified icon data URL.
 */
export function getPluginNavIcon(
  cacheKey: string,
  iconDataUrl: string | undefined,
  fallback: IconComponent,
): ComponentType<PluginGlyphProps> {
  const fullKey = `${cacheKey}|${iconDataUrl ?? ''}`;
  const existing = navIconCache.get(fullKey);
  if (existing) return existing;
  const Icon: ComponentType<PluginGlyphProps> = ({ className }) => (
    <PluginGlyph iconDataUrl={iconDataUrl} fallback={fallback} className={className} />
  );
  Icon.displayName = `PluginNavIcon(${cacheKey})`;
  navIconCache.set(fullKey, Icon);
  return Icon;
}
