import { useRef, useState, type KeyboardEvent } from 'react';
import {
  Badge,
  Check,
  Drawer,
  DrawerHeader,
  formatDate,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_STYLES,
  Highlighter,
  Pencil,
  SegmentedControl,
  Send,
  Sparkles,
  Trash2,
  uid,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate, type Message } from '../i18n';
import type { Annotation } from '../../../types/book';

interface ThoughtDrawerProps {
  annotation: Annotation;
  isDraft?: boolean;
  onClose: () => void;
  onUpdateAnnotation: (updated: Annotation) => Promise<void>;
  onDeleteAnnotation: (id: string) => Promise<void>;
  onAskAiAboutQuote?: (quote: string, blockIndex: number) => void;
}

export function ThoughtEditorPanel({
  annotation,
  isDraft = false,
  onClose,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onAskAiAboutQuote,
  onBusyChange,
  variant = 'drawer',
}: ThoughtDrawerProps & {
  onBusyChange?: (busy: boolean) => void;
  variant?: 'drawer' | 'page';
}) {
  const [draft, setDraft] = useState('');
  const [editingThoughtId, setEditingThoughtId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [draftMark, setDraftMark] = useState({ style: annotation.style, color: annotation.color });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Message | null>(null);
  const busyRef = useRef(false);
  const mark = isDraft ? draftMark : annotation;

  async function commit(operation: () => Promise<void>, failure: Message = '笔记保存失败，请重试。') {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    try {
      await operation();
      return true;
    } catch {
      setError(failure);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  const handleAddThought = async () => {
    const content = draft.trim();
    if (!content) return;
    const now = Date.now();
    const saved = await commit(() => onUpdateAnnotation({
      ...annotation,
      style: mark.style,
      color: mark.color,
      thoughts: [
        ...annotation.thoughts,
        {
          id: uid('th'),
          content,
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    }));
    if (saved) setDraft('');
  };

  const handleSaveThoughtEdit = async (thoughtId: string) => {
    const content = editingText.trim();
    if (!content) return;
    const now = Date.now();
    const saved = await commit(() => onUpdateAnnotation({
      ...annotation,
      thoughts: annotation.thoughts.map((t) =>
        t.id === thoughtId ? { ...t, content, updatedAt: now } : t
      ),
      updatedAt: now,
    }));
    if (saved) setEditingThoughtId(null);
  };

  const handleDeleteThought = (thoughtId: string) => {
    void commit(() => onUpdateAnnotation({
      ...annotation,
      thoughts: annotation.thoughts.filter((t) => t.id !== thoughtId),
      updatedAt: Date.now(),
    }), '笔记删除失败，请重试。');
  };

  const handleChangeMark = (next: typeof draftMark) => {
    if (next.style === mark.style && next.color === mark.color) return;
    if (isDraft) {
      setDraftMark(next);
    } else {
      void commit(() => onUpdateAnnotation({ ...annotation, ...next, updatedAt: Date.now() }));
    }
  };

  const saveOnShortcut = (event: KeyboardEvent<HTMLTextAreaElement>, save: () => Promise<void>) => {
    if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void save();
    }
  };

  const isPage = variant === 'page';
  const markColorHex = HIGHLIGHT_COLORS.find((c) => c.id === mark.color)?.hex;
  return (
    <div data-keyboard-chat="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {(annotation.thoughts.length > 0 || onAskAiAboutQuote) && (
        <div className={`flex shrink-0 items-center justify-between gap-2 ${
          isPage
            ? 'plip-page-gutter w-full py-2'
            : 'bg-[var(--plip-surface)] px-4 py-2 sm:px-5'
        }`}>
          <span className="min-w-0 truncate text-xs font-medium tabular-nums text-[var(--plip-ink-muted)]">
            {annotation.thoughts.length > 0
              ? translate("{length} 条", { length: annotation.thoughts.length })
              : ''}
          </span>
          {onAskAiAboutQuote && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onClose();
                onAskAiAboutQuote(annotation.quote, annotation.blockIndex);
              }}
              data-variant="soft"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{translate("AI 解读")}</span>
            </button>
          )}
        </div>
      )}

      <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain py-2 space-y-3.5 ${
        isPage ? 'plip-page-gutter w-full' : 'px-4 sm:px-5'
      }`}>
        {/* Selected passage and highlight controls */}
        <div className="plip-eink-card rounded-2xl bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)] sm:p-4">
          <blockquote
            className="rounded-xl bg-[var(--plip-quote-bg)] px-3.5 py-2.5"
            style={markColorHex ? {
              backgroundColor: `color-mix(in srgb, ${markColorHex} 6.5%, transparent)`,
            } : undefined}
          >
            <p className="plip-font-serif select-text whitespace-pre-wrap text-[14.5px] leading-[1.85] text-[var(--plip-ink)] [overflow-wrap:anywhere]">
              {annotation.quote}
            </p>
          </blockquote>
          {annotation.chapterTitle && (
            <p className="mt-2 text-[11px] leading-snug text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
              {annotation.chapterTitle}
            </p>
          )}

          {/* Style & Color Bar */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
            <SegmentedControl
              size="sm"
              value={mark.style}
              onChange={(style) => handleChangeMark({ style, color: mark.color })}
              options={HIGHLIGHT_STYLES.map((st) => ({
                value: st.id,
                label: localizeLabel(st.label),
                disabled: busy,
              }))}
            />

            <div className="flex items-center gap-1 sm:gap-1.5">
              {HIGHLIGHT_COLORS.map((c) => {
                const active = mark.color === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    title={localizeLabel(c.label)}
                    aria-label={localizeLabel(c.label)}
                    aria-pressed={active}
                    disabled={busy}
                    onClick={() => handleChangeMark({ style: mark.style, color: c.id })}
                    className="plip-nav-hit relative flex size-6 sm:size-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110"
                  >
                    <span
                      className="grid size-4 place-items-center rounded-full shadow-[var(--plip-elev-ctrl)]"
                      style={{ backgroundColor: c.hex }}
                    >
                      {active && (
                        <Check
                          className={`size-2.5 ${c.id === 'amber' || c.id === 'green' ? 'text-black/85' : 'text-white'}`}
                          aria-hidden="true"
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Existing Thoughts List */}
        {annotation.thoughts.length > 0 && (
          <div className="space-y-2.5">
            {annotation.thoughts.map((t) => (
              <div
                key={t.id}
                className="plip-eink-card group rounded-2xl bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)]"
              >
                {editingThoughtId === t.id ? (
                  <div className="space-y-2">
                    <textarea
                      value={editingText}
                      aria-label={translate("编辑想法")}
                      readOnly={busy}
                      onChange={(e) => setEditingText(e.target.value)}
                      onKeyDown={(event) => saveOnShortcut(event, () => handleSaveThoughtEdit(t.id))}
                      rows={3}
                      className="w-full resize-none rounded-xl bg-[var(--plip-field-bg)] p-2.5 text-[16px] sm:text-[13.5px] leading-relaxed text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] shadow-[var(--plip-field-shadow)] transition-[box-shadow,background-color] hover:bg-[var(--plip-field-hover-bg)] hover:shadow-[var(--plip-field-hover-shadow)] focus:bg-[var(--plip-field-elevated-focus-bg)] focus:shadow-[var(--plip-field-focus-shadow)] outline-none"
                      autoFocus
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setEditingThoughtId(null)}
                        data-variant="ghost"
                        data-size="sm"
                        className="plip-btn plip-press-control plip-nav-hit relative"
                      >
                        {translate("取消")}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !editingText.trim()}
                        onClick={() => handleSaveThoughtEdit(t.id)}
                        data-variant="primary"
                        data-size="sm"
                        className="plip-btn plip-press-control plip-nav-hit relative"
                      >
                        {translate("保存")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="mb-2 flex items-center justify-between text-[11px] text-[var(--plip-ink-muted)]">
                      <span className="flex items-center gap-2">
                        <Badge tone={t.isAi ? 'accent' : 'neutral'} size="md" pill className="select-none">
                          {t.isAi
                            ? <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                            : <Highlighter className="size-3.5 shrink-0" aria-hidden="true" />}
                          <span>{t.isAi ? translate("AI 伴读") : translate("想法")}</span>
                        </Badge>
                        <span className="font-mono tabular-nums">{formatDate(t.updatedAt, { dateStyle: "medium", timeStyle: "short" })}</span>
                      </span>
                      <div className="flex items-center gap-0.5 opacity-80 sm:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setEditingThoughtId(t.id);
                            setEditingText(t.content);
                          }}
                          aria-label={translate("编辑想法")}
                          className="plip-nav-hit relative flex size-7 sm:size-6 items-center justify-center rounded-lg hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDeleteThought(t.id)}
                          aria-label={translate("删除想法")}
                          className="plip-nav-hit relative flex size-7 sm:size-6 items-center justify-center rounded-lg hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <p className="select-text whitespace-pre-wrap text-[13.5px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">
                      {t.content}
                    </p>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Unified Modern Inline Composer (Zero Duplicate Footer Buttons) */}
      <div
        data-keyboard-composer="compact"
        className={`shrink-0 pt-2 pb-[max(1rem,var(--plip-safe-bottom))] ${
          isPage ? 'plip-page-gutter w-full' : 'px-4 sm:px-5'
        }`}
      >
        {error && <p role="alert" className="mb-2 text-xs text-[var(--plip-danger)]">{translate(error)}</p>}
        <div className="plip-eink-card rounded-xl bg-[var(--plip-field-bg)] shadow-[var(--plip-field-shadow)] transition-[box-shadow,background-color] hover:bg-[var(--plip-field-hover-bg)] hover:shadow-[var(--plip-field-hover-shadow)] focus-within:bg-[var(--plip-field-elevated-focus-bg)] focus-within:shadow-[var(--plip-field-focus-shadow)]">
          <textarea
            value={draft}
            aria-label={translate("写想法")}
            readOnly={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(event) => saveOnShortcut(event, handleAddThought)}
            rows={2}
            placeholder={translate("写下此刻的想法或感悟…")}
            className="min-h-[56px] sm:min-h-[76px] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-[16px] sm:text-[13.5px] leading-relaxed text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
            data-drawer-autofocus
          />
          <div className="flex items-center gap-2 px-3 pb-2.5 pt-1">
            {!isDraft && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const deleted = await commit(() => onDeleteAnnotation(annotation.id), '笔记删除失败，请重试。');
                  if (deleted) onClose();
                }}
                data-variant="ghost"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative text-[var(--plip-ink-muted)] enabled:hover:bg-[var(--plip-danger-soft)] enabled:hover:text-[var(--plip-danger)]"
              >
                <Trash2 className="h-3 w-3" />
                <span>{annotation.thoughts.length ? translate("删除笔记") : translate("删除划线")}</span>
              </button>
            )}

            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={handleAddThought}
                disabled={busy || !draft.trim()}
                title={translate("⌘↵ 保存")}
                data-variant="primary"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                <Send className="h-3 w-3" />
                <span>{busy ? translate("保存中…") : translate("保存想法")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ThoughtDrawer(props: ThoughtDrawerProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer label={translate("想法与划线")} width="sm:max-w-[460px]" onClose={busy ? undefined : props.onClose}>
      <DrawerHeader title={translate("想法与划线")} onClose={busy ? undefined : props.onClose} />
      <ThoughtEditorPanel {...props} onBusyChange={setBusy} variant="drawer" />
    </Drawer>
  );
}
