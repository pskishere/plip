import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Annotation, BookMeta, ReaderDestination } from '../types/book';
import { getAllBooks, getAllChaptersForBook, updateBookMeta } from '../lib/storage/db';
import { needsTocTitleRepair, repairTocFromChapters } from '../lib/utils/chapterTitles';
import { translate } from '../lib/i18n';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../lib/native/runtimeEnv';
import type { BookPageFiles } from '../lib/native/bookAssets';
import { comicArchiveIsPresent } from '../lib/native/comicArchive';
import { hasLocalMediaCopy } from '../lib/native/mediaArchive';
import { releaseDesktopVideoForBook } from '../lib/media/videoBackground';
import {
  enqueueDesktopYoutubeTranscriptJob,
  shouldDelegateYoutubeTranscript,
} from '../lib/media/desktopComputeJobs';
import {
  prepareVideoSubtitlesBeforeReading as prepareVideoSubtitles,
  runVideoPreOpenCheck,
} from '../lib/media/youtube/videoPreOpen';
import { captureBookLaunchOrigin, type BookLaunchOrigin } from '../lib/reader/readerExpandMotion';
import type { ActiveReader, PrefetchedBookOpenData } from './readerPrefetch';

export interface PendingYoutubeOpen {
  book: BookMeta;
  destination?: ReaderDestination;
  needsDownload: boolean;
}

