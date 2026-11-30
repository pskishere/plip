import { formatDate, localizeLabel, translate, type Message } from '../../lib/i18n';
import { Drawer } from '../common/Drawer';
import { useRef, useState, type KeyboardEvent } from 'react';
import { Pencil, Send, Sparkles, Trash2, X } from '../icons/IconfontIcons';
import type { Annotation } from '../../types/book';
import { uid } from '../../lib/utils';
import { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES } from './SelectionToolbar';

interface ThoughtDrawerProps {
  annotation: Annotation;
  isDraft?: boolean;
  onClose: () => void;
  onUpdateAnnotation: (updated: Annotation) => Promise<void>;
  onDeleteAnnotation: (id: string) => Promise<void>;
  onAskAiAboutQuote: (quote: string, blockIndex: number) => void;
}

export function ThoughtDrawer({
  annotation,
  isDraft = false,
  onClose,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onAskAiAboutQuote,
}: ThoughtDrawerProps) {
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

  return (
    <Drawer label={translate("想法与划线")} width="sm:max-w-[460px]" onClose={busy ? undefined : onClose}>
      {/* Clean Unified Header */}
      <div className="flex items-center justify-between gap-2 px-4 sm:px-5 pt-3 pb-2.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <h3 className="text-[15px] font-bold tracking-tight text-[var(--plip-ink)]">
            {translate("想法与划线")}
          </h3>
          {annotation.thoughts.length > 0 && (
            <span className="text-xs font-medium text-[var(--plip-ink-muted)] tabular-nums">
              {translate("{length} 条", { length: annotation.thoughts.length })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            disabled={busy}
            onClick={() => {
              onClose();
              onAskAiAboutQuote(annotation.quote, annotation.blockIndex);
            }}
            className="flex h-7.5 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] transition cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{translate("AI 解读")}</span>
          </button>
          <button
            disabled={busy}
            onClick={onClose}
            aria-label={translate("关闭想法抽屉")}
            className="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] transition cursor-pointer plip-close-button"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-2 space-y-3.5">
        {/* Selected passage and highlight controls */}
        <div className="rounded-2xl bg-[var(--plip-surface-muted)]/65 p-3.5 sm:p-4">
          <p className="plip-font-serif whitespace-pre-wrap text-[14.5px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">
            {annotation.quote}
          </p>
          <p className="mt-1.5 truncate text-[11px] text-[var(--plip-ink-muted)]">
            {annotation.chapterTitle}
          </p>

          {/* Hairline Style & Color Bar */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--plip-border)]/80 pt-2.5">
            <div className="inline-flex items-center rounded-lg bg-[var(--plip-surface)]/80 p-0.5 ">
              {HIGHLIGHT_STYLES.map((st) => (
                <button
                  key={st.id}
                  disabled={busy}
                  aria-pressed={mark.style === st.id}
                  onClick={() => handleChangeMark({ style: st.id, color: mark.color })}
                  className={`rounded-md px-2 py-0.5 text-[11px] transition cursor-pointer ${
                    mark.style === st.id
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-semibold'
                      : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  {localizeLabel(st.label)}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              {HIGHLIGHT_COLORS.map((c) => {
                const active = mark.color === c.id;
                return (
                  <button
                    key={c.id}
                    aria-label={localizeLabel(c.label)}
                    aria-pressed={active}
                    disabled={busy}
                    onClick={() => handleChangeMark({ style: mark.style, color: c.id })}
                    className="h-4 w-4 rounded-full transition-transform hover:scale-110 cursor-pointer"
                    style={{
                      backgroundColor: c.hex,
                      boxShadow: active
                        ? `0 0 0 2px var(--plip-surface), 0 0 0 3.5px ${c.hex}`
                        : undefined,
                    }}
                  />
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
                className="group rounded-xl bg-[var(--plip-surface)] p-3.5"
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
                      className="w-full resize-none rounded-xl bg-[var(--plip-surface-muted)]/50 p-2.5 text-[13.5px] leading-relaxed outline-none"
                      autoFocus
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        disabled={busy}
                        onClick={() => setEditingThoughtId(null)}
                        className="rounded-lg px-3 py-1 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                      >
                        {translate("取消")}
                      </button>
                      <button
                        disabled={busy || !editingText.trim()}
                        onClick={() => handleSaveThoughtEdit(t.id)}
                        className="rounded-lg bg-[var(--plip-accent)] px-3.5 py-1 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                      >
                        {translate("保存")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--plip-ink-muted)]">
                      <span className="flex items-center gap-1.5">
                        {t.isAi && (
                          <span className="rounded-md bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                            {translate("AI 伴读")}
                          </span>
                        )}
                        <span>{formatDate(t.updatedAt, { dateStyle: "medium", timeStyle: "short" })}</span>
                      </span>
                      <div className="flex items-center gap-0.5 opacity-80 sm:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                        <button
                          disabled={busy}
                          onClick={() => {
                            setEditingThoughtId(t.id);
                            setEditingText(t.content);
                          }}
                          aria-label={translate("编辑想法")}
                          className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => handleDeleteThought(t.id)}
                          aria-label={translate("删除想法")}
                          className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-red-500/10 hover:text-red-500 cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">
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
      <div className="px-4 sm:px-5 pb-4 pt-2">
        {error && <p role="alert" className="mb-2 text-xs text-red-500">{translate(error)}</p>}
        <div className="rounded-2xl bg-[var(--plip-surface-muted)]/55 focus-within:outline-2 focus-within:outline-[var(--plip-accent)] focus-within:bg-[var(--plip-surface)] transition">
          <textarea
            value={draft}
            aria-label={translate("写想法")}
            readOnly={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(event) => saveOnShortcut(event, handleAddThought)}
            rows={3}
            placeholder={translate("写下此刻的想法或感悟…")}
            className="w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-[13.5px] leading-relaxed outline-none placeholder:text-[var(--plip-ink-muted)]"
            data-drawer-autofocus
          />
          <div className="flex items-center gap-2 px-3 pb-2.5 pt-1">
            {!isDraft && (
              <button
                disabled={busy}
                onClick={async () => {
                  const deleted = await commit(() => onDeleteAnnotation(annotation.id), '笔记删除失败，请重试。');
                  if (deleted) onClose();
                }}
                className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--plip-ink-muted)] hover:bg-red-500/10 hover:text-red-500 transition cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                <span>{annotation.thoughts.length ? translate("删除笔记") : translate("删除划线")}</span>
              </button>
            )}

            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={handleAddThought}
                disabled={busy || !draft.trim()}
                title={translate("⌘↵ 保存")}
                className="flex h-7.5 items-center gap-1.5 rounded-xl bg-[var(--plip-accent)] px-3.5 text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-40 transition cursor-pointer"
              >
                <Send className="h-3 w-3" />
                <span>{busy ? translate("保存中…") : translate("保存想法")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </Drawer>
  );
}
