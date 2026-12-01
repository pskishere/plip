import { memo } from 'react';
import { translate } from '../../lib/i18n';
import {
  Clock,
  Forward15,
  Loader2,
  Pause,
  Play,
  Rewind15,
  Sparkles,
  X,
} from '../icons/IconfontIcons';
import type { BookMeta } from '../../types/book';
import type {
  AudioPlaybackStatus,
  SleepTimerOption,
  SyncedSentence,
} from '../../hooks/useAudiobook';
import { BookCover } from '../common/BookCover';
import { useMotionClosing } from '../common/MotionPresence';

interface MiniPlayerBarProps {
  book: BookMeta;
  chapterTitle: string;
  currentSentence: SyncedSentence | null;
  sentenceIndex?: number;
  totalSentences?: number;
  voiceName?: string;
  sleepTimer?: SleepTimerOption;
  sleepRemainingSec?: number;
  status: AudioPlaybackStatus;
  rate: number;
  inReader?: boolean;
  inReaderToolbar?: boolean;
  desktopOnly?: boolean;
  onExpand: () => void;
  onTogglePlay: () => void;
  onSkipSeconds?: (delta: number) => void;
  onCycleRate?: () => void;
  onCycleSleep?: () => void;
  onStop: () => void;
}

export const MiniPlayerBar = memo(function MiniPlayerBar({
  book,
  chapterTitle,
  currentSentence,
  voiceName,
  sleepTimer = 0,
  sleepRemainingSec = 0,
  status,
  rate,
  inReader = false,
  inReaderToolbar = false,
  desktopOnly = false,
  onExpand,
  onTogglePlay,
  onSkipSeconds,
  onCycleRate,
  onCycleSleep,
  onStop,
}: MiniPlayerBarProps) {
  const closing = useMotionClosing();
  const sleepBadge =
    sleepTimer > 0 && sleepRemainingSec > 0
      ? translate("{value1}分", { value1: Math.ceil(sleepRemainingSec / 60) })
      : sleepTimer === -1
      ? translate("本章")
      : translate("定时");

  return (
    <div
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-mini-player pointer-events-none relative z-30 ${desktopOnly ? 'hidden pointer-fine:md:flex' : 'flex'} justify-center ${
        inReaderToolbar
          ? 'w-full max-w-[430px] md:max-w-[520px] pointer-fine:md:max-w-[760px]'
          : 'px-3.5 sm:px-6'
      } ${
        inReader && !inReaderToolbar
          ? 'plip-safe-x shrink-0 bg-[var(--plip-paper)] pt-2 pb-[max(14px,env(safe-area-inset-bottom,0px))] sm:pb-[max(16px,env(safe-area-inset-bottom,0px))]'
          : ''
      }`}
    >
      <div data-motion-state={closing ? 'closing' : 'open'} className="plip-motion-popover pointer-events-auto relative w-full max-w-[760px] overflow-hidden rounded-2xl bg-[var(--plip-surface)]/88 shadow-[0_14px_38px_rgba(15,23,42,0.13),0_2px_8px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.45)] backdrop-blur-xl backdrop-saturate-150">
        <div className="flex items-center justify-between gap-1.5 px-3 py-2 sm:gap-3.5 sm:px-4 sm:py-2.5">
          <button
            onClick={onExpand}
            aria-label={inReader ? translate("定位《{title}》当前朗读位置", { title: book.title }) : translate("打开《{title}》阅读页", { title: book.title })}
            title={inReader ? translate("定位到当前朗读位置") : undefined}
            className="group flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-left sm:min-h-0 sm:gap-3"
          >
            <div className="relative shrink-0">
              <BookCover book={book} size="sm" className="!w-7 !h-10 sm:!w-8 sm:!h-11" />
              {status === 'playing' && (
                <span className="absolute -right-1 -bottom-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] text-white ring-2 ring-[var(--plip-surface)]">
                  <span className="flex items-end gap-[1.5px] h-2.5">
                    <span className="plip-eq-bar !w-[2px] !h-[7px]" />
                    <span className="plip-eq-bar !w-[2px] !h-[10px]" />
                    <span className="plip-eq-bar !w-[2px] !h-[6px]" />
                  </span>
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-bold group-hover:text-[var(--plip-accent)]">
                  {inReader ? translate("听书") : book.title}
                </span>
                {!inReader && (
                  <span className="hidden sm:inline shrink-0 text-[11px] text-[var(--plip-ink-muted)] truncate max-w-[150px]">
                    · {chapterTitle}
                  </span>
                )}
                {voiceName && (
                  <span className="hidden md:inline-flex items-center gap-0.5 shrink-0 rounded-full bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                    <Sparkles className="h-2.5 w-2.5" />
                    {voiceName}
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-[11px] text-[var(--plip-ink-soft)]">
                {currentSentence?.text || (inReader ? chapterTitle : translate("点击进入阅读页定位当前朗读"))}
              </p>
            </div>
          </button>

          <div className="flex shrink-0 items-center sm:gap-1.5">
            {onCycleRate && (
              <button
                onClick={onCycleRate}
                title={translate("点击切换听书倍速")}
                aria-label={translate("切换听书倍速")}
                className="hidden sm:inline-flex items-center rounded-full bg-[var(--plip-paper)] px-2.5 py-1 text-[11px] font-semibold text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] cursor-pointer"
              >
                {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
              </button>
            )}

            {onCycleSleep && (
              <button
                onClick={onCycleSleep}
                title={translate("点击切换睡前定时")}
                aria-label={translate("切换睡前定时")}
                className={`hidden md:inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                  sleepTimer !== 0
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                <Clock className="h-3 w-3" />
                <span>{sleepBadge}</span>
              </button>
            )}

            {onSkipSeconds && (
              <button
                onClick={() => onSkipSeconds(-15)}
                title={translate("快退 15 秒")}
                aria-label={translate("快退 15 秒")}
                className="flex size-11 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Rewind15 className="size-5" />
              </button>
            )}

            <button
              onClick={onTogglePlay}
              title={status === 'playing' || status === 'loading' ? translate("暂停") : translate("继续听书")}
              aria-label={status === 'playing' || status === 'loading' ? translate("暂停听书") : translate("继续听书")}
              className="group flex size-11 cursor-pointer items-center justify-center rounded-full sm:size-9"
            >
              <span className="grid size-8.5 place-items-center rounded-full bg-[var(--plip-accent)] text-white shadow-xs transition-colors group-hover:bg-[var(--plip-accent-hover)]">
                <span key={status} className="plip-motion-state-icon grid place-items-center" aria-hidden="true">
                  {status === 'loading' ? (
                    <Loader2 className="size-4 motion-safe:animate-spin" />
                  ) : status === 'playing' ? (
                    <Pause className="size-4" />
                  ) : (
                    <Play className="size-[15px]" />
                  )}
                </span>
              </span>
            </button>

            {onSkipSeconds && (
              <button
                onClick={() => onSkipSeconds(15)}
                title={translate("快进 15 秒")}
                aria-label={translate("快进 15 秒")}
                className="flex size-11 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Forward15 className="size-5" />
              </button>
            )}

            <button
              onClick={onStop}
              title={translate("退出听书")}
              aria-label={translate("退出听书")}
              className="flex h-9 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-7 plip-close-button"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
