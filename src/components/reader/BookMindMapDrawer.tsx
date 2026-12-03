import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { translate } from '../../lib/i18n';
import { useMemo, useState } from 'react';
import { BookCover } from '../common/BookCover';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { ChevronDown, ChevronRight, Download, GitBranch } from '../icons/IconfontIcons';
import { saveNativeTextFile } from '../../lib/native/tauriBridge';
import { downloadTextFile, formatCharCount } from '../../lib/utils';
import type { BookMeta, ChapterData } from '../../types/book';

interface BookMindMapProps {
  book: BookMeta;
  chapters: ChapterData[];
  currentChapterIndex?: number;
  onJumpChapter: (chapterIndex: number) => void;
  onToast: (msg: string) => void;
}

const STOP = new Set([
  '我们', '他们', '自己', '什么', '没有', '不是', '就是', '这个', '那个', '因为', '所以', '如果',
  '虽然', '已经', '可以', '应该', '可能', '时候', '地方', '这样', '现在', '以后', '还是', '或者',
]);

function extractChapterOutline(chapter: ChapterData) {
  const subheadings: string[] = [];
  const paragraphs: string[] = [];
  let charCount = 0;

  for (const block of chapter.blocks) {
    if (!('text' in block)) continue;
    const content = block.text.trim();
    charCount += content.length;
    if (block.type === 'heading' && block.level >= 2 && content && subheadings.length < 6) {
      subheadings.push(content);
    }
    if (block.type !== 'heading' && content) paragraphs.push(content);
  }

  const excerptText = paragraphs.find((p) => p.length >= 26) ?? paragraphs[0] ?? '';
  const excerpt = excerptText.slice(0, 120) + (excerptText.length > 120 ? '…' : '');
  const counts = new Map<string, number>();
  for (const paragraph of paragraphs) {
    for (const sequence of paragraph.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      for (let index = 0; index < sequence.length - 1; index++) {
        const pair = sequence.slice(index, index + 2);
        if (!STOP.has(pair)) counts.set(pair, (counts.get(pair) ?? 0) + 1);
      }
    }
  }
  const keywords = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([word]) => word);

  return {
    chapterIndex: chapter.index,
    title: chapter.title,
    excerpt,
    subheadings,
    keywords,
    charCount,
  };
}

