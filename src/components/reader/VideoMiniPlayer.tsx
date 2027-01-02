import { useEffect, useState } from 'react';
import { BookCover } from '../common/BookCover';
import { useMotionClosing } from '../common/MotionPresence';
import { Forward15, Pause, Play, Rewind15, X } from '../icons/IconfontIcons';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import {
  detachedVideo,
  repositionHeldVideo,
  skipDetachedVideo,
  stopDetachedVideo,
  subscribeDetachedVideo,
  toggleDetachedVideo,
  type DetachedVideoSession,
} from '../../lib/media/videoBackground';
import { formatClock } from '../../lib/utils/clock';

/**
 * The shelf bar for a video that is still playing after its reader closed.
 * It matches the audiobook bar's row: cover, title, skip, play, and stop.
 */
export function VideoMiniPlayer({ onOpen }: { onOpen: (bookId: string) => void }) {
  const closing = useMotionClosing();
  const [session, setSession] = useState<DetachedVideoSession | null>(detachedVideo);
  useEffect(() => subscribeDetachedVideo(setSession), []);
  useEffect(() => {
    if (!session) return;
    repositionHeldVideo();
  }, [session?.bookId, session?.session]);
  const position = session?.position ?? 0;
  const playing = session?.playing ?? false;
  const rate = session?.rate ?? 1;
  const duration = session?.duration ?? 0;
  const [shown, setShown] = useState(position);

  useEffect(() => {
    setShown(position);
    if (!playing) return;
    const started = performance.now();
    const base = position;
    const speed = rate > 0 ? rate : 1;
    const id = window.setInterval(() => {
      const next = base + ((performance.now() - started) / 1000) * speed;
      setShown(duration > 0 ? Math.min(duration, next) : next);
    }, 250);
    return () => window.clearInterval(id);
  }, [duration, playing, position, rate]);

  if (!session) return null;

  const clock = session.duration > 0
    ? `${formatClock(shown)} / ${formatClock(session.duration)}`
    : formatClock(shown);
  const detail = session.subtitle ? `${session.subtitle} · ${clock}` : clock;

  return (
    <div
      inert={closing}
      aria-hidden={closing || undefined}
      className="plip-mini-player pointer-events-none relative z-[var(--plip-z-hud)] flex justify-center px-3.5 sm:px-6"
    >
      <div className="pointer-events-auto relative w-full max-w-[430px] md:max-w-[460px] pointer-fine:md:max-w-[600px]">
        <div
          data-motion-state={closing ? 'closing' : 'open'}
          className="plip-motion-popover plip-mini-player-card relative w-full overflow-hidden rounded-2xl"
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2 sm:gap-3 sm:px-4 sm:py-2.5">
            <button
              type="button"
              onClick={() => onOpen(session.bookId)}
              aria-label={translate('打开《{title}》', { title: session.title })}
              className="group flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left sm:min-h-0 sm:gap-3"
            >
              <BookCover
                book={{
                  title: session.title,
                  author: session.author,
                  format: 'video',
                  coverDataUrl: session.coverDataUrl,
                  coverTheme: 'blue',
                }}
                size="thumb"
                className="shrink-0"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--plip-ink)] transition-colors group-hover:text-[var(--plip-accent)]">
                  {session.title}
                </span>
                <span className="mt-0.5 block truncate text-[11.5px] tabular-nums text-[var(--plip-ink-soft)]">
                  {detail}
                </span>
              </span>
            </button>

            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  skipDetachedVideo(-15, session);
                }}
                title={translate('快退 15 秒')}
                aria-label={translate('快退 15 秒')}
                className="relative plip-nav-hit flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Rewind15 className="size-[19px] sm:size-5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  toggleDetachedVideo(session);
                }}
                title={session.playing ? translate('暂停') : translate('播放')}
                aria-label={session.playing ? translate('暂停') : translate('播放')}
                className="relative plip-nav-hit group flex size-9 cursor-pointer items-center justify-center rounded-full sm:size-9"
              >
                <span className="grid size-8 place-items-center rounded-full bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_2px_8px_-1px_color-mix(in_srgb,var(--plip-accent)_38%,transparent)] transition-colors group-hover:bg-[var(--plip-accent-hover)] sm:size-8.5">
                  {session.playing ? (
                    <Pause key="pause" className="plip-motion-state-icon size-4" />
                  ) : (
                    <Play key="play" className="plip-motion-state-icon ml-0.5 size-[15px]" />
                  )}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  skipDetachedVideo(15, session);
                }}
                title={translate('快进 15 秒')}
                aria-label={translate('快进 15 秒')}
                className="relative plip-nav-hit flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Forward15 className="size-[19px] sm:size-5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  stopDetachedVideo(session);
                }}
                title={translate('停止')}
                aria-label={translate('停止')}
                className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                <X aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
