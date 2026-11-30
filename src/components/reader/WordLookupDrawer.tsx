import { translate } from '../../lib/i18n';
import { formatCharCount } from '../../lib/utils';
import { Drawer } from '../common/Drawer';
import { useEffect, useMemo, useState } from 'react';
import { BookOpen, ExternalLink, Loader2, Sparkles, Volume2, X } from '../icons/IconfontIcons';
import type { ChapterData } from '../../types/book';

interface WordLookupDrawerProps {
  word: string;
  allChapters: ChapterData[];
  onJump: (chapterIndex: number, blockIndex: number) => void;
  onAskAi: (word: string) => void;
  onClose: () => void;
}

interface DictMeaning {
  partOfSpeech: string;
  definitions: Array<{ definition: string; example?: string }>;
}

interface DictEntry {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: DictMeaning[];
}

export function WordLookupDrawer({
  word,
  allChapters,
  onJump,
  onAskAi,
  onClose,
}: WordLookupDrawerProps) {
  const cleanWord = word.trim();
  const isEnglish = /^[a-zA-Z\-']+$/.test(cleanWord);
  const [loading, setLoading] = useState(isEnglish);
  const [dictData, setDictData] = useState<DictEntry | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isEnglish) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cleanWord)}`)
      .then((res) => {
        if (!res.ok) throw new Error(translate("未查询到该英文词条"));
        return res.json();
      })
      .then((rows) => {
        if (!active || !Array.isArray(rows) || rows.length === 0) return;
        const first = rows[0];
        const audio = first.phonetics?.find((p: { audio?: string }) => p.audio)?.audio;
        setDictData({
          word: first.word,
          phonetic:
            first.phonetic || first.phonetics?.find((p: { text?: string }) => p.text)?.text,
          audioUrl: audio,
          meanings: (first.meanings ?? []).slice(0, 3),
        });
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [cleanWord, isEnglish]);

  const occurrences = useMemo(() => {
    if (!cleanWord) return [];
    const q = cleanWord.toLowerCase();
    const hits: Array<{ chapterIndex: number; chapterTitle: string; blockIndex: number; snippet: string }> = [];
    for (const ch of allChapters) {
      for (let i = 0; i < ch.blocks.length; i++) {
        const b = ch.blocks[i];
        if (!('text' in b)) continue;
        const idx = b.text.toLowerCase().indexOf(q);
        if (idx !== -1) {
          const s = Math.max(0, idx - 22);
          const e = Math.min(b.text.length, idx + cleanWord.length + 42);
          hits.push({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockIndex: i,
            snippet: (s > 0 ? '…' : '') + b.text.slice(s, e) + (e < b.text.length ? '…' : ''),
          });
          if (hits.length >= 8) return hits;
        }
      }
    }
    return hits;
  }, [allChapters, cleanWord]);

  return (
    <Drawer label={translate("全书查词")} width="sm:max-w-md" onClose={onClose}>
      <div className="flex items-center justify-between gap-2 px-4 sm:px-5 pt-3 pb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <BookOpen className="h-4 w-4 text-[var(--plip-accent)] shrink-0" />
          <h3 className="truncate text-[15px] font-bold tracking-tight">{cleanWord}</h3>
          {dictData?.phonetic && (
            <span className="text-xs text-[var(--plip-ink-muted)] font-mono shrink-0">
              {dictData.phonetic}
            </span>
          )}
          {dictData?.audioUrl && (
            <button
              onClick={() => new Audio(dictData.audioUrl!).play().catch(() => {})}
              aria-label={translate("播放发音")}
              className="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-full text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] cursor-pointer"
            >
              <Volume2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <button
          onClick={onClose}
          aria-label={translate("关闭查词")}
          className="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] transition cursor-pointer plip-close-button"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-2 space-y-3.5 text-xs">
        {/* English Online Dictionary or Crisp CJK Overview */}
        {isEnglish ? (
          loading ? (
            <div className="flex items-center justify-center gap-2 py-6 text-[var(--plip-ink-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{translate("正在查询释义…")}</span>
            </div>
          ) : dictData ? (
            <div className="space-y-2.5">
              {dictData.meanings.map((m, i) => (
                <div key={i} className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3 space-y-1.5">
                  <span className="inline-block rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                    {m.partOfSpeech}
                  </span>
                  {m.definitions.slice(0, 2).map((d, j) => (
                    <div key={j} className="space-y-0.5">
                      <p className="leading-relaxed text-[var(--plip-ink)]">
                        {j + 1}. {d.definition}
                      </p>
                      {d.example && (
                        <p className="italic text-[11px] text-[var(--plip-ink-muted)]">
                          “{d.example}”
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3 text-[var(--plip-ink-muted)]">
              {error || translate("暂无离线英文词条，可使用下方「AI 深度释义」结合语境解析。")}
            </div>
          )
        ) : (
          <div className="flex items-center justify-between rounded-xl bg-[var(--plip-surface-muted)]/70 px-3.5 py-2.5 text-[11.5px] text-[var(--plip-ink-soft)]">
            <span>{translate("全书出现 {count} 处", { count: occurrences.length })}</span>
            <span className="text-[var(--plip-ink-muted)]">{formatCharCount(cleanWord.length)}</span>
          </div>
        )}

        {/* In-book occurrences */}
        {occurrences.length > 0 && (
          <div className="space-y-1.5">
            <div className="px-0.5 text-[11px] font-semibold text-[var(--plip-ink-muted)]">
              {translate("全书上下文")}
            </div>
            <div className="divide-y divide-[var(--plip-border)] overflow-hidden rounded-xl bg-[var(--plip-surface)]">
              {occurrences.map((occ, idx) => (
                <button
                  key={idx}
                  onClick={() => {
                    onJump(occ.chapterIndex, occ.blockIndex);
                    onClose();
                  }}
                  className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left hover:bg-[var(--plip-surface-hover)] transition cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-[var(--plip-accent)] truncate">
                      {occ.chapterTitle}
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                      {occ.snippet}
                    </p>
                  </div>
                  <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-[var(--plip-ink-muted)]" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="px-4 sm:px-5 pb-4 pt-2.5">
        <button
          onClick={() => {
            onClose();
            onAskAi(cleanWord);
          }}
          className="flex h-9.5 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--plip-accent)] text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] active:scale-[0.99] transition cursor-pointer"
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>{translate("AI 深度释义")}</span>
        </button>
      </div>
    </Drawer>
  );
}
