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
import { getBookChapter, getChapterTranslation, saveChapterTranslation } from '../storage/db';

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
  matchesCachedTranslationEngine,
  wholeBookJobKey,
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

export const wholeBookTranslationManager = createWholeBookTranslationManager({
  getBookChapter,
  getChapterTranslation,
  saveChapterTranslation,
  createChapterTranslator,
  beginBackgroundActivity: beginNativeBackgroundActivity,
  endBackgroundActivity: endNativeBackgroundActivity,
  isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
  isHidden: () => (typeof document === 'undefined' ? false : document.visibilityState !== 'visible'),
  subscribeResumeSignals: subscribeBrowserResumeSignals,
});
