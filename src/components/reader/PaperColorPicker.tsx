import { translate } from '../../lib/i18n';
import { READER_PAPER, READER_THEMES, type ReaderTheme } from '../../types/book';

interface PaperColorPickerProps {
  label: string;
  value: ReaderTheme;
  onChange: (paper: ReaderTheme) => void;
}

export function PaperColorPicker({ label, value, onChange }: PaperColorPickerProps) {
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
