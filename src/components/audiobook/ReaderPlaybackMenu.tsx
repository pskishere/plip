import { useEffect, useId, useRef } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import type { AudioPlaybackStatus } from '../../hooks/useAudiobook';
import { PopoverPresence } from '../common/MotionPresence';
import { BookOpen, Forward15, Headphones, Loader2, Pause, Play, Rewind15, X } from '../icons/IconfontIcons';

export interface ReaderPlaybackControls {
  status: AudioPlaybackStatus;
  onLocate: () => void;
  onTogglePlay: () => void;
  onSkipSeconds: (seconds: number) => void;
  onStop: () => void;
}

export function ReaderPlaybackMenu({ controls, open, onToggle, onClose }: {
  controls: ReaderPlaybackControls;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
}) {
  useLocale();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const playing = controls.status === 'playing' || controls.status === 'loading';

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) onClose();
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open, onClose]);

  const actionClass = 'grid size-11 shrink-0 place-items-center rounded-xl text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]';
  const actions = [
    { label: translate("定位到当前朗读位置"), icon: BookOpen, onClick: () => { onClose(); controls.onLocate(); } },
    { label: translate("快退 15 秒"), icon: Rewind15, onClick: () => controls.onSkipSeconds(-15) },
    { label: translate(playing ? "暂停听书" : "继续听书"), icon: controls.status === 'loading' ? Loader2 : playing ? Pause : Play, onClick: controls.onTogglePlay },
    { label: translate("快进 15 秒"), icon: Forward15, onClick: () => controls.onSkipSeconds(15) },
    { label: translate("退出听书"), icon: X, onClick: () => { onClose(); controls.onStop(); } },
  ];

  return (
    <>
      <button
        ref={trigger}
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] active:scale-95 transition"
      >
        <Headphones aria-hidden="true" className="size-5" />
        <span>{translate(playing ? "听书中" : "听书")}</span>
      </button>
      <PopoverPresence>{open && (
        <div
          ref={panel}
          id={id}
          role="group"
          aria-label={translate("边看边听")}
          className="absolute bottom-[calc(100%+0.5rem)] right-2 z-10 flex gap-0.5 rounded-2xl bg-[var(--plip-surface)] p-1 shadow-[0_8px_28px_rgba(15,23,42,0.19)]"
        >
          {actions.map(({ label, icon: Icon, onClick }, index) => (
            <button
              key={index}
              type="button"
              aria-label={label}
              title={label}
              onClick={onClick}
              className={actionClass + (index === 2 ? ' bg-[var(--plip-accent-soft)] !text-[var(--plip-accent)]' : '')}
            >
              <Icon aria-hidden="true" className={`size-5 ${Icon === Loader2 ? 'animate-spin' : ''}`} />
            </button>
          ))}
        </div>
      )}</PopoverPresence>
    </>
  );
}
