/**
 * Public facade for local storage (IndexedDB on web, Tauri SQLite on native).
 * Kept at `src/lib/storage/db.ts` as a stable entry point re-exporting from
 * layered domain modules so callers and Vite HMR module URLs stay untouched.
 */
export {
  LOCAL_LIBRARY_MUTATION_EVENT,
  setKvBackendOverride,
  getKV,
  setKV,
  setKvBatch,
  getKvPrefixStats,
  type LocalLibraryMutationKind,
  type KvBackend,
  type KvPrefixEntryStat,
} from './dbCore';

export {
  getCachedAllChaptersForBook,
  getComicPageBlocks,
  getBookChapter,
  getAllChaptersForBook,
  type ComicPageBlocks,
} from './dbChapters';

export {
  ORIGINAL_FILE_FORMATS,
  getOriginalPdf,
  getOriginalBookFile,
  listOriginalBookFileIds,
  saveOriginalBookFile,
  saveOriginalPdf,
  saveMediaSubtitleChapters,
  replaceBookChapters,
  putStoredMediaFile,
  getStoredMediaFile,
  saveBookWithChapters,
  getBook,
  getAllBooks,
  getAllCollections,
  saveCollection,
  deleteCollection,
  updateBookMeta,
  deleteBook,
  readWebSyncLibrary,
  applyWebSyncLibrary,
  searchAllBooksText,
  type OriginalBookFile,
} from './dbBooks';

export {
  getAnnotationsForBook,
  getAllAnnotations,
  saveAnnotation,
  deleteAnnotation,
  getBookmarksForBook,
  getAllBookmarks,
  saveBookmark,
  deleteBookmark,
  getAiChat,
  saveAiChat,
  getAgentHistory,
} from './dbAnnotations';

export {
  getDefaultTranslationPreferences,
  saveDefaultTranslationPreferences,
  getDesktopComputeJobsStore,
  saveDesktopComputeJobsStore,
  chapterTranslationKey,
  getBookTranslationPacks,
  saveBookTranslationPackMeta,
  deleteBookTranslationPack,
  getBookTranslationPackStats,
  getBookTranslationStorageStats,
  getLocalMediaFileSize,
  getBookTranslationPreferences,
  saveBookTranslationPreferences,
  getChapterTranslation,
  saveChapterTranslation,
  getDefaultStudyPreferences,
  saveDefaultStudyPreferences,
  getBookStudyPreferences,
  saveBookStudyPreferences,
  getChapterStudyAnnotations,
  saveChapterStudyAnnotations,
  bookTocTranslationKey,
  getBookTocTranslationKv,
  saveBookTocTranslationKv,
  bookGlossaryKey,
  getBookGlossaryKv,
  saveBookGlossaryKv,
  type BookTranslationLanguageStat,
  type BookTranslationPackStat,
  type BookGlossaryKvPayload,
  type BookTocTranslationKvPayload,
} from './dbTranslations';

export {
  LOCAL_READING_STATS_KEY,
  getReaderSettings,
  saveReaderSettings,
  getAiSettings,
  saveAiSettings,
  getTtsSettings,
  saveTtsSettings,
  getDailyStats,
  migrateLegacyDailyStats,
  addTodayReadingSeconds,
  formatNotesAsMarkdown,
} from './dbSettings';
