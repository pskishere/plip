import { z } from 'zod';
import { translate } from '../../lib/i18n';
import { uid } from '../../lib/utils';
import type { AgentToolContribution } from '../../core/plugins/agentTools';
import type { Annotation, BookMeta, ChapterData } from '../../types/book';

export interface NotesAgentToolHost<TTool> {
  readonly visibleBooks: readonly BookMeta[];
  readonly visibleNotes: Annotation[];
  readonly resolveBook: (bookIdOrQuery?: string) => BookMeta | undefined;
  readonly getBookChapter: (bookId: string, chapterIndex: number) => Promise<ChapterData | undefined>;
  readonly saveAnnotation: (annotation: Annotation) => Promise<void>;
  readonly onAnnotationsMutated: () => Promise<void>;
  readonly recordAction: (summary: string) => void;
  readonly createTool: <T extends z.ZodType>(
    fn: (args: z.infer<T>) => Promise<string>,
    spec: { name: string; description: string; schema: T },
  ) => TTool;
}

/**
 * Notes plugin contributions registered into the AI Agent via `composeAgentTools`.
 * Both tools are `public-only` so private books never expose notes or accept AI writes.
 */
export function createNotesAgentToolContributions<TTool>(): ReadonlyArray<
  AgentToolContribution<NotesAgentToolHost<TTool>, TTool>
> {
  return [
    {
      name: 'search_my_notes',
      label: '检索我的划线与想法',
      privacy: 'public-only',
      create: (host) =>
        host.createTool(
          async ({ query, book_id }) => {
            const q = (query || '').trim().toLowerCase();
            const book = book_id ? host.resolveBook(book_id) : undefined;
            if (book_id && !book) return JSON.stringify({ error: translate('未找到书籍') });
            const matched = host.visibleNotes
              .filter((a) => !book || a.bookId === book.id)
              .filter(
                (a) =>
                  !q ||
                  a.quote.toLowerCase().includes(q) ||
                  a.thoughts.some((t) => t.content.toLowerCase().includes(q)),
              )
              .sort((a, b) => b.updatedAt - a.updatedAt);
            const bookTitleMap = new Map(host.visibleBooks.map((b) => [b.id, b.title]));
            return JSON.stringify({
              _summary: translate('检索到 {length} 条历史笔记', { length: matched.length }),
              total: matched.length,
              notes: matched.slice(0, 10).map((a) => ({
                book_title: bookTitleMap.get(a.bookId) ?? translate('未知书籍'),
                chapter_title: a.chapterTitle,
                quote: a.quote,
                thoughts: a.thoughts.map((t) => t.content),
              })),
            });
          },
          {
            name: 'search_my_notes',
            description: translate('搜索用户历史记录的划线、读书想法和灵感。'),
            schema: z.object({
              query: z.string().optional().describe(translate('可选关键词，为空则返回最新笔记')),
              book_id: z.string().optional().describe(translate('可选书籍 ID')),
            }),
          },
        ),
    },
    {
      name: 'create_reading_note',
      label: '写入本地读书笔记',
      privacy: 'public-only',
      create: (host) =>
        host.createTool(
          async ({ book_id, chapter_index, block_index, quote, note }) => {
            const book = host.resolveBook(book_id);
            if (!book) {
              return JSON.stringify({ _summary: translate('未找到书籍'), saved: false });
            }
            const chapter = await host.getBookChapter(book.id, chapter_index);
            const cleanQuote = quote.trim().slice(0, 260);
            const containsQuote = (block: NonNullable<typeof chapter>['blocks'][number]) =>
              'text' in block && block.text.includes(cleanQuote);
            const hinted = block_index === undefined ? undefined : chapter?.blocks[block_index];
            const bIdx =
              hinted && containsQuote(hinted)
                ? block_index!
                : chapter?.blocks.findIndex(containsQuote) ?? -1;
            const block = chapter?.blocks[bIdx];
            if (!chapter || !block || !('text' in block) || !cleanQuote) {
              return JSON.stringify({
                saved: false,
                error: translate('请先查阅该章节，并提供原文中实际出现的摘录。'),
              });
            }
            const startOffset = block.text.indexOf(cleanQuote);
            const cleanNote = note.trim();
            const now = Date.now();
            const chTitle = chapter.title;
            const anno: Annotation = {
              id: uid('anno'),
              bookId: book.id,
              chapterIndex: chapter.index,
              chapterTitle: chTitle,
              blockIndex: bIdx,
              startOffset,
              endOffset: startOffset + cleanQuote.length,
              quote: cleanQuote,
              style: 'wavy',
              color: 'purple',
              thoughts: [
                { id: uid('th'), content: cleanNote, createdAt: now, updatedAt: now, isAi: true },
              ],
              createdAt: now,
              updatedAt: now,
            };
            await host.saveAnnotation(anno);
            host.visibleNotes.push(anno);
            await host.onAnnotationsMutated();
            host.recordAction(
              translate('已写入《{title}》笔记（{chTitle}）', { title: book.title, chTitle }),
            );
            return JSON.stringify({
              _summary: translate('已写入《{title}》笔记', { title: book.title }),
              saved: true,
              book_title: book.title,
              chapter_title: chTitle,
            });
          },
          {
            name: 'create_reading_note',
            description: translate('在指定书籍章节中保存一条划线与 AI/读书笔记到 SQLite 本地数据库。'),
            schema: z.object({
              book_id: z.string().optional().describe(translate('目标书籍 ID 或书名')),
              chapter_index: z.number().int().min(0).describe(translate('0-based 章节索引')),
              block_index: z.number().int().min(0).optional().describe(translate('段落索引')),
              quote: z.string().min(2).describe(translate('摘录的原著句子')),
              note: z.string().min(2).describe(translate('总结、批注或学习感悟内容')),
            }),
          },
        ),
    },
  ];
}
