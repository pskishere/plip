import { translate } from '../i18n';
import { synthesizeEdgeAudio } from '../native/tauriBridge';
import { getTtsSettings } from '../storage/db';
import { estimateSyllableEndFractions } from '../text/englishPhonics';
import type { EnglishWordPhonics } from '../text/englishPhonicsTypes';
import { resolveMonolingualEnglishVoice } from './edgeVoices';
import { claimGlobalPlayback, releaseGlobalPlayback } from './globalPlaybackCoordinator';

export type PhonicsBlendStep =
  | { type: 'idle' }
  | { type: 'syllable'; index: number }
  | { type: 'word' };

export interface PhonicsAudioPlayOptions {
  isPrivate?: boolean;
  rate?: number;
}

export interface PhonicsBlendOptions extends PhonicsAudioPlayOptions {
  onStep?: (step: PhonicsBlendStep) => void;
}

export interface PhonicsAudioControllerOptions {
  onPauseListening?: () => void;
  onError?: (msg: string) => void;
}

export interface PhonicsAudioController {
  playBlend(phonics: EnglishWordPhonics, options?: PhonicsBlendOptions): Promise<void>;
  playWord(word: string, options?: PhonicsAudioPlayOptions): Promise<void>;
  stop(): void;
}

const CLIP_CACHE_LIMIT = 80;
const BEFORE_WORD_GAP_MS = 240;
const SLOW_BLEND_RATE_FACTOR = 0.6;

const clipCache = new Map<string, string>();
const inFlightClips = new Map<string, Promise<string | null>>();

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(0.5, Math.min(1.5, Math.round(rate * 100) / 100));
}

function rememberClip(cacheKey: string, audioUrl: string) {
  if (clipCache.has(cacheKey)) {
    clipCache.delete(cacheKey);
  } else if (clipCache.size >= CLIP_CACHE_LIMIT) {
    const oldest = clipCache.keys().next().value;
    if (oldest !== undefined) clipCache.delete(oldest);
  }
  clipCache.set(cacheKey, audioUrl);
}

function loadEdgeClip(text: string, voice: string, rate: number): Promise<string | null> {
  const normalizedRate = clampRate(rate);
  const cacheKey = `${voice}|${normalizedRate}|${text}`;
  const cached = clipCache.get(cacheKey);
  if (cached) {
    clipCache.delete(cacheKey);
    clipCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }
  const existing = inFlightClips.get(cacheKey);
  if (existing) return existing;

  const promise = synthesizeEdgeAudio(text, voice, normalizedRate)
    .then((audioUrl) => {
      if (audioUrl) rememberClip(cacheKey, audioUrl);
      return audioUrl || null;
    })
    .catch(() => null)
    .finally(() => {
      inFlightClips.delete(cacheKey);
    });
  inFlightClips.set(cacheKey, promise);
  return promise;
}

async function resolveEnglishVoice(): Promise<string> {
  const settings = await getTtsSettings().catch(() => undefined);
  return resolveMonolingualEnglishVoice(settings?.edgeVoice);
}

function pickEnglishSpeechVoice(isPrivate: boolean): SpeechSynthesisVoice | undefined {
  if (typeof window === 'undefined' || !window.speechSynthesis) return undefined;
  const allVoices = window.speechSynthesis.getVoices();
  const candidates = isPrivate ? allVoices.filter((v) => v.localService) : allVoices;
  const normalizedLang = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().replaceAll('_', '-');
  return (
    candidates.find((v) => normalizedLang(v) === 'en-us') ??
    candidates.find((v) => normalizedLang(v).startsWith('en-')) ??
    candidates.find((v) => normalizedLang(v) === 'en')
  );
}

function fractionToSyllableIndex(fraction: number, endFractions: readonly number[]): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  for (let i = 0; i < endFractions.length; i += 1) {
    if (clamped <= endFractions[i]) return i;
  }
  return Math.max(0, endFractions.length - 1);
}

