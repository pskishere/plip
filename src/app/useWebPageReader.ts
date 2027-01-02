import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { BookMeta, ChapterData, ParsedBookResult, ReaderDestination } from '../types/book';
import {
  getAllChaptersForBook,
  replaceBookChapters,
  saveBookWithChapters,
  updateBookMeta,
} from '../lib/storage/db';
import { translate } from '../lib/i18n';
import { isTauriApp } from '../lib/native/runtimeEnv';
import { createEphemeralBookId, isEphemeralBookId } from '../lib/books/ephemeralBook';
import type { WebParseOptions } from '../lib/web/webPageExtractor';
import type { AgentWebArticleImportHandler } from '../lib/native/agentSourcePlugins';
import { isYoutubeUrl } from '../lib/media/youtube/mediaSourceHost';
import type { PendingBookImport } from '../lib/media/shelfMediaSourceHost';
import type { usePluginMediaCollectionUpsert } from '../hooks/usePluginMediaCollectionUpsert';
import { plipHostEvents } from '../core/plugins/hostEvents';
import { pendingBookImport } from '../appRoutes';
import { loadReaderView, type ActiveReader } from './readerPrefetch';

export function useWebPageReader({
  activeReader,
  activeReaderRef,
  booksRef,
  readerParkedRef,
  readerOpenSeqRef,
  readerLaunchOriginRef,
  leaveReaderRef,
  importBusyRef,
  setEphemeralBook,
  setReaderParked,
  setActiveReader,
  setBooks,
  setBookAssetRevisions,
  setPendingImports,
  setImporting,
  setAgentDrawerOpen,
  updatePendingImport,
  removePendingImports,
  savePendingBook,
  prepareTranscript,
  upsertPluginMediaCollection,
  refreshLibrary,
  openBook,
  showToast,
}: {
  activeReader: ActiveReader | null;
  activeReaderRef: MutableRefObject<ActiveReader | null>;
  booksRef: MutableRefObject<BookMeta[]>;
  readerParkedRef: MutableRefObject<boolean>;
  readerOpenSeqRef: MutableRefObject<number>;
  readerLaunchOriginRef: MutableRefObject<unknown>;
  leaveReaderRef: MutableRefObject<() => void>;
  importBusyRef: MutableRefObject<boolean>;
  setEphemeralBook: Dispatch<SetStateAction<BookMeta | null>>;
  setReaderParked: Dispatch<SetStateAction<boolean>>;
  setActiveReader: Dispatch<SetStateAction<ActiveReader | null>>;
  setBooks: Dispatch<SetStateAction<BookMeta[]>>;
  setBookAssetRevisions: Dispatch<SetStateAction<ReadonlyMap<string, number>>>;
  setPendingImports: Dispatch<SetStateAction<PendingBookImport[]>>;
  setImporting: Dispatch<SetStateAction<boolean>>;
  setAgentDrawerOpen: Dispatch<SetStateAction<boolean>>;
  updatePendingImport: (id: string, patch: Partial<PendingBookImport>) => void;
  removePendingImports: (ids: readonly string[]) => void;
  savePendingBook: (id: string, parsed: ParsedBookResult, file?: File, inboxId?: string) => Promise<void>;
  prepareTranscript: (importId: string, videoId: string, bookId: string, bookTitle?: string) => Promise<void>;
  upsertPluginMediaCollection: ReturnType<typeof usePluginMediaCollectionUpsert>;
  refreshLibrary: () => Promise<void>;
  openBook: (
    book: BookMeta,
    destination?: ReaderDestination,
    options?: { skipVideoPrecheck?: boolean },
  ) => Promise<boolean>;
  showToast: (message: string) => void;
}) {
  const openWebPageUrl = useCallback(
    async (rawUrl: string, force = false, options?: WebParseOptions) => {
      try {
        const currentBook =
          activeReader && !isEphemeralBookId(activeReader.bookId)
            ? booksRef.current.find((b) => b.id === activeReader.bookId)
            : undefined;

        // Persisted bookshelf web book: re-parse in place instead of replacing with an ephemeral book!
        // Never overwrite timed subtitle chapters of a video book with scraped webpage HTML.
        if (currentBook && currentBook.format === 'video') {
          return false;
        }
        if (currentBook && currentBook.sourceUrl) {
          const { reparseWebPageForExistingBook } = await import('../lib/web/webPageExtractor');
          const reparsed = await reparseWebPageForExistingBook(currentBook, rawUrl, {
            ...options,
            force,
          });
          if (options?.selectionOnly && !reparsed.extracted.hasSelection) {
            showToast(translate('当前页面没有选中文本，请在原网页中先划选内容'));
            return false;
          }
          if (reparsed.extracted.blocks.length === 0) {
            showToast(translate('读取网页失败，请检查链接或稍后重试'));
            return false;
          }
          const saved = await replaceBookChapters(currentBook.id, reparsed.chapters);
          await updateBookMeta(currentBook.id, {
            ...reparsed.metaPatch,
            progress: {
              chapterIndex: 0,
              blockIndex: 0,
              scrollRatio: 0,
              pageIndex: null,
              percent: 0,
            },
          });
          await refreshLibrary();
          setBookAssetRevisions((prev) => {
            const next = new Map(prev);
            next.set(currentBook.id, (prev.get(currentBook.id) ?? 0) + 1);
            return next;
          });
          setActiveReader((prev) => {
            if (!prev || prev.bookId !== currentBook.id) return prev;
            return {
              ...prev,
              chapterIndex: 0,
              blockIndex: 0,
              initialData: {
                ...prev.initialData,
                chapters: saved.chapters,
                loadedChapterIndices: saved.chapters.map((_, idx) => idx),
                chaptersFullyLoaded: true,
              },
            };
          });
          return true;
        }

        // Pending web import opened in 原网页 first: extract from live DOM, persist to shelf,
        // and either switch seamlessly into Reader mode or return to the bookshelf.
        const pendingImport = activeReader?.initialData.pendingWebImport;
        const stagingBookId = activeReader?.bookId;
        if (pendingImport?.saveToShelf && stagingBookId && isEphemeralBookId(stagingBookId)) {
          if (!options?.preferLiveWebView && !options?.snapshot && isTauriApp()) {
            const [{ ReaderView: View }, { createPendingWebImportBook, isDirectDocumentUrl }] = await Promise.all([
              loadReaderView(),
              import('../lib/web/webPageExtractor'),
            ]);
            if (!isDirectDocumentUrl(rawUrl)) {
              const staged = createPendingWebImportBook(rawUrl);
              setEphemeralBook(staged.book);
              setReaderParked(false);
              setActiveReader({
                bookId: staged.book.id,
                openSeq: activeReaderRef.current?.openSeq ?? ++readerOpenSeqRef.current,
                View,
                initialData: {
                  chapters: staged.chapters,
                  chaptersFullyLoaded: true,
                  annotations: [],
                  bookmarks: [],
                  chat: [],
                  initialWebMode: 'source',
                  pendingWebImport: pendingImport,
                },
              });
              return true;
            }
          }

          const { importWebPageAsBook } = await import('../lib/web/webPageExtractor');
          const parsed = await importWebPageAsBook(rawUrl, undefined, {
            ...options,
            force,
          });
          if (activeReaderRef.current?.bookId !== stagingBookId) return false;
          if (options?.selectionOnly && !parsed.extracted.hasSelection) {
            showToast(translate('当前页面没有选中文本，请在原网页中先划选内容'));
            return false;
          }
          if (parsed.extracted.blocks.length === 0) {
            showToast(translate('读取网页失败，请检查链接或稍后重试'));
            return false;
          }
          await saveBookWithChapters(parsed.meta, parsed.chapters);
          plipHostEvents.emit('book:imported', {
            bookId: parsed.meta.id,
            title: parsed.meta.title,
            format: parsed.meta.format,
            isPrivate: Boolean(parsed.meta.isPrivate),
          });
          setBooks((prev) =>
            prev.some((b) => b.id === parsed.meta.id)
              ? prev.map((b) => (b.id === parsed.meta.id ? parsed.meta : b))
              : [parsed.meta, ...prev],
          );
          await refreshLibrary();

          if (activeReaderRef.current?.bookId !== stagingBookId) return false;
          if (pendingImport.returnToShelfAfterSave) {
            setEphemeralBook(null);
            leaveReaderRef.current();
            return true;
          }

          setEphemeralBook(null);
          setReaderParked(false);
          setActiveReader((prev) => {
            if (!prev || prev.bookId !== stagingBookId) return prev;
            return {
              bookId: parsed.meta.id,
              openSeq: prev.openSeq,
              View: prev.View,
              chapterIndex: 0,
              blockIndex: 0,
              initialData: {
                chapters: parsed.chapters,
                loadedChapterIndices: parsed.chapters.map((_, idx) => idx),
                chaptersFullyLoaded: true,
                annotations: [],
                bookmarks: [],
                chat: [],
                initialWebMode: 'reader',
              },
            };
          });
          return true;
        }

        const [{ ReaderView: View }, { book, chapters, extracted }] = await Promise.all([
          loadReaderView(),
          import('../lib/web/webPageExtractor').then(({ fetchWebPageAsReaderBook }) =>
            fetchWebPageAsReaderBook(rawUrl, undefined, force, options),
          ),
        ]);
        if (options?.selectionOnly && !extracted.hasSelection) {
          showToast(translate('当前页面没有选中文本，请在原网页中先划选内容'));
          return false;
        }
        setEphemeralBook(book);
        setReaderParked(false);
        setActiveReader({
          bookId: book.id,
          openSeq:
            activeReaderRef.current && !readerParkedRef.current
              ? activeReaderRef.current.openSeq
              : ++readerOpenSeqRef.current,
          View,
          initialData: {
            chapters,
            chaptersFullyLoaded: true,
            annotations: [],
            bookmarks: [],
            chat: [],
          },
        });
        return true;
      } catch (error) {
        console.error('Could not fetch webpage for reading', error);
        showToast(translate('读取网页失败，请检查链接或稍后重试'));
        return false;
      }
    },
    [
      activeReader,
      activeReaderRef,
      booksRef,
      leaveReaderRef,
      readerOpenSeqRef,
      readerParkedRef,
      refreshLibrary,
      setActiveReader,
      setBookAssetRevisions,
      setBooks,
      setEphemeralBook,
      setReaderParked,
      showToast,
    ],
  );

  const handleSaveSourceAsNewBook = useCallback(
    async (rawUrl: string, options?: WebParseOptions) => {
      try {
        const { importWebPageAsBook } = await import('../lib/web/webPageExtractor');
        const parsed = await importWebPageAsBook(rawUrl, undefined, options);
        await saveBookWithChapters(parsed.meta, parsed.chapters);
        plipHostEvents.emit('book:imported', {
          bookId: parsed.meta.id,
          title: parsed.meta.title,
          format: parsed.meta.format,
          isPrivate: Boolean(parsed.meta.isPrivate),
        });
        await refreshLibrary();
      } catch (error) {
        console.error('Could not save webpage to bookshelf', error);
        showToast(translate('读取网页失败，请检查链接或稍后重试'));
      }
    },
    [refreshLibrary, showToast],
  );

  const handleAppendSourceChapter = useCallback(
    async (rawUrl: string, options?: WebParseOptions) => {
      if (!activeReader || isEphemeralBookId(activeReader.bookId)) return;
      const currentBook = booksRef.current.find((b) => b.id === activeReader.bookId);
      if (!currentBook) return;
      try {
        const [existingChapters, { appendWebPageAsNextChapter }] = await Promise.all([
          getAllChaptersForBook(currentBook.id),
          import('../lib/web/webPageExtractor'),
        ]);
        const appended = await appendWebPageAsNextChapter(currentBook, existingChapters, rawUrl, options);
        const saved = await replaceBookChapters(currentBook.id, appended.chapters);
        await refreshLibrary();
        setBookAssetRevisions((prev) => {
          const next = new Map(prev);
          next.set(currentBook.id, (prev.get(currentBook.id) ?? 0) + 1);
          return next;
        });
        setActiveReader((prev) => {
          if (!prev || prev.bookId !== currentBook.id) return prev;
          return {
            ...prev,
            chapterIndex: appended.addedChapterIndex,
            blockIndex: 0,
            initialData: {
              ...prev.initialData,
              chapters: saved.chapters,
              loadedChapterIndices: saved.chapters.map((_, idx) => idx),
              chaptersFullyLoaded: true,
            },
          };
        });
      } catch (error) {
        console.error('Could not append webpage chapter', error);
        showToast(translate('读取网页失败，请检查链接或稍后重试'));
      }
    },
    [activeReader, booksRef, refreshLibrary, setActiveReader, setBookAssetRevisions, showToast],
  );

  const handleImportWebUrl = useCallback(
    async (rawUrl: string, openAfterImport = false): Promise<BookMeta | undefined> => {
      const trimmed = rawUrl.trim();
      let entry: PendingBookImport | undefined;
      try {
        entry = pendingBookImport(trimmed);
        setPendingImports((previous) => [entry!, ...previous]);
        updatePendingImport(entry.id, { progress: null, status: translate('正在读取网页内容…') });
        if (isTauriApp() && import.meta.env.MODE !== 'app-store') {
          const { tryImportPluginMediaUrl } = await import('../lib/native/pluginMediaImport');
          const outcome = await tryImportPluginMediaUrl(trimmed, {
            onStatus: (status) => updatePendingImport(entry!.id, { status }),
          });
          if (outcome.matched) {
            if (outcome.kind === 'book') {
              await savePendingBook(entry.id, outcome.parsed);
              if (
                outcome.cuesCount === 0
                && (outcome.parsed.meta.youtubeVideoId || outcome.parsed.meta.mediaPluginId)
              ) {
                await prepareTranscript(
                  entry.id,
                  outcome.parsed.meta.youtubeVideoId ?? '',
                  outcome.parsed.meta.id,
                  outcome.parsed.meta.title,
                );
              }
              await refreshLibrary();
              if (openAfterImport) {
                await openBook(outcome.parsed.meta);
              }
              return outcome.parsed.meta;
            }

            await upsertPluginMediaCollection({
              pluginId: outcome.pluginId,
              sourceUrl: outcome.sourceUrl,
              coverDataUrl: outcome.coverDataUrl,
              collection: outcome.collection,
            });
            return undefined;
          }
        }

        if (isTauriApp() && isYoutubeUrl(trimmed)) {
          throw new Error(
            import.meta.env.MODE === 'app-store'
              ? translate('暂不支持直接导入该链接，请改用本地视频或字幕文件。')
              : translate('缺少对应插件，请先在设置中安装对应的媒体源插件。'),
          );
        }

        const {
          createPendingWebImportBook,
          importWebPageAsBook,
          isDirectDocumentUrl,
          normalizeImportableWebUrl,
        } = await import('../lib/web/webPageExtractor');
        const normalizedUrl = normalizeImportableWebUrl(trimmed);

        if (isTauriApp() && !isDirectDocumentUrl(normalizedUrl)) {
          const { ReaderView: View } = await loadReaderView();
          const staged = createPendingWebImportBook(normalizedUrl);
          setEphemeralBook(staged.book);
          setReaderParked(false);
          readerLaunchOriginRef.current = null;
          setActiveReader({
            bookId: staged.book.id,
            openSeq: ++readerOpenSeqRef.current,
            View,
            initialData: {
              chapters: staged.chapters,
              chaptersFullyLoaded: true,
              annotations: [],
              bookmarks: [],
              chat: [],
              initialWebMode: 'source',
              pendingWebImport: {
                saveToShelf: true,
                returnToShelfAfterSave: !openAfterImport,
              },
            },
          });
          return staged.book;
        }

        const parsed = await importWebPageAsBook(normalizedUrl);
        await savePendingBook(entry.id, parsed);
        await refreshLibrary();
        if (openAfterImport) {
          await openBook(parsed.meta);
        }
        return parsed.meta;
      } finally {
        if (entry) removePendingImports([entry.id]);
      }
    },
    [
      openBook,
      prepareTranscript,
      readerLaunchOriginRef,
      readerOpenSeqRef,
      refreshLibrary,
      removePendingImports,
      savePendingBook,
      setActiveReader,
      setEphemeralBook,
      setPendingImports,
      setReaderParked,
      updatePendingImport,
      upsertPluginMediaCollection,
    ],
  );

  const handleImportAgentWebArticle = useCallback<AgentWebArticleImportHandler>(
    async (rawUrl, meta, signal) => {
      if (importBusyRef.current) throw new Error(translate('请等待当前导入完成。'));
      const { importWebPageAsBook, normalizeImportableWebUrl } = await import('../lib/web/webPageExtractor');
      const normalizedUrl = normalizeImportableWebUrl(rawUrl);
      let entry: PendingBookImport | undefined;
      importBusyRef.current = true;
      setImporting(true);
      try {
        entry = pendingBookImport(meta?.title?.trim() || normalizedUrl, meta?.title, meta?.author);
        setPendingImports((previous) => [entry!, ...previous]);
        const parsed = await importWebPageAsBook(normalizedUrl, signal);
        const charCount = parsed.chapters.reduce(
          (sum, chapter) =>
            sum
            + chapter.blocks.reduce(
              (blockSum, block) =>
                blockSum + ('text' in block && typeof block.text === 'string' ? block.text.trim().length : 0),
              0,
            ),
          0,
        );
        if (charCount < 160) {
          throw new Error('抓取到的网页正文过短或受访问限制，已取消自动入库。');
        }
        if (meta?.title?.trim() && (!parsed.meta.title?.trim() || parsed.meta.title === normalizedUrl)) {
          parsed.meta.title = meta.title.trim();
        }
        if (meta?.author?.trim() && !parsed.meta.author?.trim()) {
          parsed.meta.author = meta.author.trim();
        }
        await savePendingBook(entry.id, parsed);
        return {
          title: parsed.meta.title,
          author: parsed.meta.author,
          charCount,
        };
      } finally {
        importBusyRef.current = false;
        setImporting(false);
        if (entry) removePendingImports([entry.id]);
      }
    },
    [importBusyRef, removePendingImports, savePendingBook, setImporting, setPendingImports],
  );

  const handleOpenWebUrlFromAgent = useCallback(
    async (rawUrl: string): Promise<boolean> => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return false;
      try {
        const {
          createPendingWebImportBook,
          fetchWebPageAsReaderBook,
          normalizeImportableWebUrl,
        } = await import('../lib/web/webPageExtractor');
        const normalizedUrl = normalizeImportableWebUrl(trimmed);
        const normalizedNoHash = normalizedUrl.replace(/#.*$/, '');

        // Close floating AI overlay if open so the Reader is unobstructed
        // without changing activeTab (so pressing Back returns to the AI tab).
        setAgentDrawerOpen(false);

        // Reuse an already-imported bookshelf web book if present (preserving notes & progress).
        const existing = booksRef.current.find(
          (b) => b.sourceUrl && b.sourceUrl.replace(/#.*$/, '') === normalizedNoHash,
        );
        if (existing) {
          return openBook(existing);
        }

        const { ReaderView: View } = await loadReaderView();
        const seq = ++readerOpenSeqRef.current;
        readerLaunchOriginRef.current = null;

        // Open the Reader immediately with an ephemeral loading book, then populate
        // with the extracted Reader article or fall back seamlessly to Original Web
        // mode inside the Reader if extraction fails or is blocked (e.g. login wall / SPA).
        const staged = createPendingWebImportBook(normalizedUrl);
        const loadingBook: BookMeta = { ...staged.book };
        const loadingChapters: ChapterData[] = staged.chapters.map((chapter, idx) =>
          idx === 0
            ? {
                ...chapter,
                blocks: [{ type: 'paragraph', text: translate('正在加载原网页…') }],
              }
            : chapter,
        );

        setEphemeralBook(loadingBook);
        setReaderParked(false);
        setActiveReader({
          bookId: loadingBook.id,
          openSeq: seq,
          View,
          initialData: {
            chapters: loadingChapters,
            chaptersFullyLoaded: true,
            annotations: [],
            bookmarks: [],
            chat: [],
            initialWebMode: 'reader',
          },
        });

        try {
          const { book, chapters, extracted } = await fetchWebPageAsReaderBook(normalizedUrl);
          if (activeReaderRef.current?.openSeq !== seq) return false;
          const charCount = extracted.blocks.reduce(
            (sum, block) =>
              sum + ('text' in block && typeof block.text === 'string' ? block.text.trim().length : 0),
            0,
          );
          if (extracted.blocks.length === 0 || charCount < 40) {
            throw new Error('empty_web_extract');
          }
          setEphemeralBook(book);
          setActiveReader((prev) => {
            if (!prev || prev.openSeq !== seq) return prev;
            return {
              bookId: book.id,
              openSeq: seq,
              View,
              initialData: {
                chapters,
                chaptersFullyLoaded: true,
                annotations: [],
                bookmarks: [],
                chat: [],
                initialWebMode: 'reader',
              },
            };
          });
          return true;
        } catch (extractError) {
          if (activeReaderRef.current?.openSeq !== seq) return false;
          console.warn('Could not extract webpage into reader mode; switching to source web view', extractError);
          const sourceFallbackBook: BookMeta = {
            ...loadingBook,
            id: createEphemeralBookId(`web-source-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
          };
          setEphemeralBook(sourceFallbackBook);
          setActiveReader((prev) => {
            if (!prev || prev.openSeq !== seq) return prev;
            return {
              bookId: sourceFallbackBook.id,
              openSeq: seq,
              View,
              initialData: {
                chapters: loadingChapters,
                chaptersFullyLoaded: true,
                annotations: [],
                bookmarks: [],
                chat: [],
                initialWebMode: 'source',
              },
            };
          });
          return true;
        }
      } catch (error) {
        console.error('Could not open web link in reader', error);
        showToast(translate('读取网页失败，请检查链接或稍后重试'));
        return false;
      }
    },
    [
      activeReaderRef,
      booksRef,
      openBook,
      readerLaunchOriginRef,
      readerOpenSeqRef,
      setActiveReader,
      setAgentDrawerOpen,
      setEphemeralBook,
      setReaderParked,
      showToast,
    ],
  );

  return {
    openWebPageUrl,
    handleSaveSourceAsNewBook,
    handleAppendSourceChapter,
    handleImportWebUrl,
    handleImportAgentWebArticle,
    handleOpenWebUrlFromAgent,
  };
}
