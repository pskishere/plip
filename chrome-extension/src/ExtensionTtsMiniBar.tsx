import { useMotionClosing } from '../../src/components/common/MotionPresence';
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  Volume2,
  X,
} from '../../src/components/icons/IconfontIcons';
import { triggerHaptic } from '../../src/lib/native/haptics';
import { extText } from './extI18n';
import type { BrowserTtsController } from './useBrowserTts';

interface ExtensionTtsMiniBarProps {
  title: string;
  tts: BrowserTtsController;
}

export function ExtensionTtsMiniBar({ title, tts }: ExtensionTtsMiniBarProps) {
  const closing = useMotionClosing();
  const isPlaying = tts.status === 'playing';
  const preview = tts.sentenceText?.trim() || '';

  return (
    <div
      role="region"
      aria-label="TTS Player"
      data-motion-state={closing ? 'closing' : 'open'}
      className="plip-mini-player plip-motion-popover plip-mini-player-card plip-eink-card pointer-events-auto relative w-full max-w-[min(92vw,540px)] overflow-hidden rounded-2xl"
    >
      <div className="flex items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="relative grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]">
            {isPlaying ? (
              <span
                className="flex h-3 w-3.5 items-end justify-center gap-[2px]"
                style={{ contain: 'strict', willChange: 'transform' }}
                aria-hidden="true"
              >
                <span className="plip-eq-bar !w-[2.5px] !h-[7px]" />
                <span className="plip-eq-bar !w-[2.5px] !h-[12px]" />
                <span className="plip-eq-bar !w-[2.5px] !h-[8px]" />
              </span>
            ) : (
              <Volume2 className="size-4" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold leading-snug tracking-[-0.01em] text-[var(--plip-ink)]">
              {title}
            </div>
            {preview && (
              <p className="mt-0.5 truncate text-[11.5px] text-[var(--plip-ink-soft)]">
                {preview}
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              tts.cycleRate();
            }}
            title={extText('切换朗读语速')}
            aria-label={extText('切换朗读语速')}
            className="plip-nav-hit plip-press-control relative inline-flex h-7 items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-surface-muted)] px-2 font-mono text-[11px] font-medium tabular-nums text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
          >
            {tts.rate.toFixed(tts.rate % 1 === 0 ? 1 : 2)}x
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              tts.step(-1);
            }}
            title={extText('上一段')}
            aria-label={extText('上一段')}
            className="plip-nav-hit relative flex size-8 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              tts.togglePlay();
            }}
            title={isPlaying ? extText('暂停朗读') : extText('继续朗读')}
            aria-label={isPlaying ? extText('暂停朗读') : extText('继续朗读')}
            className="plip-nav-hit group relative flex size-9 cursor-pointer items-center justify-center rounded-full"
          >
            <span className="grid size-8.5 place-items-center rounded-full bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_2px_8px_-1px_color-mix(in_srgb,var(--plip-accent)_38%,transparent)] transition-colors group-hover:bg-[var(--plip-accent-hover)]">
              {isPlaying ? (
                <Pause className="size-4" aria-hidden="true" />
              ) : (
                <Play className="ml-0.5 size-[15px]" aria-hidden="true" />
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              tts.step(1);
            }}
            title={extText('下一段')}
            aria-label={extText('下一段')}
            className="plip-nav-hit relative flex size-8 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <ChevronRight className="size-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              tts.stop();
            }}
            title={extText('停止朗读')}
            aria-label={extText('停止朗读')}
            className="plip-close-button grid shrink-0 cursor-pointer place-items-center text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <X aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