export function createPhonicsAudioController(
  opts: PhonicsAudioControllerOptions = {},
): PhonicsAudioController {
  let sessionId = 0;
  let activeAudio: HTMLAudioElement | null = null;
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  let cancelWaiter: (() => void) | null = null;
  let activeOnStep: ((step: PhonicsBlendStep) => void) | null = null;

  const clearAudioHandles = () => {
    const cancel = cancelWaiter;
    cancelWaiter = null;
    cancel?.();

    if (activeAudio) {
      try {
        activeAudio.onended = null;
        activeAudio.onerror = null;
        activeAudio.pause();
        activeAudio.currentTime = 0;
        activeAudio.src = '';
      } catch {}
      activeAudio = null;
    }

    if (activeUtterance) {
      activeUtterance = null;
      try {
        if (typeof window !== 'undefined') {
          window.speechSynthesis?.cancel();
        }
      } catch {}
    }
  };

  const stop = () => {
    sessionId += 1;
    clearAudioHandles();
    releaseGlobalPlayback('phonics-audio', stop);
    const stepCb = activeOnStep;
    activeOnStep = null;
    if (stepCb) {
      try {
        stepCb({ type: 'idle' });
      } catch {}
    }
  };

  const claimFocus = () => {
    claimGlobalPlayback({
      id: 'phonics-audio',
      usesSpeechSynthesis: true,
      stop,
    });
  };

  const waitMs = (mySession: number, ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (sessionId !== mySession) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (cancelWaiter === cancel) cancelWaiter = null;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(sessionId === mySession), ms);
      const cancel = () => {
        clearTimeout(timer);
        finish(false);
      };
      cancelWaiter = cancel;
    });

  const speakWithSystemAsync = (
    mySession: number,
    text: string,
    rate: number,
    isPrivate: boolean,
    syllableSync?: {
      endFractions: readonly number[];
      onSyllableIndex: (index: number) => void;
    },
  ): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (sessionId !== mySession) {
        resolve(false);
        return;
      }
      if (
        typeof window === 'undefined' ||
        !window.speechSynthesis ||
        !window.SpeechSynthesisUtterance
      ) {
        if (sessionId === mySession) {
          opts.onError?.(translate('当前设备没有该语言的发音。'));
        }
        resolve(false);
        return;
      }

      const voice = pickEnglishSpeechVoice(isPrivate);
      if (isPrivate && !voice) {
        if (sessionId === mySession) {
          opts.onError?.(translate('当前设备没有该语言的发音。'));
        }
        resolve(false);
        return;
      }

      const syncTimers: Array<ReturnType<typeof setTimeout>> = [];
      const clearSyncTimers = () => {
        for (const t of syncTimers) clearTimeout(t);
        syncTimers.length = 0;
      };

      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearSyncTimers();
        if (cancelWaiter === cancel) cancelWaiter = null;
        resolve(ok);
      };
      const cancel = () => finish(false);
      cancelWaiter = cancel;

      try {
        window.speechSynthesis.cancel();
      } catch {}

      const clampedRate = clampRate(rate);
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = voice?.lang ?? 'en-US';
      if (voice) utterance.voice = voice;
      utterance.rate = clampedRate;

      utterance.onstart = () => {
        if (!syllableSync || sessionId !== mySession) return;
        syllableSync.onSyllableIndex(0);
        const count = syllableSync.endFractions.length;
        if (count <= 1) return;
        const estimatedMs = Math.max(440, (count * 260) / clampedRate);
        for (let i = 1; i < count; i += 1) {
          const delayMs = Math.round(syllableSync.endFractions[i - 1] * estimatedMs);
          syncTimers.push(
            setTimeout(() => {
              if (sessionId === mySession && !settled) {
                syllableSync.onSyllableIndex(i);
              }
            }, delayMs),
          );
        }
      };

      utterance.onend = () => {
        if (activeUtterance === utterance) activeUtterance = null;
        finish(sessionId === mySession);
      };
      utterance.onerror = () => {
        if (activeUtterance === utterance) activeUtterance = null;
        if (sessionId === mySession) {
          opts.onError?.(translate('当前设备没有该语言的发音。'));
        }
        finish(false);
      };
      activeUtterance = utterance;
      window.speechSynthesis.speak(utterance);
    });

  const playAudioUrlAsync = (
    mySession: number,
    audioUrl: string,
    syllableSync?: {
      endFractions: readonly number[];
      onSyllableIndex: (index: number) => void;
    },
  ): Promise<'ended' | 'error' | 'cancelled'> =>
    new Promise((resolve) => {
      if (sessionId !== mySession || typeof Audio === 'undefined') {
        resolve(sessionId !== mySession ? 'cancelled' : 'error');
        return;
      }

      let rafId = 0;
      let lastSylIndex = -1;
      const stopRaf = () => {
        if (rafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        rafId = 0;
      };

      let settled = false;
      const finish = (outcome: 'ended' | 'error' | 'cancelled') => {
        if (settled) return;
        settled = true;
        stopRaf();
        if (cancelWaiter === cancel) cancelWaiter = null;
        resolve(outcome);
      };
      const cancel = () => finish('cancelled');
      cancelWaiter = cancel;

      const audio = new Audio(audioUrl);
      activeAudio = audio;

      const syncTick = () => {
        if (settled || sessionId !== mySession || !syllableSync) return;
        const dur = audio.duration;
        if (Number.isFinite(dur) && dur > 0) {
          const leadPad = Math.min(0.045, dur * 0.06);
          const tailPad = Math.min(0.115, dur * 0.16);
          const speechSpan = Math.max(0.12, dur - leadPad - tailPad);
          const fraction = (audio.currentTime - leadPad) / speechSpan;
          const idx = fractionToSyllableIndex(fraction, syllableSync.endFractions);
          if (idx !== lastSylIndex) {
            lastSylIndex = idx;
            syllableSync.onSyllableIndex(idx);
          }
        }
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(syncTick);
        }
      };

      audio.onended = () => {
        if (activeAudio === audio) activeAudio = null;
        finish(sessionId === mySession ? 'ended' : 'cancelled');
      };
      audio.onerror = () => {
        if (activeAudio === audio) activeAudio = null;
        finish(sessionId === mySession ? 'error' : 'cancelled');
      };
      void audio
        .play()
        .then(() => {
          if (sessionId !== mySession) {
            try {
              audio.pause();
            } catch {}
            finish('cancelled');
            return;
          }
          if (syllableSync) {
            lastSylIndex = 0;
            syllableSync.onSyllableIndex(0);
            if (typeof requestAnimationFrame === 'function') {
              rafId = requestAnimationFrame(syncTick);
            }
          }
        })
        .catch(() => {
          if (activeAudio === audio) activeAudio = null;
          finish(sessionId === mySession ? 'error' : 'cancelled');
        });
    });

  const speakSingleClip = async (
    mySession: number,
    text: string,
    rate: number,
    isPrivate: boolean,
    preResolvedVoice?: string,
    syllableSync?: {
      endFractions: readonly number[];
      onSyllableIndex: (index: number) => void;
    },
  ): Promise<boolean> => {
    const clean = text.trim();
    if (!clean || sessionId !== mySession) return false;

    const useSystemOnly =
      isPrivate || (typeof navigator !== 'undefined' && navigator.onLine === false);

    if (useSystemOnly) {
      return speakWithSystemAsync(mySession, clean, rate, isPrivate, syllableSync);
    }

    const voice = preResolvedVoice ?? (await resolveEnglishVoice());
    if (sessionId !== mySession) return false;

    const audioUrl = await loadEdgeClip(clean, voice, rate);
    if (sessionId !== mySession) return false;

    if (audioUrl) {
      const outcome = await playAudioUrlAsync(mySession, audioUrl, syllableSync);
      if (outcome === 'ended') return true;
      if (outcome === 'cancelled' || sessionId !== mySession) return false;
    }

    return speakWithSystemAsync(mySession, clean, rate, false, syllableSync);
  };

  const playWord = async (word: string, options: PhonicsAudioPlayOptions = {}) => {
    const clean = word.trim();
    if (!clean) return;
    stop();
    opts.onPauseListening?.();
    const mySession = ++sessionId;
    claimFocus();
    try {
      await speakSingleClip(mySession, clean, options.rate ?? 1, Boolean(options.isPrivate));
    } finally {
      if (sessionId === mySession) {
        releaseGlobalPlayback('phonics-audio', stop);
      }
    }
  };

  const playBlend = async (
    phonics: EnglishWordPhonics,
    options: PhonicsBlendOptions = {},
  ) => {
    stop();
    opts.onPauseListening?.();

    const mySession = ++sessionId;
    claimFocus();
    const isPrivate = Boolean(options.isPrivate);
    const wordRate = clampRate(options.rate ?? 1);
    const slowWordRate = clampRate(wordRate * SLOW_BLEND_RATE_FACTOR);
    const onStep = options.onStep ?? null;
    activeOnStep = onStep;

    const emitStep = (step: PhonicsBlendStep) => {
      if (sessionId !== mySession) return;
      try {
        onStep?.(step);
      } catch {}
    };

    try {
      const useSystemOnly =
        isPrivate || (typeof navigator !== 'undefined' && navigator.onLine === false);
      const voice = useSystemOnly ? undefined : await resolveEnglishVoice();
      if (sessionId !== mySession) return;

      // Pre-warm slow (0.6×) and normal (1.0×) real-word audio clips in parallel
      if (!useSystemOnly && voice) {
        void loadEdgeClip(phonics.word, voice, slowWordRate);
        void loadEdgeClip(phonics.word, voice, wordRate);
      }

      // Unified single-voice slow real-word playback with synchronized syllable highlight ->
      // brief pause -> normal-speed real-word playback (preserves authentic stress, schwa,
      // consonant clusters like `dr-`/`-fts`, Flap T, and coarticulation).
      const endFractions = estimateSyllableEndFractions(phonics.syllables);
      const slowOk = await speakSingleClip(
        mySession,
        phonics.word,
        slowWordRate,
        isPrivate,
        voice,
        {
          endFractions,
          onSyllableIndex: (index) => emitStep({ type: 'syllable', index }),
        },
      );
      if (!slowOk || sessionId !== mySession) return;

      const waited = await waitMs(mySession, BEFORE_WORD_GAP_MS);
      if (!waited || sessionId !== mySession) return;

      if (sessionId !== mySession) return;
      emitStep({ type: 'word' });
      await speakSingleClip(mySession, phonics.word, wordRate, isPrivate, voice);
    } finally {
      if (sessionId === mySession) {
        activeOnStep = null;
        emitStep({ type: 'idle' });
        releaseGlobalPlayback('phonics-audio', stop);
      }
    }
  };

  return {
    playBlend,
    playWord,
    stop,
  };
}
