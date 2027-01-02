import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { BookMeta } from '../types/book';
import type { TranslationLanguage } from '../lib/ai/translationTypes';
import { isTauriApp } from '../lib/native/tauriBridge';
import { localModelCoordinator } from '../lib/native/localModelResourceGuard';
import {
  chapterRangesContain,
  downloadOfflineAudiobookPack,
  listCloudOfflineAudiobookPacks,
  listLocalOfflineAudiobookPacks,
  OFFLINE_AUDIOBOOK_CHANGED_EVENT,
  type CloudAudiobookPackSummary,
  type LocalAudiobookPackSummary,
} from '../lib/audio/offlineAudiobook';
import { getDesktopComputeJobsForBook } from '../lib/media/desktopComputeJobs';
import { getLiveAudiobookProgressForBook } from '../lib/media/deviceEventBus';
import { isHandheldDevice } from '../lib/mobilePerf';
import {
  findMatchingLocalPackId,
  scoreAudiobookPackMatch,
  type CachedAudio,
} from './audiobookHelpers';

export type EnsureRemoteChapterPackFn = (
  bookId: string,
  chIdx: number,
  language: TranslationLanguage | null,
  preferredVoice: string,
  localPacks: readonly LocalAudiobookPackSummary[],
  preferredEngine?: string,
  preferredQuality?: string,
) => Promise<string | null>;

/**
 * Manages cached local offline audiobook packs and progressive single-chapter
 * remote pack downloads (LAN desktop peers, synced jobs, or cloud storage)
 * so playback reuses pre-synthesized `.plipaud` chapters instead of re-running TTS.
 */
