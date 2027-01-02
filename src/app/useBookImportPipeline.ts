import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { BookMeta, CollectionMeta, ParsedBookResult, ReaderDestination } from '../types/book';
import { saveBookWithChapters, saveCollection } from '../lib/storage/db';
import { translate } from '../lib/i18n';
import { isAndroidRuntime, isIosRuntime } from '../lib/native/runtimeEnv';
import {
  finishDocumentImportInbox,
  nativeBookSources,
  pickNativeBookSources,
  readDocumentImportInbox,
  subscribeDocumentImportInbox,
  subscribeNativeDragDrop,
  type NativeBookSource,
} from '../lib/native/tauriBridge';
import {
  bookImportProblem,
  readBookConversionSupport,
  type BookConversionSupport,
} from '../lib/native/bookConversion';
import { bookFileType } from '../lib/parsers/bookFormats';
import { createBookId, parseTitleAndAuthorFromFilename } from '../lib/parsers/coverGenerator';
import { discardComicArchive, importNativeComic } from '../lib/native/comicArchive';
import { discardMediaArchive, importNativeMedia, storeWebMediaFile } from '../lib/native/mediaArchive';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  enqueueDesktopYoutubeTranscriptJob,
  shouldDelegateYoutubeTranscript,
} from '../lib/media/desktopComputeJobs';
import { createYoutubeMediaSourceHost } from '../lib/media/youtube/mediaSourceHost';
import type { PendingBookImport, ShelfMediaSourceHost } from '../lib/media/shelfMediaSourceHost';
import { subscribePwaLaunchFiles } from '../lib/pwa';
import { plipHostEvents } from '../core/plugins/hostEvents';
import { pendingBookImport, type ImportFailure } from '../appRoutes';

const BOOK_PARSED_PROGRESS = 85;

/** Read same-stem subtitle files (.srt/.vtt/.ass) staged alongside media imports. */
async function readPairedSubtitles(
  mediaName: string,
  sources: (File | NativeBookSource)[],
): Promise<{ name: string; content: string }[]> {
  if (sources.length <= 1) return [];
  const { subtitleMatchesMedia, subtitleFormatOf } = await import('../lib/parsers/subtitleParser');
  const results: { name: string; content: string }[] = [];
  for (const candidate of sources) {
    if (!subtitleFormatOf(candidate.name) || !subtitleMatchesMedia(mediaName, candidate.name)) continue;
    const content = candidate instanceof File
      ? await candidate.text()
      : await (await candidate.read()).text();
    results.push({ name: candidate.name, content });
  }
  return results;
}

