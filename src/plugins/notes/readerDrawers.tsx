import type { ReaderDrawerContribution, ReaderDrawerSession } from '../../components/reader/readerDrawerSlot';
import { translate } from '../../lib/i18n';
import { saveNativeTextFile } from '../../lib/native/tauriBridge';
import { formatNotesAsMarkdown } from '../../lib/storage/db';
import { downloadTextFile } from '../../lib/utils';
import { ReaderNotesDrawer } from './components/ReaderNotesDrawer';
import { ThoughtDrawer } from './components/ThoughtDrawer';

async function exportNotesMarkdown(session: ReaderDrawerSession): Promise<void> {
  const { book, annotations, bookmarks } = session;
  const md = formatNotesAsMarkdown(book, annotations, bookmarks);
  const fileName = translate('{title}-读书笔记.md', { title: book.title });
  const result = await saveNativeTextFile(fileName, md, ['md']);
  if (result === 'cancelled') return;
  if (result === 'unavailable') downloadTextFile(fileName, md, 'text/markdown;charset=utf-8');
  session.toast(translate('已导出 Markdown 读书笔记'));
}

async function copyNotesMarkdown(session: ReaderDrawerSession): Promise<boolean> {
  const md = formatNotesAsMarkdown(session.book, session.annotations, session.bookmarks);
  try {
    await navigator.clipboard.writeText(md);
    session.toast(translate('已复制全部 Markdown 笔记'));
    return true;
  } catch {
    session.toast(translate('复制失败'));
    return false;
  }
}

/** `reader.drawer` contributions of the Notes plugin (loaded lazily by the reader). */
export const notesReaderDrawers: ReadonlyArray<ReaderDrawerContribution> = [
  {
    id: 'notes.panel',
    layer: 'panel',
    render: (session) => {
      if (!session.notesEnabled || session.activePanel !== 'notes') return null;
      return (
        <ReaderNotesDrawer
          book={session.book}
          annotations={session.annotations}
          onClose={session.closePanel}
          onJumpToAnnotation={session.jumpToAnnotation}
          onOpenThoughtDrawer={session.openThought}
          onDeleteAnnotation={(id) => void session.deleteAnnotation(id)
            .catch(() => session.toast(translate('笔记删除失败，请重试。')))}
          onExportMarkdown={() => void exportNotesMarkdown(session)}
          onCopyMarkdown={() => copyNotesMarkdown(session)}
        />
      );
    },
  },
  {
    id: 'notes.thought',
    layer: 'overlay',
    render: (session) => {
      const annotation = session.thoughtAnnotation;
      if (!session.notesEnabled || !annotation) return null;
      return (
        <ThoughtDrawer
          key={annotation.id}
          annotation={annotation}
          isDraft={session.thoughtIsDraft}
          onClose={session.closeThought}
          onUpdateAnnotation={session.updateThoughtAnnotation}
          onDeleteAnnotation={session.deleteAnnotation}
          onAskAiAboutQuote={session.askAiAboutQuote}
        />
      );
    },
  },
];
