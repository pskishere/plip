import { useCallback, useMemo } from 'react';
import type { BookMeta } from '../types/book';
import {
  formatNotesAsMarkdown,
  getAnnotationsForBook,
  getBookmarksForBook,
} from '../lib/storage/db';
import { translate, type Locale } from '../lib/i18n';
import { saveNativeTextFile } from '../lib/native/tauriBridge';
import { isNativeMobileApp, mobileNativeShare } from '../lib/native/mobileNative';
import { triggerHaptic } from '../lib/native/haptics';
import { downloadTextFile } from '../lib/utils';
import { resolvePluginDisplayName } from '../core/plugins/sourceProtocol';
import type { ExternalPluginSummary } from '../lib/native/externalPluginBridge';

export function useNoteExport({
  externalPlugins,
  locale,
  showToast,
}: {
  externalPlugins: readonly ExternalPluginSummary[];
  locale: Locale;
  showToast: (message: string) => void;
}) {
  const noteExportTargets = useMemo(() => {
    if (import.meta.env.MODE === 'app-store') return [];
    return externalPlugins
      .filter((plugin) => !plugin.isFeature && plugin.hasExportTarget)
      .map((plugin) => ({
        id: plugin.id,
        name: resolvePluginDisplayName(plugin, locale),
      }));
  }, [externalPlugins, locale]);

  const handleExportBookNotesToPlugin = useCallback(
    async (pluginId: string, book: BookMeta) => {
      if (import.meta.env.MODE === 'app-store') return;
      if (book.isPrivate) {
        showToast(translate('私密书籍不支持导出到外部插件。'));
        return;
      }
      const targetName =
        noteExportTargets.find((target) => target.id === pluginId)?.name ?? pluginId;
      try {
        const [{ getNativePluginRuntime }, annos, bms] = await Promise.all([
          import('../lib/native/pluginHost'),
          getAnnotationsForBook(book.id),
          getBookmarksForBook(book.id),
        ]);
        const markdown = formatNotesAsMarkdown(book, annos, bms);
        const result = await getNativePluginRuntime().exportNotes(pluginId, {
          book: {
            id: book.id,
            title: book.title,
            ...(book.author ? { author: book.author } : {}),
            ...(book.format ? { format: book.format } : {}),
          },
          annotations: annos.map((anno) => ({
            id: anno.id,
            quote: anno.quote,
            ...(anno.chapterTitle ? { chapterTitle: anno.chapterTitle } : {}),
            color: anno.color,
            thoughts: anno.thoughts.map((thought) => ({
              id: thought.id,
              content: thought.content,
              ...(thought.isAi ? { isAi: true } : {}),
              createdAt: thought.createdAt,
            })),
            createdAt: anno.createdAt,
            updatedAt: anno.updatedAt,
          })),
          bookmarks: bms.map((bm) => ({
            id: bm.id,
            ...(bm.chapterTitle ? { chapterTitle: bm.chapterTitle } : {}),
            ...(bm.excerpt ? { excerpt: bm.excerpt } : {}),
            createdAt: bm.createdAt,
          })),
          markdown,
        });
        if (result.ok) {
          showToast(result.message || translate('已导出到「{name}」', { name: targetName }));
        } else if (result.errorCode === 'auth_required') {
          showToast(translate('「{name}」需要先在插件设置中完成配置或登录。', { name: targetName }));
        } else {
          showToast(result.message || translate('导出到「{name}」失败', { name: targetName }));
        }
      } catch {
        showToast(translate('导出到「{name}」失败', { name: targetName }));
      }
    },
    [noteExportTargets, showToast],
  );

  const handleExportBookNotes = useCallback(
    async (book: BookMeta) => {
      const [annos, bms] = await Promise.all([
        getAnnotationsForBook(book.id),
        getBookmarksForBook(book.id),
      ]);
      const md = formatNotesAsMarkdown(book, annos, bms);
      const fileName = translate('{title}-读书笔记.md', { title: book.title });
      if (isNativeMobileApp()) {
        const shared = await mobileNativeShare({
          title: book.title,
          text: md,
          fileName,
        });
        if (shared) {
          triggerHaptic('success');
          return;
        }
      }
      const result = await saveNativeTextFile(fileName, md, ['md']);
      if (result === 'cancelled') return;
      if (result === 'unavailable') {
        downloadTextFile(fileName, md, 'text/markdown;charset=utf-8');
      }
      showToast(translate('已导出笔记（{length} 条）', { length: annos.length }));
    },
    [showToast],
  );

  return {
    noteExportTargets,
    handleExportBookNotesToPlugin,
    handleExportBookNotes,
  };
}
