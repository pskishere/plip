/**
 * Decisions for the in-app agent's app controls.
 *
 * The tools call the same job, audiobook, and cloud functions the screens
 * already use. They do not click the UI, read the keychain, or start a
 * Dropbox sign-in. A phone only queues work: the saved engine is written
 * onto the desktop job, and no local model is started here.
 */
import { isEphemeralBookId } from '../../lib/books/ephemeralBook';
import { normalizeTranslationEngine, translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import { getEdgeVoiceById, narrationVoice, supportsLocalZipVoice } from '../../lib/audio/edgeVoices';
import { getLocalVoiceById, resolveLocalPlaybackVoice } from '../../lib/audio/localVoices';
import {
  bookHasNoTranslation,
  compareDesktopTaskOrder,
  isImageBookTranslation,
  isListedDesktopTask,
  type QueueBook,
} from '../../lib/media/desktopWorkerPolicy';

export const AGENT_APP_TOOLS = {
  listDesktopJobs: 'list_desktop_jobs',
  enqueueDesktopWork: 'enqueue_desktop_work',
  clearCloudAudiobookPack: 'clear_cloud_audiobook_pack',
  dropboxSyncStatus: 'get_dropbox_sync_status',
} as const;

export const AGENT_APP_TOOL_NAMES = [
  AGENT_APP_TOOLS.listDesktopJobs,
  AGENT_APP_TOOLS.enqueueDesktopWork,
  AGENT_APP_TOOLS.clearCloudAudiobookPack,
  AGENT_APP_TOOLS.dropboxSyncStatus,
] as const;

export type AgentAppToolName = (typeof AGENT_APP_TOOL_NAMES)[number];

export const AGENT_APP_ERRORS = {
  bookNotFound: 'book_not_found',
  ephemeralNotDesktop: 'ephemeral_not_desktop',
  imageBook: 'image_book',
  languageInvalid: 'language_invalid',
  packNotFound: 'pack_not_found',
  packAmbiguous: 'pack_ambiguous',
  packInProgress: 'pack_in_progress',
  cloudClearUnavailable: 'cloud_clear_unavailable',
  jobsUnavailable: 'jobs_unavailable',
  enqueueFailed: 'enqueue_failed',
  clearFailed: 'clear_failed',
  dropboxStatusUnavailable: 'dropbox_status_unavailable',
} as const;

export type AgentAppErrorCode = (typeof AGENT_APP_ERRORS)[keyof typeof AGENT_APP_ERRORS];

export interface AgentOperationBook {
  id: string;
  title: string;
  format?: string;
  localComicArchive?: boolean;
  totalChapters?: number;
}

/** Fields the model is allowed to see. Device ids and secrets stay off. */
export interface AgentDesktopJobView {
  id: string;
  kind: string;
  bookId: string;
  bookTitle: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  targetLanguage?: string;
  translationEngine?: string;
  audiobookPackId?: string;
  audiobookEngine?: string;
  audiobookVoice?: string;
  audiobookVoiceLabel?: string;
  completedChapters?: number;
  totalChapters?: number;
}

export interface AgentCloudPackView {
  packId: string;
  bookId: string;
  bookTitle: string;
  voiceLabel?: string;
}

export interface AgentAudiobookJobView {
  id: string;
  kind: string;
  bookId: string;
  bookTitle?: string;
  status: string;
  audiobookPackId?: string;
}

export interface SavedTtsChoice {
  engine: 'edge' | 'local_zipvoice';
  edgeVoice: string;
  localVoice: string;
  localEnglishVoice?: string;
}

const ACTIVE_JOB = new Set(['pending', 'running']);

export function projectDesktopJob(job: AgentDesktopJobView) {
  return {
    job_id: job.id,
    kind: job.kind,
    book_id: job.bookId,
    book_title: job.bookTitle,
    status: job.status,
    completed_chapters: job.completedChapters ?? null,
    total_chapters: job.totalChapters ?? null,
    error: job.error ? job.error.slice(0, 300) : null,
    target_language: job.targetLanguage ?? null,
    translation_engine: job.translationEngine ?? null,
    pack_id: job.audiobookPackId ?? null,
    audiobook_engine: job.audiobookEngine ?? null,
    voice_label: job.audiobookVoiceLabel ?? null,
  };
}

export function selectVisibleDesktopJobs(
  jobs: AgentDesktopJobView[],
  visibleBookIds: ReadonlySet<string>,
  books: QueueBook[],
  bookId?: string,
): AgentDesktopJobView[] {
  return jobs
    .filter((job) => {
      if (!visibleBookIds.has(job.bookId)) return false;
      if (bookId && job.bookId !== bookId) return false;
      if (!isListedDesktopTask(job)) return false;
      if (isImageBookTranslation(job, books)) return false;
      return true;
    })
    .slice()
    .sort(compareDesktopTaskOrder);
}

function isEphemeralBook(bookId: string): boolean {
  return isEphemeralBookId(bookId);
}

function asTranslationLanguage(language: string | undefined): TranslationLanguage | null {
  if (!language) return null;
  return language in translationLanguages ? language as TranslationLanguage : null;
}

export type EnqueueDesktopWorkPlan =
  | {
      ok: true;
      runsOn: 'desktop';
      kind: 'book_translation';
      params: {
        bookId: string;
        bookTitle: string;
        targetLanguage: string;
        translationEngine: string;
        totalChapters?: number;
      };
    }
  | {
      ok: true;
      runsOn: 'desktop';
      kind: 'book_audiobook';
      params: {
        bookId: string;
        bookTitle: string;
        engine: 'local_zipvoice' | 'edge';
        voice: string;
        voiceLabel: string;
        language: string | null;
        totalChapters?: number;
      };
    }
  | { ok: false; code: AgentAppErrorCode };

/**
 * Queue a whole-book translation or an audiobook pack for the desktop.
 *
 * `savedTranslationEngine` and `savedTts` are the reader's saved choices.
 * There is no argument for a different engine: the model cannot point a
 * phone at a local model, and this function never starts one.
 */
export function planEnqueueDesktopWork(input: {
  kind: 'book_translation' | 'book_audiobook';
  book: AgentOperationBook | null;
  language?: string;
  savedTranslationEngine?: unknown;
  savedBookLanguage?: string;
  savedDefaultLanguage?: string;
  savedTts?: SavedTtsChoice;
}): EnqueueDesktopWorkPlan {
  const book = input.book;
  if (!book) return { ok: false, code: AGENT_APP_ERRORS.bookNotFound };
  if (isEphemeralBook(book.id)) return { ok: false, code: AGENT_APP_ERRORS.ephemeralNotDesktop };

  if (input.kind === 'book_translation') {
    if (bookHasNoTranslation(book)) return { ok: false, code: AGENT_APP_ERRORS.imageBook };
    const explicit = input.language?.trim();
    if (explicit && !asTranslationLanguage(explicit)) {
      return { ok: false, code: AGENT_APP_ERRORS.languageInvalid };
    }
    const savedBook = asTranslationLanguage(input.savedBookLanguage);
    const savedDefault = asTranslationLanguage(input.savedDefaultLanguage);
    const targetLanguage = asTranslationLanguage(explicit) ?? savedBook ?? savedDefault ?? 'zh-CN';
    return {
      ok: true,
      runsOn: 'desktop',
      kind: 'book_translation',
      params: {
        bookId: book.id,
        bookTitle: book.title,
        targetLanguage,
        translationEngine: normalizeTranslationEngine(input.savedTranslationEngine),
        totalChapters: book.totalChapters,
      },
    };
  }

  const tts = input.savedTts ?? {
    engine: 'edge' as const,
    edgeVoice: 'en-US-AvaMultilingualNeural',
    localVoice: 'gentle-female',
    localEnglishVoice: 'british-male',
  };
  const narrationLanguage = asTranslationLanguage(input.language?.trim()) ?? null;
  if (input.language?.trim() && !narrationLanguage) {
    return { ok: false, code: AGENT_APP_ERRORS.languageInvalid };
  }
  const engine: 'local_zipvoice' | 'edge' =
    tts.engine === 'local_zipvoice' && supportsLocalZipVoice(narrationLanguage)
      ? 'local_zipvoice'
      : 'edge';
  const voice = engine === 'local_zipvoice'
    ? resolveLocalPlaybackVoice(tts, narrationLanguage)
    : narrationVoice(tts.edgeVoice, narrationLanguage);
  const voiceLabel = engine === 'local_zipvoice'
    ? getLocalVoiceById(voice).name
    : getEdgeVoiceById(voice).name;
  return {
    ok: true,
    runsOn: 'desktop',
    kind: 'book_audiobook',
    params: {
      bookId: book.id,
      bookTitle: book.title,
      engine,
      voice,
      voiceLabel,
      language: narrationLanguage,
      totalChapters: book.totalChapters,
    },
  };
}

export type ClearCloudPackPlan =
  | {
      ok: true;
      deleteCloud: true;
      packId: string;
      bookId: string;
      bookTitle: string;
      jobId?: string;
    }
  | {
      ok: false;
      code: AgentAppErrorCode;
      packs?: Array<{ pack_id: string; book_id: string; book_title: string }>;
    };

/**
 * One desktop-generated cloud audiobook pack.
 *
 * Clearable packs are cloud manifests for a visible book, plus a finished
 * desktop audiobook job for a visible book. A pack still being made is
 * refused. `deleteCloud` is always true: the caller passes that to
 * `deleteOfflineAudiobookPack`. Translation jobs are never selected.
 */
export function planClearCloudAudiobookPack(input: {
  packId?: string;
  bookId?: string;
  canDeleteCloud: boolean;
  cloudPacks: AgentCloudPackView[];
  jobs: AgentAudiobookJobView[];
  visibleBookIds: ReadonlySet<string>;
}): ClearCloudPackPlan {
  if (!input.canDeleteCloud) {
    return { ok: false, code: AGENT_APP_ERRORS.cloudClearUnavailable };
  }
  const packId = input.packId?.trim() || undefined;
  const bookId = input.bookId?.trim() || undefined;
  if (bookId && !input.visibleBookIds.has(bookId)) {
    return { ok: false, code: AGENT_APP_ERRORS.bookNotFound };
  }

  const audiobookJobs = input.jobs.filter(
    (job) => job.kind === 'book_audiobook' && job.audiobookPackId && input.visibleBookIds.has(job.bookId),
  );
  const jobByPack = new Map(audiobookJobs.map((job) => [job.audiobookPackId as string, job]));
  const clearable = new Map<string, { packId: string; bookId: string; bookTitle: string; jobId?: string }>();

  for (const pack of input.cloudPacks) {
    if (!input.visibleBookIds.has(pack.bookId)) continue;
    const job = jobByPack.get(pack.packId);
    if (job && ACTIVE_JOB.has(job.status)) continue;
    clearable.set(pack.packId, {
      packId: pack.packId,
      bookId: pack.bookId,
      bookTitle: pack.bookTitle,
      jobId: job?.kind === 'book_audiobook' ? job.id : undefined,
    });
  }
  for (const job of audiobookJobs) {
    if (job.status !== 'done' || !job.audiobookPackId || clearable.has(job.audiobookPackId)) continue;
    clearable.set(job.audiobookPackId, {
      packId: job.audiobookPackId,
      bookId: job.bookId,
      bookTitle: job.bookTitle ?? '',
      jobId: job.id,
    });
  }

  let matches = [...clearable.values()];
  if (packId) {
    const hit = matches.find((pack) => pack.packId === packId);
    if (!hit) {
      const active = audiobookJobs.find(
        (job) => job.audiobookPackId === packId && ACTIVE_JOB.has(job.status),
      );
      if (active) return { ok: false, code: AGENT_APP_ERRORS.packInProgress };
      return { ok: false, code: AGENT_APP_ERRORS.packNotFound };
    }
    matches = [hit];
  } else if (bookId) {
    matches = matches.filter((pack) => pack.bookId === bookId);
  } else {
    return { ok: false, code: AGENT_APP_ERRORS.packNotFound };
  }

  if (matches.length === 0) return { ok: false, code: AGENT_APP_ERRORS.packNotFound };
  if (matches.length > 1) {
    return {
      ok: false,
      code: AGENT_APP_ERRORS.packAmbiguous,
      packs: matches.map((pack) => ({
        pack_id: pack.packId,
        book_id: pack.bookId,
        book_title: pack.bookTitle,
      })),
    };
  }
  const chosen = matches[0];
  return {
    ok: true,
    deleteCloud: true,
    packId: chosen.packId,
    bookId: chosen.bookId,
    bookTitle: chosen.bookTitle,
    jobId: chosen.jobId,
  };
}

export interface DropboxSyncAgentStatus {
  ok: boolean;
  code?: AgentAppErrorCode;
  connected: boolean;
  account: string | null;
  last_sync: number | null;
  dropbox_supported: boolean;
}

/**
 * Connection only. Tokens, account ids, and anything else on the raw status
 * are dropped so the model cannot repeat them.
 */
export function dropboxStatusForAgent(status: {
  connected: boolean;
  account?: string | null;
  lastSync?: number | null;
  dropboxSupported?: boolean;
  accountId?: string | null;
  token?: string;
} | { unavailable: true }): DropboxSyncAgentStatus {
  if ('unavailable' in status) {
    return {
      ok: false,
      code: AGENT_APP_ERRORS.dropboxStatusUnavailable,
      connected: false,
      account: null,
      last_sync: null,
      dropbox_supported: false,
    };
  }
  return {
    ok: true,
    connected: status.connected === true,
    account: typeof status.account === 'string' && status.account.trim() ? status.account : null,
    last_sync: typeof status.lastSync === 'number' ? status.lastSync : null,
    dropbox_supported: status.dropboxSupported !== false,
  };
}
