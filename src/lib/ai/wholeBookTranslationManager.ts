import { createChapterTranslator } from './bookTranslation';
import {
  createWholeBookTranslationManager,
  type ChapterTranslationUpdate,
  type StartWholeBookTranslationOptions,
  type TranslationProblem,
  type WholeBookJobPhase,
  type WholeBookProgress,
} from './wholeBookTranslationCore';
import { beginNativeBackgroundActivity, endNativeBackgroundActivity } from '../native/tauriBridge';
import { isLocalTranslationEngine, localModelCoordinator } from '../native/localModelResourceGuard';
import {
  CHAPTER_TRANSLATION_UPDATED_EVENT,
  emitChapterTranslationUpdated,
  WHOLE_BOOK_TRANSLATION_CHANGED_EVENT,
} from './translationEvents';
import {
  getBookChapter,
  getChapterTranslation,
  saveBookTranslationPackMeta,
  saveChapterTranslation,
} from '../storage/db';

export type {
  ChapterTranslationUpdate,
  StartWholeBookTranslationOptions,
  TranslationProblem,
  WholeBookJobPhase,
  WholeBookProgress,
};

export {
  classifyTranslationProblem,
  createEmptyChapterTranslation,
  describeChapterSource,
  hasReusableChapterTranslation,
  wholeBookJobKey,
  wholeBookProgressPercent,
} from './wholeBookTranslationCore';

function subscribeBrowserResumeSignals(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const onVisibility = () => {
    if (document.visibilityState === 'visible') listener();
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', listener);
  window.addEventListener('pageshow', listener);
  window.addEventListener('focus', listener);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', listener);
    window.removeEventListener('pageshow', listener);
    window.removeEventListener('focus', listener);
  };
}

export {
  CHAPTER_TRANSLATION_UPDATED_EVENT,
  emitChapterTranslationUpdated,
  WHOLE_BOOK_TRANSLATION_CHANGED_EVENT,
};

export const wholeBookTranslationManager = createWholeBookTranslationManager({
  getBookChapter,
  getChapterTranslation,
  saveChapterTranslation,
  savePackMeta: saveBookTranslationPackMeta,
  onSyncCheckpoint: (bookId) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('plip:request-cloud-sync', {
      detail: { notifyPeers: true, bookId },
    }));
  },
  createChapterTranslator,
  beginBackgroundActivity: beginNativeBackgroundActivity,
  endBackgroundActivity: endNativeBackgroundActivity,
  beforeStartEngine: async (engine, signal) => {
    if (!isLocalTranslationEngine(engine)) return;
    await localModelCoordinator.claim({ kind: 'translation', engine });
    signal.throwIfAborted();
  },
  isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
  isHidden: () => (typeof document === 'undefined' ? false : document.visibilityState !== 'visible'),
  subscribeResumeSignals: subscribeBrowserResumeSignals,
});

const WHOLE_BOOK_WORKLOAD_ID = 'whole-book-translation';

wholeBookTranslationManager.subscribe(() => {
  const activeJobs = wholeBookTranslationManager.getActiveJobsSnapshot();
  const activeLocalJobs = activeJobs.filter((job) => isLocalTranslationEngine(job.engine) && !job.waiting);
  if (activeLocalJobs.length > 0) {
    const engine = activeLocalJobs.some((job) => job.engine === 'hy_mt') ? 'hy_mt' : 'local';
    localModelCoordinator.registerWorkload({
      id: WHOLE_BOOK_WORKLOAD_ID,
      kind: 'translation',
      engine,
      pause: () => {
        for (const job of wholeBookTranslationManager.getActiveJobsSnapshot()) {
          if (isLocalTranslationEngine(job.engine)) {
            wholeBookTranslationManager.pause(job.bookId, job.engine, job.language, job.packId);
          }
        }
      },
    });
  } else {
    localModelCoordinator.unregisterWorkload(WHOLE_BOOK_WORKLOAD_ID);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WHOLE_BOOK_TRANSLATION_CHANGED_EVENT, {
      detail: { activeCount: activeJobs.length },
    }));
  }
});