export function BookMindMapContent({
  book,
  chapters,
  currentChapterIndex,
  onJumpChapter,
  onToast,
  showBookSummary = false,
}: BookMindMapProps & { showBookSummary?: boolean }) {
  const nodes = useMemo(() => chapters.map(extractChapterOutline), [chapters]);
  const [expanded, setExpanded] = useState(() => new Set([currentChapterIndex ?? nodes[0]?.chapterIndex]));
  const [exporting, setExporting] = useState(false);
  const itemCount = translate("{count} 章", { count: nodes.length });
  const stats = formatCharCount(nodes.reduce((total, node) => total + node.charCount, 0));

  const toggleNode = (index: number) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const exportMarkdown = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const lines = [
        translate("# 《{title}》全书导图", { title: book.title }),
        '',
        translate("- 作者：{author}", { author: formatBookAuthor(book.author) }),
        `- ${itemCount} · ${stats}`,
        '',
      ];
      for (const node of nodes) {
        lines.push(`## ${node.title}`);
        if (node.keywords.length) lines.push(translate("- 关键词：{value1}", { value1: node.keywords.join(' / ') }));
        if (node.excerpt) lines.push(translate("- 正文节选：{excerpt}", { excerpt: node.excerpt }));
        for (const heading of node.subheadings) lines.push(`  - ${heading}`);
        lines.push('');
      }
      const filename = translate("{value1}-思维导图大纲.md", { value1: book.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 64) });
      const markdown = lines.join('\n');
      const result = await saveNativeTextFile(filename, markdown, ['md']);
      if (result === 'cancelled') return;
      if (result === 'unavailable') downloadTextFile(filename, markdown, 'text/markdown;charset=utf-8');
      onToast(translate("已导出 Markdown 大纲"));
    } catch {
      onToast(translate("导出 Markdown 失败"));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 sm:px-5">
      {showBookSummary && (
        <div className="flex items-center gap-3.5 rounded-xl bg-[var(--plip-surface-muted)] p-3.5">
          <BookCover book={book} size="sm" className="shrink-0" />
          <div className="min-w-0">
            <h3 title={book.title} className="line-clamp-2 text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">
              {book.title}
            </h3>
            <p className="mt-1 truncate text-xs text-[var(--plip-ink-soft)]" title={formatBookAuthor(book.author)}>
              {formatBookAuthor(book.author)} · {book.format.toUpperCase()}
            </p>
            <p className="mt-1 text-xs text-[var(--plip-ink-soft)]">{itemCount} · {stats}</p>
          </div>
        </div>
      )}

      {nodes.length === 0 ? (
        <p className="mt-4 text-sm text-[var(--plip-ink-soft)]">{translate("暂无可显示的章节")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">{translate("章节")}</h4>
            <div className="flex items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => setExpanded(new Set(nodes.map((node) => node.chapterIndex)))}
                disabled={expanded.size === nodes.length}
                className="rounded-lg px-2.5 py-2 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-45 cursor-pointer"
              >
                {translate("展开全部")}
              </button>
              <button
                type="button"
                onClick={() => setExpanded(new Set())}
                disabled={expanded.size === 0}
                className="rounded-lg px-2.5 py-2 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-45 cursor-pointer"
              >
                {translate("折叠全部")}
              </button>
              <button
                type="button"
                onClick={exportMarkdown}
                disabled={exporting}
                className="flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-2 font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-45 cursor-pointer"
              >
                <Download className="size-3.5 shrink-0" />
                {translate("导出 MD")}
              </button>
            </div>
          </div>

          <ol className="space-y-2 border-l border-[var(--plip-border-strong)] pl-3">
            {nodes.map((node) => {
              const open = expanded.has(node.chapterIndex);
              const current = node.chapterIndex === currentChapterIndex;
              const Chevron = open ? ChevronDown : ChevronRight;
              const contentId = `book-outline-${book.id}-${node.chapterIndex}`;
              return (
                <li
                  key={node.chapterIndex}
                  className={`relative rounded-xl before:absolute before:-left-3 before:top-5 before:w-3 before:border-t before:border-[var(--plip-border-strong)] ${
                    current ? 'bg-[var(--plip-accent-soft)]' : ''
                  }`}
                >
                  <div className="flex min-h-11 items-center gap-1.5 px-2.5">
                    <button
                      type="button"
                      onClick={() => toggleNode(node.chapterIndex)}
                      aria-expanded={open}
                      aria-controls={contentId}
                      className="flex min-w-0 flex-1 items-center gap-1.5 py-2 text-left text-xs font-semibold cursor-pointer"
                    >
                      <Chevron className="size-3.5 shrink-0 text-[var(--plip-accent)]" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{node.title}</span>
                      {current && <span className="shrink-0 rounded bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--plip-accent)]">{translate("在读")}</span>}
                    </button>
                    <button
                      type="button"
                      aria-label={translate("跳转至{title}", { title: node.title })}
                      onClick={() => onJumpChapter(node.chapterIndex)}
                      className="shrink-0 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] cursor-pointer"
                    >
                      {translate("跳转")}
                    </button>
                  </div>
                  {open && (
                    <div id={contentId} className="space-y-2 border-t border-[var(--plip-border)] px-3.5 py-3 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                      {node.keywords.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {node.keywords.map((word) => (
                            <span key={word} className="rounded bg-[var(--plip-surface-muted)] px-1.5 py-0.5">{word}</span>
                          ))}
                        </div>
                      )}
                      {node.excerpt && <p className="[overflow-wrap:anywhere]">{node.excerpt}</p>}
                      {node.subheadings.length > 0 && (
                        <ul className="list-disc space-y-1 pl-4 text-[var(--plip-ink)]">
                          {node.subheadings.map((heading, index) => (
                            <li key={index} className="[overflow-wrap:anywhere]">{heading}</li>
                          ))}
                        </ul>
                      )}
                      {!node.excerpt && !node.subheadings.length && <p>{translate("暂无正文节选")}</p>}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </div>
  );
}

export function BookMindMapDrawer({
  onClose, onJumpChapter, ...props
}: BookMindMapProps & { onClose: () => void }) {
  return (
    <Drawer label={translate("全书导图")} width="sm:max-w-xl" onClose={onClose}>
      <DrawerHeader title={translate("全书导图")} onClose={onClose} icon={<GitBranch className="size-4 shrink-0 text-[var(--plip-accent)]" />} />
      <BookMindMapContent
        {...props}
        showBookSummary
        onJumpChapter={(index) => {
          onJumpChapter(index);
          onClose();
        }}
      />
    </Drawer>
  );
}