export function useBookOpenFlow({
  canReadPrivate,
  activeReaderRef,
  readerParkedRef,
  readerOpenSeqRef,
  readerLaunchOriginRef,
  workspaceStage,
  pendingBookUpdate,
  syncLibraryRef,
  setBooks,
  setActiveReader,
  setReaderParked,
  invalidateReaderPrefetch,
  consumeBookOpenData,
  showToast,
}: {
  canReadPrivate: boolean;
  activeReaderRef: MutableRefObject<ActiveReader | null>;
  readerParkedRef: MutableRefObject<boolean>;
  readerOpenSeqRef: MutableRefObject<number>;
  readerLaunchOriginRef: MutableRefObject<BookLaunchOrigin | null>;
  workspaceStage: MutableRefObject<HTMLDivElement | null>;
  pendingBookUpdate: MutableRefObject<Promise<void>>;
  syncLibraryRef: MutableRefObject<(() => Promise<void>) | null>;
  setBooks: Dispatch<SetStateAction<BookMeta[]>>;
  setActiveReader: Dispatch<SetStateAction<ActiveReader | null>>;
  setReaderParked: Dispatch<SetStateAction<boolean>>;
  invalidateReaderPrefetch: (bookId?: string) => void;
  consumeBookOpenData: (book: BookMeta, destination?: ReaderDestination) => Promise<PrefetchedBookOpenData>;
  showToast: (message: string) => void;
}) {
  const [openingBook, setOpeningBook] = useState(false);
  const [openingStatus, setOpeningStatus] = useState<string | null>(null);
  // null means a download is running but has not reported a byte count yet.
  const downloadingBooks = useRef(new Map<string, number | null>());
  const [downloadProgress, setDownloadProgress] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const [bookAssetRevisions, setBookAssetRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const missingBookAssets = useRef(new Map<string, number>());
  const readerOpenAttempt = useRef<{ bookId: string } | null>(null);
  const [pendingYoutubeOpen, setPendingYoutubeOpen] = useState<PendingYoutubeOpen | null>(null);

  const cancelOpenBook = useCallback((ids?: readonly string[]) => {
    const attempt = readerOpenAttempt.current;
    if (!attempt || (ids && !ids.includes(attempt.bookId))) return;
    readerOpenAttempt.current = null;
    setOpeningBook(false);
  }, []);

  const prepareVideoSubtitlesBeforeReading = useCallback(
    async (
      book: BookMeta,
      onProgress: (message: string, percent: number | null) => void,
    ): Promise<boolean> => {
      const { tryFetchMediaCaptionsAndSave, prepareVideoTranscript } = await import(
        '../lib/media/prepareVideoTranscript'
      );
      return prepareVideoSubtitles(book, onProgress, {
        shouldDelegateTranscript: shouldDelegateYoutubeTranscript,
        enqueueDesktopTranscriptJob: enqueueDesktopYoutubeTranscriptJob,
        isMobile: isAndroidRuntime() || isIosRuntime(),
        tryFetchMediaCaptionsAndSave,
        prepareVideoTranscript,
        getAllBooks,
        updateBookMeta,
        replaceBookInState: (refreshed) =>
          setBooks((prev) => prev.map((b) => (b.id === refreshed.id ? refreshed : b))),
        showToast,
        translate,
      });
    },
    [setBooks, showToast],
  );

  const setBookDownload = useCallback((bookId: string, percent: number | null | undefined) => {
    const progress = downloadingBooks.current;
    if (percent === undefined) progress.delete(bookId);
    else progress.set(bookId, percent);
    setDownloadProgress(new Map(progress));
  }, []);

  const updateBookPageFiles = useCallback(
    (bookId: string, files: BookPageFiles | null) => {
      if (!files) return;
      const previousMissing = missingBookAssets.current.get(bookId);
      if (files.missing.length) missingBookAssets.current.set(bookId, files.missing.length);
      else missingBookAssets.current.delete(bookId);
      if (previousMissing !== undefined && files.missing.length < previousMissing) {
        invalidateReaderPrefetch(bookId);
        setBookAssetRevisions((previous) => {
          const revisions = new Map(previous);
          revisions.set(bookId, (revisions.get(bookId) ?? 0) + 1);
          return revisions;
        });
      }
    },
    [invalidateReaderPrefetch],
  );

  // The shelf stays usable. The cover shows how many bytes of this book have
  // arrived, and leaving the page does not cancel the download.
  const downloadBookFiles = useCallback(
    (book: BookMeta, requiredForReading = true) => {
      if (downloadingBooks.current.has(book.id)) return;
      const unavailable = requiredForReading
        ? translate('这本书的文件还没下载到这台设备')
        : translate('部分书内图片或媒体文件尚未下载。');
      if (book.isPrivate) {
        showToast(unavailable);
        return;
      }
      downloadingBooks.current.set(book.id, null);
      void (async () => {
        let shown = false;
        const show = (percent: number | null) => {
          shown = true;
          setBookDownload(book.id, percent);
        };
        try {
          if (book.localComicArchive) {
            show(null);
            await syncLibraryRef.current?.();
            if ((await comicArchiveIsPresent(book.id)) === false) {
              showToast(translate('这本书的文件还没下载到这台设备'));
            }
          } else {
            show(null);
            const { listen } = await import('@tauri-apps/api/event');
            const unlisten = await listen<{ bookId: string; received: number; total: number }>(
              'book-page-download',
              (event) => {
                const { bookId, received, total } = event.payload;
                if (bookId !== book.id || total <= 0) return;
                show(Math.min(100, Math.round((received / total) * 100)));
              },
            );
            try {
              const found = await invoke<boolean>('download_book_page_pack', { bookId: book.id });
              const { bookPageFiles } = await import('../lib/native/bookAssets');
              const files = await bookPageFiles(book.id);
              updateBookPageFiles(book.id, files);
              if (files ? files.missing.length > 0 : !found) {
                showToast(unavailable);
              }
            } finally {
              unlisten();
            }
          }
        } catch (error) {
          console.warn('Could not download the book files', error);
          showToast(unavailable);
        } finally {
          downloadingBooks.current.delete(book.id);
          if (shown) setBookDownload(book.id, undefined);
        }
      })();
    },
    [setBookDownload, showToast, syncLibraryRef, updateBookPageFiles],
  );

  const openBookRef = useRef<
    ((book: BookMeta, destination?: ReaderDestination, options?: { skipVideoPrecheck?: boolean }) => Promise<boolean>) | null
  >(null);

  // Download a cloud-synced video file (MediaArchive) in resumable 4 MB Range
  // chunks with live percentage progress on the bookshelf card.
  const downloadBookMedia = useCallback(
    (book: BookMeta, destination?: ReaderDestination) => {
      if (downloadingBooks.current.has(book.id)) return;
      if (book.isPrivate) {
        showToast(translate('这本书的文件还没下载到这台设备'));
        return;
      }
      const isMobile = isAndroidRuntime() || isIosRuntime();
      downloadingBooks.current.set(book.id, 0);
      setBookDownload(book.id, 0);
      void (async () => {
        let unlisten: (() => void) | undefined;
        let shouldFallbackDesktopYoutube = false;
        try {
          const { listen } = await import('@tauri-apps/api/event');
          unlisten = await listen<{ bookId: string; received: number; total: number }>(
            'book-media-download',
            (event) => {
              const { bookId, received, total } = event.payload;
              if (bookId !== book.id || total <= 0) return;
              setBookDownload(book.id, Math.min(100, Math.round((received / total) * 100)));
            },
          );
          const found = await invoke<boolean>('download_book_media', { bookId: book.id });
          if (!found) {
            if (!isMobile && book.youtubeVideoId) {
              shouldFallbackDesktopYoutube = true;
              return;
            }
            showToast(
              isMobile
                ? translate('视频文件尚未同步到云端，请先在桌面端完成同步。')
                : translate('云端未找到该视频文件，请在原设备完成同步或重新导入。'),
            );
            return;
          }
          let readyBook = book;
          if (!book.downloadedVideo) {
            readyBook = { ...book, downloadedVideo: true };
            pendingBookUpdate.current = pendingBookUpdate.current
              .then(async () => {
                const updated = await updateBookMeta(book.id, { downloadedVideo: true });
                if (updated) setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
              })
              .catch((err) => console.error('Could not update downloaded video flag', err));
          }
          if (!activeReaderRef.current) {
            void openBookRef.current?.(readyBook, destination);
          } else {
            showToast(translate('视频已下载完成，点击即可播放。'));
          }
        } catch (error) {
          console.warn('Could not download synced video media', error);
          const code = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
          if ((code === 'cloudNotConnected' || code === 'cloudExpired') && !isMobile && book.youtubeVideoId) {
            shouldFallbackDesktopYoutube = true;
            return;
          }
          if (code === 'cloudNotConnected' || code === 'cloudExpired') {
            showToast(translate('请先在设置中连接云同步后再下载视频。'));
          } else {
            showToast(translate('视频下载中断，已保留进度，再次点击即可续传。'));
          }
        } finally {
          unlisten?.();
          downloadingBooks.current.delete(book.id);
          setBookDownload(book.id, undefined);
          if (shouldFallbackDesktopYoutube) {
            const cleared: BookMeta = book.downloadedVideo ? { ...book, downloadedVideo: false } : book;
            if (book.downloadedVideo) {
              pendingBookUpdate.current = pendingBookUpdate.current
                .then(async () => {
                  const updated = await updateBookMeta(book.id, { downloadedVideo: false });
                  if (updated) setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
                })
                .catch((err) => console.error('Could not clear stale downloaded video flag', err));
            }
            if (cleared.youtubeRestricted) {
              setPendingYoutubeOpen({
                book: cleared,
                destination,
                needsDownload: true,
              });
            } else if (!activeReaderRef.current) {
              void openBookRef.current?.({ ...cleared, mediaAsset: undefined }, destination);
            }
          }
        }
      })();
    },
    [activeReaderRef, pendingBookUpdate, setBookDownload, setBooks, showToast],
  );

  const openBook = useCallback(
    async (
      book: BookMeta,
      destination?: ReaderDestination,
      options?: { skipVideoPrecheck?: boolean },
    ) => {
      if (book.isPrivate && !canReadPrivate) {
        showToast(translate('未能解锁私密书架，请重试。'));
        return false;
      }
      cancelOpenBook();
      const currentReader = activeReaderRef.current;
      if (!currentReader || readerParkedRef.current || currentReader.bookId !== book.id) {
        readerLaunchOriginRef.current =
          book.format === 'video' ? null : captureBookLaunchOrigin(book.id, workspaceStage.current);
      }
      if (currentReader?.bookId === book.id) {
        const nextOpenSeq = readerParkedRef.current ? ++readerOpenSeqRef.current : currentReader.openSeq;
        setReaderParked(false);
        setActiveReader({
          bookId: book.id,
          openSeq: nextOpenSeq,
          View: currentReader.View,
          initialData: currentReader.initialData,
          ...destination,
        });
        return true;
      }
      if (book.format === 'video') releaseDesktopVideoForBook(book.id);

      const attempt = { bookId: book.id };
      readerOpenAttempt.current = attempt;
      // A comic whose ZIP is not on this device opens as a blank page with a
      // retry button. Download it first, and stay on the shelf if it does not arrive.
      if (isTauriApp() && book.localComicArchive) {
        const present = await comicArchiveIsPresent(book.id);
        if (readerOpenAttempt.current !== attempt) return false;
        if (present === false) {
          downloadBookFiles(book);
          return false;
        }
      }
      // Avoid flashing "读取中…" for fast (<120ms) single-chapter opens.
      const loadingTimer = window.setTimeout(() => {
        if (readerOpenAttempt.current === attempt) setOpeningBook(true);
      }, 120);
      try {
        const preOpen = await runVideoPreOpenCheck(book, {
          skipVideoPrecheck: options?.skipVideoPrecheck,
          isTauri: isTauriApp(),
          isMobile: isAndroidRuntime() || isIosRuntime(),
          isStale: () => readerOpenAttempt.current !== attempt,
          hasLocalMediaCopy,
          updateBookMeta,
          replaceBookInState: (updated) =>
            setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b))),
          isMediaPlaybackRestricted: async (pluginId, sourceUrl) => {
            if (import.meta.env.MODE === 'app-store') return false;
            const { tryCheckPluginMediaRestricted } = await import('../lib/native/pluginMediaImport');
            return tryCheckPluginMediaRestricted(pluginId, sourceUrl);
          },
          downloadBookMedia: (target) => downloadBookMedia(target, destination),
          hasMissingVideoSubtitles: async (bookId) => {
            const { hasMissingVideoSubtitles } = await import('../lib/media/prepareVideoTranscript');
            return hasMissingVideoSubtitles(bookId);
          },
          prepareSubtitles: prepareVideoSubtitlesBeforeReading,
          getAllBooks,
          onShowOpening: () => setOpeningBook(true),
          onOpeningStatus: setOpeningStatus,
          showToast,
          translate,
        });
        if (preOpen.action === 'abort') return false;
        if (preOpen.action === 'modal') {
          setPendingYoutubeOpen({
            book: preOpen.book,
            destination,
            needsDownload: preOpen.needsDownload,
          });
          return false;
        }
        book = preOpen.book;

        const {
          View,
          pdfOriginal,
          loadedChapters,
          annotations,
          bookmarks,
          chat,
          comicPageBlocks,
          pageFiles,
        } = await consumeBookOpenData(book, destination);
        if (readerOpenAttempt.current !== attempt) return false;
        let chapterResult = loadedChapters;
        // A synced book can arrive as a file with an empty chapter table. Parse
        // the file this device already has before giving up on the text.
        if (!chapterResult.chapters.length) {
          setOpeningBook(true);
          setOpeningStatus(translate('正在解析这本书…'));
          const { parseStoredOriginal } = await import('../lib/storage/parseStoredOriginal');
          const parsed = await parseStoredOriginal(book, (message) => {
            if (readerOpenAttempt.current === attempt) setOpeningStatus(message);
          }).catch((error) => {
            console.warn('Could not parse the stored original', error);
            return undefined;
          });
          if (readerOpenAttempt.current !== attempt) return false;
          if (parsed?.chapters.length) {
            chapterResult = { chapters: parsed.chapters, loadedIndices: undefined, fullyLoaded: true };
            if (parsed.book) {
              const parsedBook = parsed.book;
              setBooks((prev) => prev.map((item) => (item.id === parsedBook.id ? parsedBook : item)));
            }
          }
        }
        if (!chapterResult.chapters.length) {
          showToast(translate('无法加载书籍正文。'));
          return false;
        }
        // Auto-repair legacy imported books whose TOC was polluted by PDF->EPUB
        // converter paths (e.g. `/input/import-1/...pdf`) or repeated boilerplate
        // `<title>` tags, without losing progress or annotations.
        if (needsTocTitleRepair(book.toc)) {
          const targetBook = book;
          const applyRepair = (chaptersForRepair: typeof chapterResult.chapters) => {
            const { toc: repairedToc, changed } = repairTocFromChapters(
              targetBook.toc,
              chaptersForRepair,
              targetBook.title,
            );
            if (!changed) return;
            const titleByIndex = new Map(repairedToc.map((item) => [item.index, item.title]));
            for (const ch of chapterResult.chapters) {
              const repairedTitle = titleByIndex.get(ch.index);
              if (repairedTitle) ch.title = repairedTitle;
            }
            pendingBookUpdate.current = pendingBookUpdate.current
              .then(async () => {
                const updated = await updateBookMeta(targetBook.id, { toc: repairedToc });
                if (updated) {
                  setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
                }
              })
              .catch((err) => console.warn('Could not persist repaired TOC titles', err));
          };
          if (chapterResult.fullyLoaded) {
            applyRepair(chapterResult.chapters);
          } else {
            void getAllChaptersForBook(targetBook.id)
              .then((allChapters) => {
                if (allChapters.length > 0) applyRepair(allChapters);
              })
              .catch(() => {});
          }
        }
        // Restore missing embedded images for illustrated text books as well as
        // scans. Ordinary ebooks remain readable while their assets download.
        updateBookPageFiles(book.id, pageFiles);
        if (pageFiles?.missing.length) {
          downloadBookFiles(book, Boolean(comicPageBlocks));
          if (comicPageBlocks) return false;
        }
        setReaderParked(false);
        setActiveReader({
          bookId: book.id,
          openSeq: ++readerOpenSeqRef.current,
          View,
          initialData: {
            chapters: chapterResult.chapters,
            comicPageBlocks,
            loadedChapterIndices: chapterResult.loadedIndices,
            chaptersFullyLoaded: chapterResult.fullyLoaded,
            annotations,
            bookmarks,
            chat,
            pdfOriginal,
          },
          ...destination,
        });
        return true;
      } catch (error) {
        if (readerOpenAttempt.current === attempt) {
          console.error('Could not load the book for reading', error);
          showToast(translate('无法加载书籍正文。'));
        }
        return false;
      } finally {
        window.clearTimeout(loadingTimer);
        if (readerOpenAttempt.current === attempt) {
          setOpeningStatus(null);
          cancelOpenBook();
        }
      }
    },
    [
      activeReaderRef,
      canReadPrivate,
      cancelOpenBook,
      consumeBookOpenData,
      downloadBookFiles,
      downloadBookMedia,
      prepareVideoSubtitlesBeforeReading,
      readerLaunchOriginRef,
      readerOpenSeqRef,
      readerParkedRef,
      setActiveReader,
      setBooks,
      setReaderParked,
      showToast,
      updateBookPageFiles,
      workspaceStage,
    ],
  );
  openBookRef.current = openBook;

  const openAnnotation = useCallback(
    (book: BookMeta, annotation: Annotation) => {
      openBook(book, {
        chapterIndex: annotation.chapterIndex,
        blockIndex: annotation.blockIndex,
        textOffset: annotation.startOffset,
        translationLanguage: annotation.translationLanguage,
      });
    },
    [openBook],
  );

  return {
    openingBook,
    openingStatus,
    downloadProgress,
    bookAssetRevisions,
    setBookAssetRevisions,
    missingBookAssets,
    readerOpenAttempt,
    pendingYoutubeOpen,
    setPendingYoutubeOpen,
    cancelOpenBook,
    updateBookPageFiles,
    downloadBookFiles,
    downloadBookMedia,
    prepareVideoSubtitlesBeforeReading,
    openBook,
    openAnnotation,
  };
}