export function useAudiobookRemotePacks({
  bookId,
  bookRef,
  prefetchCacheRef,
}: {
  bookId: string | undefined;
  bookRef: RefObject<BookMeta | null>;
  prefetchCacheRef: RefObject<Map<string, CachedAudio>>;
}) {
  const localPacksRef = useRef<{
    bookId: string;
    loaded: boolean;
    packs: LocalAudiobookPackSummary[];
  }>({ bookId: '', loaded: false, packs: [] });
  const localPacksLoadRef = useRef<{
    bookId: string;
    promise: Promise<LocalAudiobookPackSummary[]>;
  } | null>(null);
  const localPacksVersionRef = useRef(0);
  const cloudPacksCacheRef = useRef<{
    bookId: string;
    fetchedAt: number;
    packs: CloudAudiobookPackSummary[];
  } | null>(null);
  const chapterPullInFlightRef = useRef(new Map<string, Promise<string | null>>());
  const chapterPullMissCooldownRef = useRef(new Map<string, number>());
  const ensureRemoteChapterPackRef = useRef<EnsureRemoteChapterPackFn>(async () => null);

  const getLocalPacksForBook = useCallback(
    (targetBookId: string): LocalAudiobookPackSummary[] | Promise<LocalAudiobookPackSummary[]> => {
      if (!isTauriApp() || !targetBookId) return [];
      const cached = localPacksRef.current;
      if (cached.loaded && cached.bookId === targetBookId) return cached.packs;
      const inFlight = localPacksLoadRef.current;
      if (inFlight && inFlight.bookId === targetBookId) return inFlight.promise;
      const version = localPacksVersionRef.current;
      const promise = listLocalOfflineAudiobookPacks(targetBookId)
        .then((packs) => {
          if (localPacksVersionRef.current === version) {
            localPacksRef.current = { bookId: targetBookId, loaded: true, packs };
          }
          return packs;
        })
        .catch(() => [] as LocalAudiobookPackSummary[])
        .finally(() => {
          if (localPacksLoadRef.current?.promise === promise) {
            localPacksLoadRef.current = null;
          }
        });
      localPacksLoadRef.current = { bookId: targetBookId, promise };
      return promise;
    },
    [],
  );

  useEffect(() => {
    if (!isTauriApp()) return;
    if (bookId) {
      void getLocalPacksForBook(bookId);
    } else {
      localPacksRef.current = { bookId: '', loaded: false, packs: [] };
      localPacksLoadRef.current = null;
    }
  }, [bookId, getLocalPacksForBook]);

  useEffect(() => {
    if (!isTauriApp()) return;
    const handlePacksChanged = () => {
      localPacksVersionRef.current += 1;
      localPacksRef.current = { bookId: '', loaded: false, packs: [] };
      localPacksLoadRef.current = null;
      const cache = prefetchCacheRef.current;
      for (const [key, entry] of cache.entries()) {
        if (key.startsWith('offline|')) {
          if (entry.ready?.startsWith('blob:')) URL.revokeObjectURL(entry.ready);
          cache.delete(key);
        }
      }
      const activeBookId = bookRef.current?.id;
      if (activeBookId) {
        void getLocalPacksForBook(activeBookId);
      }
    };
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, handlePacksChanged);
    return () => {
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, handlePacksChanged);
    };
  }, [bookRef, getLocalPacksForBook, prefetchCacheRef]);

  const ensureRemoteChapterPack = useCallback(async (
    targetBookId: string,
    chIdx: number,
    language: TranslationLanguage | null,
    preferredVoice: string,
    localPacks: readonly LocalAudiobookPackSummary[],
    preferredEngine?: string,
    preferredQuality?: string,
  ): Promise<string | null> => {
    if (!isTauriApp() || !targetBookId || chIdx < 0) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

    const existingLocal = findMatchingLocalPackId(
      localPacks,
      chIdx,
      language,
      preferredVoice,
      preferredEngine,
      preferredQuality,
    );
    if (existingLocal) return existingLocal;

    const PULL_COOLDOWN_MS = 15_000;
    const CLOUD_LIST_TTL_MS = 20_000;
    let candidatePackId: string | null = null;
    let confirmedReady = false;

    // 1. Live SSE progress from an online desktop peer generating this book (zero I/O).
    const liveEntries = getLiveAudiobookProgressForBook(targetBookId, language);
    const liveKnownPackIds = new Set<string>();
    for (const entry of liveEntries) {
      if (entry.fromSelf || !entry.packId) continue;
      if (entry.availableChapters !== undefined) {
        liveKnownPackIds.add(entry.packId);
      }
      if (chapterRangesContain(entry.availableChapters, chIdx)) {
        candidatePackId = entry.packId;
        confirmedReady = true;
        break;
      }
    }

    // 2. Partial local pack whose manifest already lists `chIdx` as available remotely.
    if (!candidatePackId) {
      let bestLocal: LocalAudiobookPackSummary | null = null;
      let bestScore = -1;
      for (const pack of localPacks) {
        if ((pack.language ?? null) !== (language ?? null)) continue;
        if (!pack.availableChapters.includes(chIdx)) continue;
        if (pack.downloadedChapters.includes(chIdx)) return pack.packId;
        const score = scoreAudiobookPackMatch(pack, preferredVoice, preferredEngine, preferredQuality);
        if (!bestLocal || score > bestScore || (score === bestScore && pack.updatedAt > bestLocal.updatedAt)) {
          bestLocal = pack;
          bestScore = score;
        }
      }
      if (bestLocal) {
        candidatePackId = bestLocal.packId;
        confirmedReady = true;
      }
    }

    // 3. Synced desktop audiobook job with at least one finished chapter (not being built by this device).
    if (!candidatePackId) {
      const jobs = await getDesktopComputeJobsForBook(targetBookId, 'book_audiobook').catch(() => []);
      let bestJob: (typeof jobs)[number] | null = null;
      let bestJobScore = -1;
      for (const job of jobs) {
        if (!job.audiobookPackId) continue;
        if ((job.audiobookLanguage ?? null) !== (language ?? null)) continue;
        if (liveKnownPackIds.has(job.audiobookPackId)) continue;
        if (localModelCoordinator.hasActiveWorkloadPrefix(`desktop-audiobook:${job.id}`)) continue;
        if (job.status === 'done' || (job.completedChapters ?? 0) > 0) {
          const score = scoreAudiobookPackMatch(
            {
              voice: job.audiobookVoice ?? '',
              engine: job.audiobookEngine ?? '',
              quality: job.audiobookQuality,
            },
            preferredVoice,
            preferredEngine,
            preferredQuality,
          );
          if (!bestJob || score > bestJobScore || (score === bestJobScore && job.updatedAt > bestJob.updatedAt)) {
            bestJob = job;
            bestJobScore = score;
          }
        }
      }
      if (bestJob?.audiobookPackId) {
        candidatePackId = bestJob.audiobookPackId;
      }
    }

    // 4. Throttled cloud pack lookup for packs completed before this device synced jobs.
    if (!candidatePackId && isHandheldDevice()) {
      const now = Date.now();
      let cloudPacks: CloudAudiobookPackSummary[];
      if (cloudPacksCacheRef.current?.bookId === targetBookId && now - cloudPacksCacheRef.current.fetchedAt < CLOUD_LIST_TTL_MS) {
        cloudPacks = cloudPacksCacheRef.current.packs;
      } else {
        cloudPacks = await listCloudOfflineAudiobookPacks(targetBookId).catch(() => []);
        cloudPacksCacheRef.current = { bookId: targetBookId, fetchedAt: Date.now(), packs: cloudPacks };
      }
      let bestCloud: CloudAudiobookPackSummary | null = null;
      let bestScore = -1;
      for (const pack of cloudPacks) {
        if ((pack.language ?? null) !== (language ?? null)) continue;
        if (!pack.missingChapters.includes(chIdx)) continue;
        const score = scoreAudiobookPackMatch(pack, preferredVoice, preferredEngine, preferredQuality);
        if (!bestCloud || score > bestScore || (score === bestScore && pack.updatedAt > bestCloud.updatedAt)) {
          bestCloud = pack;
          bestScore = score;
        }
      }
      if (bestCloud) {
        candidatePackId = bestCloud.packId;
        confirmedReady = true;
      }
    }

    if (!candidatePackId) return null;
    const pullKey = `${candidatePackId}:${chIdx}`;
    const existingInFlight = chapterPullInFlightRef.current.get(pullKey);
    if (existingInFlight) return existingInFlight;

    if (!confirmedReady) {
      const lastMiss = chapterPullMissCooldownRef.current.get(pullKey) ?? 0;
      if (Date.now() - lastMiss < PULL_COOLDOWN_MS) return null;
    }

    const packIdToPull = candidatePackId;
    const pullPromise = downloadOfflineAudiobookPack(packIdToPull, [chIdx])
      .then((summary) => {
        if (summary.downloadedChapters.includes(chIdx)) {
          chapterPullMissCooldownRef.current.delete(pullKey);
          return summary.packId;
        }
        chapterPullMissCooldownRef.current.set(pullKey, Date.now());
        return null;
      })
      .catch(() => {
        chapterPullMissCooldownRef.current.set(pullKey, Date.now());
        return null;
      })
      .finally(() => {
        if (chapterPullInFlightRef.current.get(pullKey) === pullPromise) {
          chapterPullInFlightRef.current.delete(pullKey);
        }
      });

    chapterPullInFlightRef.current.set(pullKey, pullPromise);
    return pullPromise;
  }, []);

  ensureRemoteChapterPackRef.current = ensureRemoteChapterPack;

  return {
    localPacksRef,
    chapterPullInFlightRef,
    ensureRemoteChapterPackRef,
    getLocalPacksForBook,
    ensureRemoteChapterPack,
  };
}