export function useBookImportPipeline({
  inTauri,
  nativeApple,
  nativeIosBack,
  nativeDocumentImport,
  libraryStatus,
  importSupport,
  collectionsRef,
  pendingBookUpdate,
  setBooks,
  setLibraryRevision,
  setLibraryStatus,
  updateCollections,
  refreshLibrary,
  openBook,
  showToast,
}: {
  inTauri: boolean;
  nativeApple: boolean;
  nativeIosBack: boolean;
  nativeDocumentImport: boolean;
  libraryStatus: 'loading' | 'ready' | 'error';
  importSupport: BookConversionSupport | undefined;
  collectionsRef: MutableRefObject<CollectionMeta[]>;
  pendingBookUpdate: MutableRefObject<Promise<void>>;
  setBooks: Dispatch<SetStateAction<BookMeta[]>>;
  setLibraryRevision: Dispatch<SetStateAction<number>>;
  setLibraryStatus: Dispatch<SetStateAction<'loading' | 'ready' | 'error'>>;
  updateCollections: (update: (previous: CollectionMeta[]) => CollectionMeta[]) => void;
  refreshLibrary: () => Promise<void>;
  openBook: (
    book: BookMeta,
    destination?: ReaderDestination,
    options?: { skipVideoPrecheck?: boolean },
  ) => Promise<boolean>;
  showToast: (message: string) => void;
}) {
  const [importing, setImporting] = useState(false);
  const importBusy = useRef(false);
  const nativePickerPending = useRef(false);
  const documentImportDrain = useRef({ active: false, requested: false, processed: new Set<string>() });
  const [documentImportRevision, setDocumentImportRevision] = useState(0);
  const [importReport, setImportReport] = useState<{ imported: number; failures: ImportFailure[] } | null>(null);
  const [pendingImports, setPendingImports] = useState<PendingBookImport[]>([]);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const updatePendingImport = useCallback((id: string, patch: Partial<PendingBookImport>) => {
    setPendingImports((previous) => previous.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }, []);

  const removePendingImports = useCallback((ids: readonly string[]) => {
    const removed = new Set(ids);
    setPendingImports((previous) => previous.filter((entry) => !removed.has(entry.id)));
  }, []);

  // A video that carries no captions at all has to be downloaded and
  // recognised on the device. That takes a while, so it runs on the shelf
  // with a progress bar instead of waiting inside the reader.
  const prepareTranscript = useCallback(
    async (importId: string, videoId: string, bookId: string, bookTitle = '') => {
      // Phones ship no downloader and no ASR model: delegate to the desktop only
      // when the cloud drive is signed in, otherwise tell the reader directly.
      if (isAndroidRuntime() || isIosRuntime()) {
        if (!videoId || !shouldDelegateYoutubeTranscript()) {
          updatePendingImport(importId, {
            working: false,
            progress: null,
            status: translate('该视频暂无字幕，请在桌面端生成或导入字幕后阅读'),
          });
          return;
        }
        try {
          await enqueueDesktopYoutubeTranscriptJob({ bookId, bookTitle, videoId });
          updatePendingImport(importId, {
            working: false,
            progress: null,
            status: translate('已交给桌面端，同步后将自动生成字幕'),
          });
        } catch {
          updatePendingImport(importId, {
            working: false,
            progress: null,
            status: translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。'),
          });
        }
        return;
      }
      try {
        updatePendingImport(importId, { working: true, progress: 0, status: translate('正在准备字幕…') });
        const { prepareVideoTranscript } = await import('../lib/media/prepareVideoTranscript');
        const result = await prepareVideoTranscript({
          bookId,
          videoId: videoId || undefined,
          onProgress: (status, percent) => {
            updatePendingImport(importId, {
              status,
              ...(percent === null ? { progress: null } : { progress: Math.round(percent) }),
            });
          },
        });
        if (result.cueCount) {
          updatePendingImport(importId, { working: false, progress: 100, status: translate('字幕已生成') });
          await refreshLibrary();
        } else {
          updatePendingImport(importId, { working: false, progress: null, status: translate('这个视频没有字幕') });
        }
      } catch (error) {
        console.warn('The local transcription did not finish', error);
        const reason = error instanceof Error ? error.message : '';
        updatePendingImport(importId, {
          working: false,
          progress: null,
          status:
            (isAndroidRuntime() || isIosRuntime()) && reason
              ? localizeNativeError(reason)
              : translate('字幕生成失败，可在阅读页重试'),
        });
      }
    },
    [refreshLibrary, updatePendingImport],
  );

  const parsePendingFile = useCallback(
    async (id: string, file: File) => {
      updatePendingImport(id, { progress: null, status: translate('正在导入…') });
      // Let the shelf paint the cover before invoking a parser that may do synchronous work.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      const { parseBookFile } = await import('../lib/parsers');
      return parseBookFile(file, (status, fraction) => {
        updatePendingImport(id, {
          status,
          ...(fraction !== undefined && Number.isFinite(fraction)
            ? { progress: Math.round(Math.max(0, Math.min(1, fraction)) * BOOK_PARSED_PROGRESS) }
            : {}),
        });
      });
    },
    [updatePendingImport],
  );

  const savePendingBook = useCallback(
    async (id: string, parsed: ParsedBookResult, file?: File, inboxId?: string) => {
      const { meta, chapters } = parsed;
      const status = translate('正在保存…');
      updatePendingImport(id, { cover: meta, bookId: meta.id, progress: BOOK_PARSED_PROGRESS, status });
      // Publish the shelf entry after all chapters and any original file are saved.
      await saveBookWithChapters(
        meta,
        chapters,
        file,
        (fraction) => {
          const progress = Math.min(99, Math.round(BOOK_PARSED_PROGRESS + (100 - BOOK_PARSED_PROGRESS) * fraction));
          updatePendingImport(id, { progress });
        },
        inboxId,
      );
      const publish = pendingBookUpdate.current.then(() => {
        setBooks((previous) => [meta, ...previous.filter((book) => book.id !== meta.id)]);
        setLibraryRevision((revision) => revision + 1);
        setLibraryStatus('ready');
        updatePendingImport(id, { saved: true, progress: 100 });
      });
      pendingBookUpdate.current = publish.catch(() => {});
      await publish;
      plipHostEvents.emit('book:imported', {
        bookId: meta.id,
        title: meta.title,
        format: meta.format,
        isPrivate: Boolean(meta.isPrivate),
      });
    },
    [pendingBookUpdate, setBooks, setLibraryRevision, setLibraryStatus, updatePendingImport],
  );

  const handleImportFiles = useCallback(
    async (sources: (File | NativeBookSource)[]): Promise<{ imported: number; failed: number; busy?: boolean }> => {
      if (!sources.length) return { imported: 0, failed: 0 };
      if (importBusy.current) {
        showToast(translate('请等待当前导入完成。'));
        return { imported: 0, failed: 0, busy: true };
      }

      let importSources = sources;
      let entries: PendingBookImport[] = [];
      let imported = 0;
      let bookToOpen: BookMeta | undefined;
      const failures: ImportFailure[] = [];

      importBusy.current = true;
      setImporting(true);
      try {
        // Exclude subtitle sidecars (.srt/.vtt/.ass) that pair with a video/audio file in
        // this batch so they don't trigger a spurious "unsupported format" error modal.
        const mediaNames = sources
          .filter((source) => {
            const fmt = bookFileType(source.name)?.format;
            return fmt === 'video' || fmt === 'audio';
          })
          .map((source) => source.name);
        if (mediaNames.length > 0 && sources.length > mediaNames.length) {
          const { subtitleFormatOf, subtitleMatchesMedia } = await import('../lib/parsers/subtitleParser');
          importSources = sources.filter(
            (source) =>
              !(subtitleFormatOf(source.name) && mediaNames.some((media) => subtitleMatchesMedia(media, source.name))),
          );
        }
        entries = importSources.map((source) => pendingBookImport(source.name));
        if (entries.length) setPendingImports((previous) => [...entries, ...previous]);

        const support = importSupport ?? (await readBookConversionSupport().catch(() => undefined));
        for (const [index, source] of importSources.entries()) {
          const name = source.name;
          const { id } = entries[index];
          updatePendingImport(id, { progress: null, status: translate('正在导入…') });
          try {
            const issue = bookImportProblem(name, support);
            if (issue) throw new Error(issue);
            const nativeSource = source instanceof File ? undefined : source;
            let archive: ParsedBookResult | undefined;
            const importKind = bookFileType(name)?.format;
            if (nativeSource && importKind === 'cbz') {
              updatePendingImport(id, { status: translate('正在导入漫画…') });
              archive = await importNativeComic(nativeSource);
            } else if (importKind === 'video' || importKind === 'audio') {
              updatePendingImport(id, { status: translate('正在导入文件…') });
              const bookId = createBookId(name, source instanceof File ? source.size : 0);
              const stored = await importNativeMedia(nativeSource ?? { name }, bookId);
              const file = source instanceof File ? source : await source.read();
              const { mediaBook, probeMediaMetadata } = await import('../lib/parsers/mediaParser');
              const probe = stored
                ? { duration: 0, hasVideo: stored.hasVideo }
                : await probeMediaMetadata(file);
              const subtitles = await readPairedSubtitles(file.name, sources);
              const parsed: ParsedBookResult = await mediaBook(file, subtitles, probe, bookId);
              if (nativeSource) {
                try {
                  await savePendingBook(id, parsed, undefined, nativeSource.importInboxId);
                } catch (error) {
                  await discardMediaArchive(parsed.meta.id).catch(() => {});
                  throw error;
                }
              } else {
                await storeWebMediaFile(parsed.meta.id, file);
                await savePendingBook(id, parsed, undefined);
              }
              if (nativeSource?.openAfterImport) bookToOpen ??= parsed.meta;
              imported++;
              continue;
            }
            let parsed: ParsedBookResult;
            if (archive) {
              parsed = archive;
              try {
                await savePendingBook(id, archive, undefined, nativeSource?.importInboxId);
              } catch (error) {
                await discardComicArchive(archive.meta.id).catch(() => {});
                throw error;
              }
            } else {
              const file = source instanceof File ? source : await source.read();
              parsed = await parsePendingFile(id, file);
              await savePendingBook(id, parsed, file, nativeSource?.importInboxId);
            }
            if (nativeSource?.openAfterImport) bookToOpen ??= parsed.meta;
            imported++;
          } catch (err) {
            failures.push({ name, reason: localizeNativeError(err) });
            removePendingImports([id]);
          }
        }
        if (imported) await refreshLibrary();
        if (bookToOpen) await openBook(bookToOpen);
      } catch (error) {
        if (!failures.length) {
          failures.push({ name: importSources[0]?.name ?? '', reason: localizeNativeError(error) });
        }
        showToast(localizeNativeError(error));
      } finally {
        importBusy.current = false;
        setImporting(false);
        if (entries.length) removePendingImports(entries.map((entry) => entry.id));
        if (failures.length) setImportReport({ imported, failures });
      }
      return { imported, failed: failures.length };
    },
    [importSupport, openBook, parsePendingFile, refreshLibrary, removePendingImports, savePendingBook, showToast, updatePendingImport],
  );

  const drainDocumentImport = useEffectEvent(async () => {
    const drain = documentImportDrain.current;
    if (drain.active) {
      drain.requested = true;
      return;
    }
    if (importBusy.current || nativePickerPending.current || importReport) return;
    drain.active = true;
    try {
      const files = await readDocumentImportInbox();
      if (importBusy.current || nativePickerPending.current || !files.length) return;
      const pending = files.filter((file) => !file.imported && !drain.processed.has(file.id));
      if (pending.length) {
        await handleImportFiles(pending);
        pending.forEach((file) => drain.processed.add(file.id));
      }
      await finishDocumentImportInbox(files.map((file) => file.id));
      files.forEach((file) => drain.processed.delete(file.id));
    } catch (error) {
      showToast(localizeNativeError(error));
    } finally {
      drain.active = false;
      if (drain.requested) {
        drain.requested = false;
        setDocumentImportRevision((revision) => revision + 1);
      }
    }
  });

  useEffect(() => {
    if (nativeDocumentImport && !importing && !importReport) void drainDocumentImport();
  }, [nativeDocumentImport, importing, importReport, documentImportRevision]);

  useEffect(() => {
    if (!nativeDocumentImport) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const reloadInbox = () => setDocumentImportRevision((revision) => revision + 1);
    const reloadWhenVisible = () => {
      if (document.visibilityState === 'visible') reloadInbox();
    };
    const handleNativeEvent = (event: Event) => {
      if (disposed) return;
      const failed = Boolean((event as CustomEvent<{ failed?: boolean }>).detail?.failed);
      if (failed) showToast(translate('无法读取所选文件。'));
      else reloadInbox();
    };
    void subscribeDocumentImportInbox((failed) => {
      if (disposed) return;
      if (failed) showToast(translate('无法读取所选文件。'));
      else reloadInbox();
    })
      .then((cleanup) => {
        if (disposed) cleanup();
        else {
          unlisten = cleanup;
          reloadInbox();
        }
      })
      .catch(() => {
        /* The inbox is also checked on launch and when returning to the app. */
      });
    window.addEventListener('plip:document-import', handleNativeEvent);
    window.addEventListener('focus', reloadInbox);
    window.addEventListener('pageshow', reloadInbox);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('plip:document-import', handleNativeEvent);
      window.removeEventListener('focus', reloadInbox);
      window.removeEventListener('pageshow', reloadInbox);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
    };
  }, [nativeDocumentImport, showToast]);

  const shelfMediaSourceHost = useMemo<ShelfMediaSourceHost>(
    () =>
      createYoutubeMediaSourceHost({
        getCollections: () => collectionsRef.current,
        updateCollections,
        saveCollection,
        createPendingImport: (name) => pendingBookImport(name, undefined, undefined),
        addPendingImport: (entry) => setPendingImports((previous) => [entry, ...previous]),
        updatePendingImport,
        removePendingImports,
        savePendingBook,
        prepareTranscript,
        refreshLibrary,
        translate,
        pluginBridge:
          import.meta.env.MODE === 'app-store'
            ? undefined
            : {
                refreshCollection: async (collection) => {
                  const { tryRefreshPluginCollection } = await import('../lib/native/pluginMediaImport');
                  return tryRefreshPluginCollection(collection);
                },
                importCollectionItem: async (collection, itemId, itemUrl, options) => {
                  const { tryImportPluginCollectionItem } = await import('../lib/native/pluginMediaImport');
                  return tryImportPluginCollectionItem(collection, itemId, itemUrl, options);
                },
              },
      }),
    [collectionsRef, prepareTranscript, refreshLibrary, removePendingImports, savePendingBook, updateCollections, updatePendingImport],
  );

  const handleTriggerImport = useCallback(async () => {
    if (importReport || nativePickerPending.current) return;
    if (importBusy.current) {
      showToast(translate('请等待当前导入完成。'));
      return;
    }
    // Android's WebView file chooser turns content URIs into File objects.
    if (inTauri && !/\bAndroid\b/i.test(navigator.userAgent)) {
      nativePickerPending.current = true;
      try {
        const sources = await pickNativeBookSources(undefined, true, nativeIosBack);
        if (importBusy.current) return;
        await handleImportFiles(sources);
        const staged = sources.flatMap((source) => (source.importInboxId ? [source.importInboxId] : []));
        if (staged.length) {
          const processed = documentImportDrain.current.processed;
          staged.forEach((id) => processed.add(id));
          try {
            await finishDocumentImportInbox(staged);
          } finally {
            staged.forEach((id) => processed.delete(id));
          }
        }
      } catch (error) {
        showToast(localizeNativeError(error));
      } finally {
        nativePickerPending.current = false;
        if (nativeApple) setDocumentImportRevision((revision) => revision + 1);
      }
      return;
    }
    fileInputRef.current?.click();
  }, [handleImportFiles, importReport, inTauri, nativeApple, nativeIosBack, showToast]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    subscribeNativeDragDrop(
      (paths) => {
        if (active) void handleImportFiles(nativeBookSources(paths));
      },
      (hovering) => {
        if (active) setIsDraggingFile(hovering);
      },
    ).then((fn) => {
      if (active) unlisten = fn;
      else fn?.();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [handleImportFiles]);

  useEffect(() => {
    if (inTauri || libraryStatus !== 'ready' || importing) return;
    return subscribePwaLaunchFiles((files) => {
      if (files.length > 0) {
        void handleImportFiles(files);
      }
    });
  }, [handleImportFiles, importing, inTauri, libraryStatus]);

  const handleImportCloudBook = useCallback(
    async (
      source: File | NativeBookSource,
      meta?: { title?: string; author?: string; coverDataUrl?: string },
    ) => {
      if (importBusy.current) throw new Error(translate('请等待当前导入完成。'));
      let entry: PendingBookImport | undefined;
      importBusy.current = true;
      setImporting(true);
      try {
        entry = pendingBookImport(source.name, meta?.title, meta?.author);
        setPendingImports((previous) => [entry!, ...previous]);
        const nativeSource = source instanceof File ? undefined : source;
        const importKind = bookFileType(source.name)?.format;
        let archive: ParsedBookResult | undefined;
        if (nativeSource && importKind === 'cbz') {
          updatePendingImport(entry.id, { status: translate('正在导入漫画…') });
          archive = await importNativeComic(nativeSource);
        }
        let parsed: ParsedBookResult;
        let originalFile: File | undefined;
        if (archive) {
          parsed = archive;
        } else {
          originalFile = source instanceof File ? source : await source.read();
          parsed = await parsePendingFile(entry.id, originalFile);
        }
        const rawStem = source.name.replace(/\.[^.]+$/, '').trim();
        const guessedTitle = parseTitleAndAuthorFromFilename(source.name).title.trim();
        const parsedTitle = parsed.meta.title?.trim() ?? '';
        if (meta?.title?.trim() && (!parsedTitle || parsedTitle === rawStem || parsedTitle === guessedTitle)) {
          parsed.meta.title = meta.title.trim();
        }
        if (meta?.author && !parsed.meta.author) parsed.meta.author = meta.author;
        if (meta?.coverDataUrl && !parsed.meta.coverDataUrl) parsed.meta.coverDataUrl = meta.coverDataUrl;
        if (archive) {
          try {
            await savePendingBook(entry.id, parsed);
          } catch (error) {
            await discardComicArchive(parsed.meta.id).catch(() => {});
            throw error;
          }
        } else {
          await savePendingBook(entry.id, parsed, originalFile);
        }
      } finally {
        importBusy.current = false;
        setImporting(false);
        if (entry) removePendingImports([entry.id]);
      }
    },
    [parsePendingFile, removePendingImports, savePendingBook, updatePendingImport],
  );

  return {
    importing,
    setImporting,
    importBusy,
    nativePickerPending,
    importReport,
    setImportReport,
    pendingImports,
    setPendingImports,
    isDraggingFile,
    setIsDraggingFile,
    fileInputRef,
    updatePendingImport,
    removePendingImports,
    prepareTranscript,
    savePendingBook,
    handleImportFiles,
    handleTriggerImport,
    handleImportCloudBook,
    shelfMediaSourceHost,
  };
}
