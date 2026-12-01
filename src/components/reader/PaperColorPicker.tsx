import { translate } from '../../lib/i18n';
import { READER_PAPER, READER_THEMES, type ReaderTheme } from '../../types/book';

interface PaperColorPickerProps {
  label: string;
  value: ReaderTheme;
  onChange: (paper: ReaderTheme) => void;
  variant?: 'compact' | 'swatch';
}

const PAPER_PREVIEW: Record<ReaderTheme, { ink: string; border: string }> = {
  light: { ink: '#1f2328', border: 'rgba(15, 23, 42, 0.12)' },
  sepia: { ink: '#3f3428', border: 'rgba(120, 92, 54, 0.2)' },
  dark: { ink: '#ececec', border: 'rgba(255, 255, 255, 0.14)' },
};

export function PaperColorPicker({ label, value, onChange, variant = 'compact' }: PaperColorPickerProps) {
  if (variant === 'swatch') {
    return (
      <fieldset className="min-w-0">
        <legend className="sr-only">{label}</legend>
        <div className="grid grid-cols-3 gap-2">
          {READER_THEMES.map(paper => {
            const selected = value === paper;
            const preview = PAPER_PREVIEW[paper];
            return (
              <button
                key={paper}
                type="button"
                aria-pressed={selected}
                onClick={() => onChange(paper)}
                style={{
                  backgroundColor: READER_PAPER[paper].bg,
                  color: preview.ink,
                  borderColor: selected ? 'var(--plip-accent)' : preview.border,
                }}
                className={`group relative flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-2 py-2 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] pointer-coarse:min-h-12 ${
                  selected
                    ? 'ring-2 ring-[var(--plip-accent)]/35 shadow-[0_2px_10px_rgba(27,136,238,0.14)]'
                    : 'hover:brightness-[0.98]'
                }`}
              >
                <span aria-hidden="true" className="plip-font-serif text-[13px] font-semibold opacity-85">
                  Aa
                </span>
                <span>{translate(READER_PAPER[paper].label)}</span>
              </button>
            );
          })}
        </div>
      </fieldset>
    );
  }

  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 text-xs font-medium text-[var(--plip-ink-soft)]">{label}</legend>
      <div className="grid grid-cols-3 gap-1.5">
        {READER_THEMES.map(paper => (
          <button
            key={paper}
            type="button"
            aria-pressed={value === paper}
            onClick={() => onChange(paper)}
            className="flex min-h-8 pointer-coarse:min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-1 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--plip-accent)]"
          >
            <span aria-hidden="true" className="size-3.5 shrink-0 rounded-full border border-[var(--plip-border-strong)]"
              style={{ backgroundColor: READER_PAPER[paper].bg }} />
            {translate(READER_PAPER[paper].label)}
          </button>
        ))}
      </div>
    </fieldset>
  );
}
