import type { ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import {
  DARK_READER_BACKGROUNDS,
  READER_PAPER,
  READER_THEMES,
  type DarkReaderBackground,
  type ReaderTheme,
} from '../../types/book';
import type { ReaderThemeContribution } from '../../core/plugins/hostSlots';
import { Check } from '../icons/IconfontIcons';

interface PaperColorPickerProps {
  label: string;
  value: ReaderTheme;
  customThemeId?: string;
  customThemes?: ReadonlyArray<ReaderThemeContribution>;
  onChange: (paper: ReaderTheme) => void;
  onSelectCustomTheme?: (theme: ReaderThemeContribution) => void;
  variant?: 'compact' | 'swatch';
  showLabel?: boolean;
}

const PAPER_PREVIEW: Record<ReaderTheme, { ink: string }> = {
  light: { ink: '#243042' },
  sepia: { ink: '#352f27' },
  dark: { ink: '#e8edf5' },
};

const SWATCH_LIGHT_SELECTED_SHADOW = 'shadow-[var(--plip-elev-card)]';
const SWATCH_DARK_SELECTED_SHADOW = 'shadow-[var(--plip-elev-card)]';
const SWATCH_LIGHT_SHADOW =
  'shadow-[var(--plip-elev-ctrl)] hover:shadow-[var(--plip-elev-card)]';
const SWATCH_DARK_SHADOW =
  'shadow-[var(--plip-elev-ctrl)] hover:shadow-[var(--plip-elev-card)]';

export function PaperColorPicker({
  label,
  value,
  customThemeId,
  customThemes,
  onChange,
  onSelectCustomTheme,
  variant = 'compact',
  showLabel = false,
}: PaperColorPickerProps) {
  const activeCustom = Boolean(customThemeId && customThemes?.some((t) => t.id === customThemeId));
  if (variant === 'swatch') {
    return (
      <fieldset className="min-w-0">
        <legend className={showLabel ? 'mb-1.5 text-[13px] font-medium text-[var(--plip-ink)]' : 'sr-only'}>{label}</legend>
        <div className="grid grid-cols-3 gap-1.5">
          {READER_THEMES.map(paper => {
            const selected = !activeCustom && value === paper;
            const preview = PAPER_PREVIEW[paper];
            return (
              <button
                key={paper}
                type="button"
                aria-pressed={selected}
                onClick={() => { triggerHaptic('selection'); onChange(paper); }}
                style={{
                  backgroundColor: READER_PAPER[paper].bg,
                  color: preview.ink,
                }}
                className={`plip-nav-hit group relative flex min-h-7 pointer-coarse:min-h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[8px] px-2 py-1 text-[11.5px] font-medium leading-tight transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] ${
                  selected
                    ? (paper === 'dark' ? SWATCH_DARK_SELECTED_SHADOW : SWATCH_LIGHT_SELECTED_SHADOW)
                    : `${paper === 'dark' ? SWATCH_DARK_SHADOW : SWATCH_LIGHT_SHADOW} opacity-85 hover:opacity-100`
                }`}
              >
                <span aria-hidden="true" className="plip-font-serif text-[11.5px] font-semibold leading-none opacity-85">
                  Aa
                </span>
                <span>{translate(READER_PAPER[paper].label)}</span>
                {selected && <Check aria-hidden="true" className="size-3 shrink-0 text-[var(--plip-accent)]" />}
              </button>
            );
          })}
          {customThemes?.map((theme) => {
            const selected = customThemeId === theme.id;
            const themeLabel = typeof theme.label === 'function' ? theme.label() : theme.label;
            return (
              <button
                key={theme.id}
                type="button"
                aria-pressed={selected}
                onClick={() => { triggerHaptic('selection'); onSelectCustomTheme?.(theme); }}
                style={{
                  backgroundColor: theme.tokens.paper,
                  color: theme.tokens.ink,
                }}
                className={`plip-nav-hit group relative flex min-h-7 pointer-coarse:min-h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[8px] px-2 py-1 text-[11.5px] font-medium leading-tight transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] ${
                  selected
                    ? (theme.base === 'dark' ? SWATCH_DARK_SELECTED_SHADOW : SWATCH_LIGHT_SELECTED_SHADOW)
                    : `${theme.base === 'dark' ? SWATCH_DARK_SHADOW : SWATCH_LIGHT_SHADOW} opacity-85 hover:opacity-100`
                }`}
              >
                <span aria-hidden="true" className="plip-font-serif text-[11.5px] font-semibold leading-none opacity-85">
                  Aa
                </span>
                <span className="break-words">{themeLabel}</span>
                {selected && <Check aria-hidden="true" className="size-3 shrink-0 text-[var(--plip-accent)]" />}
              </button>
            );
          })}
        </div>
      </fieldset>
    );
  }

  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 text-[13px] font-medium text-[var(--plip-ink)]">{label}</legend>
      <div className="grid grid-cols-3 gap-1.5">
        {READER_THEMES.map(paper => {
          const selected = !activeCustom && value === paper;
          return (
            <button
              key={paper}
              type="button"
              aria-pressed={selected}
              onClick={() => { triggerHaptic('selection'); onChange(paper); }}
              className="plip-chip plip-press-control plip-nav-hit relative w-full"
            >
              <span
                aria-hidden="true"
                className={`size-3 shrink-0 rounded-full ${
                  paper === 'dark'
                    ? 'shadow-[0_1px_3px_rgba(0,0,0,0.4)]'
                    : 'shadow-[0_1px_3px_rgba(15,23,43,0.18)]'
                }`}
                style={{ backgroundColor: READER_PAPER[paper].bg }}
              />
              <span>{translate(READER_PAPER[paper].label)}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

interface PaperBackgroundPickerProps {
  label: string;
  heading?: ReactNode;
  theme: ReaderTheme;
  textured: boolean;
  darkPaperBg?: DarkReaderBackground;
  onChange: (textured: boolean) => void;
}

const PAPER_BACKGROUND_OPTIONS = [
  { id: 'solid', textured: false, label: '纯色' },
  { id: 'paper', textured: true, label: '纸张' },
] as const;

export function PaperBackgroundPicker({
  label,
  heading,
  theme,
  textured,
  darkPaperBg = 'carbon',
  onChange,
}: PaperBackgroundPickerProps) {
  const preview = PAPER_PREVIEW[theme];
  const darkBg =
    DARK_READER_BACKGROUNDS.find((item) => item.id === darkPaperBg)?.bg ?? READER_PAPER.dark.bg;
  const resolvedBg = theme === 'dark' ? darkBg : READER_PAPER[theme].bg;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
      {heading ?? <span className="text-[13px] font-medium text-[var(--plip-ink)]">{label}</span>}
      <div
        role="group"
        aria-label={label}
        className="grid min-w-[152px] grid-cols-2 gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px]"
      >
        {PAPER_BACKGROUND_OPTIONS.map(option => {
          const selected = textured === option.textured;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              data-swatch-paper={option.textured ? theme : undefined}
              data-swatch-dark-paper={option.textured && theme === 'dark' ? darkPaperBg : undefined}
              onClick={() => { triggerHaptic('selection'); onChange(option.textured); }}
              style={selected ? {
                backgroundColor: resolvedBg,
                color: preview.ink,
              } : undefined}
              className={`plip-nav-hit relative flex h-7 pointer-coarse:h-7.5 cursor-pointer items-center justify-center rounded-[7.5px] px-2.5 text-[12px] font-medium leading-none transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${
                option.textured && selected ? 'plip-paper-swatch-textured' : ''
              } ${
                selected
                  ? 'shadow-[var(--plip-elev-ctrl)]'
                  : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
              }`}
            >
              <span>{translate(option.label)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface DarkPaperColorPickerProps {
  label: string;
  value: DarkReaderBackground;
  customActive?: boolean;
  onChange: (darkPaperBg: DarkReaderBackground) => void;
}

export function DarkPaperColorPicker({
  label,
  value,
  customActive = false,
  onChange,
}: DarkPaperColorPickerProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
      <span className="text-[13px] font-medium text-[var(--plip-ink)]">{label}</span>
      <div
        role="group"
        aria-label={label}
        className="grid min-w-[186px] grid-cols-3 gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px]"
      >
        {DARK_READER_BACKGROUNDS.map((option) => {
          const selected = !customActive && value === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                triggerHaptic('selection');
                onChange(option.id);
              }}
              style={selected ? {
                backgroundColor: option.bg,
                color: PAPER_PREVIEW.dark.ink,
              } : undefined}
              className={`plip-nav-hit relative flex h-7 pointer-coarse:h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[7.5px] px-2 text-[12px] font-medium leading-none transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${
                selected
                  ? 'shadow-[var(--plip-elev-ctrl)]'
                  : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
              }`}
            >
              <span
                aria-hidden="true"
                className="size-2.5 shrink-0 rounded-full shadow-[var(--plip-elev-ctrl)]"
                style={{ backgroundColor: option.bg }}
              />
              <span>{translate(option.label)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
