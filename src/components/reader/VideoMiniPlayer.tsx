import { useEffect, useState } from 'react';
import { BookCover } from '../common/BookCover';
import { Forward15, Pause, Play, Rewind15, X } from '../icons/IconfontIcons';
import { translate } from '../../lib/i18n';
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
    <div className="plip-mini-player pointer-events-none relative z-30 flex justify-center px-3.5 sm:px-6">
      <div className="pointer-events-auto relative w-full max-w-[760px]">
        <div className="relative w-full overflow-hidden rounded-2xl bg-[var(--plip-surface)]/88 shadow-[0_14px_38px_rgba(15,23,42,0.13),0_2px_8px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.45)] backdrop-blur-md backdrop-saturate-150">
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
                size="sm"
                className="!w-7 !h-10 shrink-0 sm:!w-8 sm:!h-11"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-bold group-hover:text-[var(--plip-accent)]">
                  {session.title}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-[var(--plip-ink-soft)]">
                  {detail}
                </span>
              </span>
            </button>

            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
              <button
                type="button"
                onClick={() => skipDetachedVideo(-15, session)}
                title={translate('快退 15 秒')}
                aria-label={translate('快退 15 秒')}
                className="flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Rewind15 className="size-[19px] sm:size-5" />
              </button>
              <button
                type="button"
                onClick={() => toggleDetachedVideo(session)}
                title={session.playing ? translate('暂停') : translate('播放')}
                aria-label={session.playing ? translate('暂停') : translate('播放')}
                className="group flex size-9 cursor-pointer items-center justify-center rounded-full sm:size-9"
              >
                <span className="grid size-8 place-items-center rounded-full bg-[var(--plip-accent)] text-white shadow-xs transition-colors group-hover:bg-[var(--plip-accent-hover)] sm:size-8.5">
                  {session.playing ? <Pause className="size-4" /> : <Play className="size-[15px]" />}
                </span>
              </button>
              <button
                type="button"
                onClick={() => skipDetachedVideo(15, session)}
                title={translate('快进 15 秒')}
                aria-label={translate('快进 15 秒')}
                className="flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
              >
                <Forward15 className="size-[19px] sm:size-5" />
              </button>
              <button
                type="button"
                onClick={() => stopDetachedVideo(session)}
                title={translate('停止')}
                aria-label={translate('停止')}
                className="flex size-8 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-7 plip-close-button"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
