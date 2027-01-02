import React, { useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { formatDuration } from '../../lib/native/mediaArchive';
import { PopoverPresence } from '../common/MotionPresence';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import { Forward15, Loader2, Pause, Play, Rewind15 } from '../icons/IconfontIcons';
import type { MediaPlaybackController } from '../../hooks/useMediaPlayback';

const RATES = [0.75, 1, 1.25, 1.5, 2, 2.5];

export interface MobileVideoPlaybackDockProps {
  controller: MediaPlaybackController;
  miniMode: boolean;
  onToggleMiniMode: () => void;
  /** Whether a hairline divider should separate the video bar from the reader tool actions below. */
  hasToolsBelow: boolean;
}

function VideoVisibilityGlyph({ minimized }: { minimized: boolean }) {
  const small = minimized ? { x: 3.5, y: 11.5 } : { x: 11.5, y: 11.5 };
  return (
    <svg viewBox="0 0 24 24" className="size-[19px]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.75" y="4.75" width="18.5" height="14.5" rx="2.5" />
      <rect x={small.x} y={small.y} width="8" height="7.5" rx="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Full-width touch-first video playback bar embedded inside the mobile reader
 * bottom dock (`ReaderBottomHud`). Keeps all buttons at generous 40–44px touch
 * targets regardless of how small the floating PiP video window is pinched.
 */
export const MobileVideoPlaybackDock = React.memo(function MobileVideoPlaybackDock({
  controller,
  miniMode,
  onToggleMiniMode,
  hasToolsBelow,
}: MobileVideoPlaybackDockProps) {
  const [rateOpen, setRateOpen] = useState(false);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const ratePanelRef = useRef<HTMLDivElement>(null);
  const rateTriggerRef = useRef<HTMLButtonElement>(null);
  const scrubbingRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const lastHapticAtRef = useRef(0);

  useOutsideDismiss({
    open: rateOpen,
    onDismiss: () => setRateOpen(false),
    isInside: (target) =>
      Boolean(ratePanelRef.current?.contains(target) || rateTriggerRef.current?.contains(target)),
  });

  const duration = controller.duration > 0 ? controller.duration : 0;
  const shownTime = scrubTime ?? controller.currentTime;
  const fraction = duration > 0 ? Math.min(100, Math.max(0, (shownTime / duration) * 100)) : 0;

  const finishScrub = () => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    const target = pendingSeekRef.current;
    pendingSeekRef.current = null;
    setScrubTime(null);
    if (target !== null) {
      triggerHaptic('light');
      controller.seek(target);
    }
  };

  return (
    <div
      className={`relative px-3 pt-2 ${hasToolsBelow ? 'pb-0.5' : 'pb-1.5'}`}
    >
      <PopoverPresence>{rateOpen && (
        <div
          ref={ratePanelRef}
          role="radiogroup"
          aria-label={translate('播放速度')}
          style={{ '--plip-popover-origin': '12% 100%', '--plip-popover-offset': '6px' } as React.CSSProperties}
          className="mb-1.5 grid grid-cols-6 gap-[2px] rounded-full bg-[var(--plip-ctrl-fill)] p-[2px]"
        >
          {RATES.map((value) => {
            const selected = Math.abs(value - controller.rate) < 0.01;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => {
                  triggerHaptic('selection');
                  controller.setRate(value);
                  setRateOpen(false);
                }}
                className={`plip-nav-hit relative flex min-h-7 items-center justify-center rounded-full text-[11.5px] tabular-nums transition cursor-pointer ${
                  selected
                    ? 'bg-[var(--plip-surface)] font-semibold text-[var(--plip-accent)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]'
                    : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] active:scale-95'
                }`}
              >
                {value}×
              </button>
            );
          })}
        </div>
      )}</PopoverPresence>

      {/* Compact video progress scrubber with clear left/right timestamps */}
      <div className="flex items-center gap-2">
        <span className="min-w-[2.5rem] shrink-0 text-[10.5px] font-medium tabular-nums text-[var(--plip-ink-soft)]">
          {formatDuration(shownTime)}
        </span>
        <div className="relative flex min-w-0 flex-1 items-center">
          <input
            type="range"
            aria-label={translate('播放进度')}
            min={0}
            max={Math.max(duration, 0.1)}
            step={0.1}
            value={Math.min(shownTime, Math.max(duration, 0.1))}
            style={{ '--plip-chapter-fraction': `${fraction}%` } as React.CSSProperties}
            onPointerDown={(event) => {
              event.stopPropagation();
              scrubbingRef.current = true;
              pendingSeekRef.current = null;
            }}
            onChange={(event) => {
              const next = event.currentTarget.valueAsNumber;
              const now = performance.now();
              if (now - lastHapticAtRef.current >= 45) {
                lastHapticAtRef.current = now;
                triggerHaptic('selection');
              }
              if (scrubbingRef.current) {
                pendingSeekRef.current = next;
                setScrubTime(next);
              } else {
                controller.seek(next);
              }
            }}
            onPointerUp={finishScrub}
            onPointerCancel={finishScrub}
            onLostPointerCapture={finishScrub}
            className="plip-mobile-chapter-range min-w-0 touch-none"
          />
        </div>
        <span className="min-w-[2.5rem] shrink-0 text-right text-[10.5px] font-medium tabular-nums text-[var(--plip-ink-muted)]">
          {formatDuration(duration)}
        </span>
      </div>

      {/* Slim transport row: speed | -15s · Play/Pause · +15s | show/hide PiP */}
      <div className="mt-1 flex items-center justify-between gap-2">
        <button
          ref={rateTriggerRef}
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setRateOpen((open) => !open);
          }}
          aria-expanded={rateOpen}
          aria-label={`${translate('播放速度')} ${controller.rate}×`}
          className={`plip-nav-hit relative flex h-7 min-w-9 items-center justify-center rounded-full px-2 text-[11.5px] font-medium tabular-nums transition cursor-pointer active:scale-95 ${
            rateOpen || Math.abs(controller.rate - 1) > 0.01
              ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
              : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
          }`}
        >
          {controller.rate}×
        </button>

        <div className="flex items-center gap-3.5">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              controller.skip(-15);
            }}
            title={translate('快退 15 秒')}
            aria-label={translate('快退 15 秒')}
            className="plip-nav-hit relative flex size-10 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] active:scale-95"
          >
            <Rewind15 className="size-6" />
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('light');
              controller.toggle();
            }}
            title={controller.playing || controller.starting ? translate('暂停') : translate('播放')}
            aria-label={controller.playing || controller.starting ? translate('暂停') : translate('播放')}
            className="plip-nav-hit relative flex size-9 items-center justify-center rounded-full bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_2px_8px_-1px_color-mix(in_srgb,var(--plip-accent)_38%,transparent)] transition cursor-pointer hover:bg-[var(--plip-accent-hover)] active:scale-95"
          >
            {controller.starting && !controller.playing ? (
              <Loader2 className="size-[18px] motion-safe:animate-spin" aria-hidden="true" />
            ) : controller.playing ? (
              <Pause className="size-[18px]" />
            ) : (
              <Play className="ml-0.5 size-[18px]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              controller.skip(15);
            }}
            title={translate('快进 15 秒')}
            aria-label={translate('快进 15 秒')}
            className="plip-nav-hit relative flex size-10 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] active:scale-95"
          >
            <Forward15 className="size-6" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            onToggleMiniMode();
          }}
          aria-label={miniMode ? translate('显示视频') : translate('收起视频')}
          title={miniMode ? translate('显示视频') : translate('收起视频')}
          className={`plip-nav-hit relative flex size-9 items-center justify-center rounded-full transition cursor-pointer active:scale-95 ${
            miniMode
              ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
              : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
          }`}
        >
          <VideoVisibilityGlyph minimized={miniMode} />
        </button>
      </div>
    </div>
  );
});
