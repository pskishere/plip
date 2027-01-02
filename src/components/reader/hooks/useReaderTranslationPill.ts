import { useEffect, useMemo, useState } from 'react';
import { formatNumber, translate } from '../../../lib/i18n';
import { useLiveJobProgress } from '../../../lib/media/deviceEventBus';
import type { useBookTranslation } from '../../../hooks/useBookTranslation';
import type { useBookStudyAnnotations } from '../../../hooks/useBookStudyAnnotations';
import type { ActivePanel } from '../readerParts';

/**
 * Computes the floating reader translation / study status pill state,
 * including live desktop compute job progress and a 240ms debounce for inline translation.
 */
export function useReaderTranslationPill({
  leavingScreen,
  activePanel,
  translation,
  study,
  onOpenTranslationPanel,
}: {
  leavingScreen: boolean;
  activePanel: ActivePanel;
  translation: ReturnType<typeof useBookTranslation>;
  study: ReturnType<typeof useBookStudyAnnotations>;
  onOpenTranslationPanel: () => void;
}) {
  const rawLiveDesktopTranslationProgress = useLiveJobProgress(translation.desktopJob?.id);
  const liveDesktopTranslationProgress = translation.desktopJobActive
    ? rawLiveDesktopTranslationProgress
    : undefined;
  const [liveTranslationPillReady, setLiveTranslationPillReady] = useState(false);

  useEffect(() => {
    if (!translation.running) {
      setLiveTranslationPillReady(false);
      return;
    }
    const timer = window.setTimeout(() => setLiveTranslationPillReady(true), 240);
    return () => window.clearTimeout(timer);
  }, [translation.running]);

  return useMemo(() => {
    if (leavingScreen || activePanel === 'translation') return null;
    if (translation.wholeBook?.phase === 'running') {
      const wb = translation.wholeBook;
      const label = wb.waiting === 'offline'
        ? translate('等待网络恢复…')
        : wb.waiting === 'background'
          ? translate('返回后继续翻译…')
          : translate('整本翻译');
      const detail = wb.total > 0
        ? `${formatNumber(wb.completed)}/${formatNumber(wb.total)}`
        : undefined;
      return {
        label,
        detail,
        onOpenPanel: onOpenTranslationPanel,
        onStop: translation.stopTranslation,
      };
    }
    if (translation.desktopJobActive && translation.desktopJob) {
      const job = translation.desktopJob;
      const pct = Math.max(
        5,
        Math.round(
          (liveDesktopTranslationProgress
            ? liveDesktopTranslationProgress.progress
            : job.totalChapters
              ? (job.completedChapters ?? 0) / job.totalChapters
              : 0.1) * 100,
        ),
      );
      return {
        label:
          liveDesktopTranslationProgress?.stage === 'syncing'
            ? translate('桌面端已完成，正在同步到本机')
            : translate(job.status === 'pending' && !liveDesktopTranslationProgress ? '等待桌面端翻译…' : '桌面端翻译中'),
        detail: job.status === 'running' || liveDesktopTranslationProgress ? `${pct}%` : undefined,
        onOpenPanel: onOpenTranslationPanel,
        onStop: translation.stopTranslation,
      };
    }
    if (translation.running && liveTranslationPillReady) {
      return {
        label: translate(
          translation.runningPhase === 'prefetch'
            ? '预译后续段落…'
            : translation.usingDesktopLive
              ? '桌面端实时翻译…'
              : '正在翻译…',
        ),
        onOpenPanel: onOpenTranslationPanel,
        onStop: translation.stopTranslation,
      };
    }
    if (study.analyzing) {
      return {
        label: translate('正在生成精读解析…'),
        onOpenPanel: onOpenTranslationPanel,
        onStop: study.stopAnalysis,
      };
    }
    return null;
  }, [
    activePanel,
    leavingScreen,
    liveDesktopTranslationProgress,
    liveTranslationPillReady,
    onOpenTranslationPanel,
    study.analyzing,
    study.stopAnalysis,
    translation.desktopJob,
    translation.desktopJobActive,
    translation.running,
    translation.runningPhase,
    translation.stopTranslation,
    translation.usingDesktopLive,
    translation.wholeBook,
  ]);
}
