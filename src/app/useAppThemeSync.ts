import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import {
  DEFAULT_READER_SETTINGS,
  resolveAccent,
  resolveShellAuraGradient,
  resolveShellAuraStops,
  type ReaderSettings,
} from '../types/book';
import { hasWindowsCustomTitlebar, isTauriApp } from '../lib/native/runtimeEnv';
import { parseCssColorToRgb, syncBrowserThemeColor } from '../lib/pwa';

/**
 * Synchronizes document root theme tokens, shell aura gradients, accent colors,
 * browser `theme-color`, and native macOS / iOS / Android system bar colors
 * with the active ReaderSettings and current view surface.
 */
export function useAppThemeSync({
  settings,
  registeredReaderThemes,
  readerOpen,
  activeReaderBookId,
  isSettingsStage,
  paperStage,
  workspaceStage,
}: {
  settings: ReaderSettings;
  registeredReaderThemes: readonly unknown[];
  readerOpen: boolean;
  activeReaderBookId: string | undefined;
  isSettingsStage: boolean;
  paperStage: RefObject<HTMLDivElement | null>;
  workspaceStage: RefObject<HTMLDivElement | null>;
}) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const eink = Boolean(settings.einkMode);
    root.dataset.eink = eink ? 'on' : 'off';
    root.dataset.theme = settings.appAppearance;
    root.dataset.shellPalette = eink
      ? 'neutral'
      : (settings.shellPalette ?? DEFAULT_READER_SETTINGS.shellPalette);
    root.dataset.shellLayout = settings.shellLayout ?? DEFAULT_READER_SETTINGS.shellLayout;
    const shellAura = eink ? 'off' : (settings.shellAura ?? DEFAULT_READER_SETTINGS.shellAura);
    root.dataset.shellAura = shellAura;
    const shellAuraStops = resolveShellAuraStops(shellAura, settings.accent, settings.appAppearance);
    const shellAuraCanopyGrad = resolveShellAuraGradient(shellAura, settings.accent, settings.appAppearance, 'canopy');
    const shellAuraRailGrad = resolveShellAuraGradient(shellAura, settings.accent, settings.appAppearance, 'rail');
    if (shellAuraCanopyGrad && shellAuraRailGrad && shellAuraStops) {
      root.style.setProperty('--plip-shell-aura-grad', shellAuraCanopyGrad);
      root.style.setProperty('--plip-shell-aura-grad-rail', shellAuraRailGrad);
      root.style.setProperty('--plip-aura-c1', shellAuraStops[0]);
      root.style.setProperty('--plip-aura-c2', shellAuraStops[1]);
      root.style.setProperty('--plip-aura-c3', shellAuraStops[2]);
    } else {
      root.style.removeProperty('--plip-shell-aura-grad');
      root.style.removeProperty('--plip-shell-aura-grad-rail');
      root.style.removeProperty('--plip-aura-c1');
      root.style.removeProperty('--plip-aura-c2');
      root.style.removeProperty('--plip-aura-c3');
    }
    const lightAccent = resolveAccent(settings.accent, 'light');
    const darkAccent = resolveAccent(settings.accent, 'dark');
    if (lightAccent && darkAccent) {
      root.style.setProperty('--plip-user-accent-light', lightAccent.accent);
      root.style.setProperty('--plip-user-accent-light-hover', lightAccent.hover);
      root.style.setProperty('--plip-user-accent-light-soft', lightAccent.soft);
      root.style.setProperty('--plip-user-accent-dark', darkAccent.accent);
      root.style.setProperty('--plip-user-accent-dark-hover', darkAccent.hover);
      root.style.setProperty('--plip-user-accent-dark-soft', darkAccent.soft);
    } else {
      root.style.removeProperty('--plip-user-accent-light');
      root.style.removeProperty('--plip-user-accent-light-hover');
      root.style.removeProperty('--plip-user-accent-light-soft');
      root.style.removeProperty('--plip-user-accent-dark');
      root.style.removeProperty('--plip-user-accent-dark-hover');
      root.style.removeProperty('--plip-user-accent-dark-soft');
    }
  }, [
    settings.accent,
    settings.appAppearance,
    settings.einkMode,
    settings.shellPalette,
    settings.shellAura,
    settings.shellLayout,
  ]);

  const lastSyncedBarsRef = useRef<{ barColor: string; darkBars: boolean; appearance: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const root = document.documentElement;
    const page = readerOpen ? paperStage.current : null;
    const workspace = workspaceStage.current;
    const fallbackSurface =
      getComputedStyle(root).getPropertyValue('--plip-surface').trim()
      || (settings.appAppearance === 'dark' ? '#141414' : '#ffffff');
    const rawColor = page
      ? getComputedStyle(page).getPropertyValue('--plip-paper').trim()
      : workspace
        ? getComputedStyle(workspace).backgroundColor.trim()
        : fallbackSurface;

    const rgb = parseCssColorToRgb(rawColor) ?? parseCssColorToRgb(fallbackSurface);
    const toHex = (value: number) => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');
    const barColor = rgb ? `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}` : fallbackSurface;
    const darkBars = page ? page.dataset.paper === 'dark' : settings.appAppearance === 'dark';

    if (hasWindowsCustomTitlebar()) {
      root.dataset.winBarTone = darkBars ? 'dark' : 'light';
    }

    const prev = lastSyncedBarsRef.current;
    if (
      prev
      && prev.barColor === barColor
      && prev.darkBars === darkBars
      && prev.appearance === settings.appAppearance
    ) {
      return;
    }
    lastSyncedBarsRef.current = { barColor, darkBars, appearance: settings.appAppearance };

    syncBrowserThemeColor(barColor, darkBars);

    // Sync native iOS / macOS / Android system bars (status bar text contrast, backdrop, home indicator)
    if (isTauriApp()) {
      import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => {
          if (!cancelled) return getCurrentWindow().setTheme(settings.appAppearance);
        })
        .catch(() => {});

      if (rgb) {
        const [r, g, b] = rgb;
        const androidBars = (
          window as Window & {
            __plipAndroidBars?: { syncSystemBars: (r: number, g: number, b: number, isDark: boolean) => void };
          }
        ).__plipAndroidBars;
        androidBars?.syncSystemBars(r, g, b, darkBars);

        import('@tauri-apps/api/core')
          .then(({ invoke }) => {
            if (!cancelled) return invoke('sync_ios_system_bars', { r, g, b, isDark: darkBars });
          })
          .catch(() => {});
      }
    }
    return () => {
      cancelled = true;
    };
  }, [
    settings.accent,
    settings.appAppearance,
    settings.einkMode,
    settings.shellPalette,
    settings.shellAura,
    settings.shellLayout,
    settings.theme,
    settings.paperTexture,
    settings.darkPaperBg,
    settings.customThemeId,
    registeredReaderThemes,
    readerOpen,
    activeReaderBookId,
    isSettingsStage,
    paperStage,
    workspaceStage,
  ]);
}
