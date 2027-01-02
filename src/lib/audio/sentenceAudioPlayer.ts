import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../i18n';
import { synthesizeEdgeAudio } from '../native/tauriBridge';
import { getTtsSettings } from '../storage/db';
import {
  detectSentenceScriptLanguage,
  resolveMonolingualEnglishVoice,
  resolveSentenceVoice,
} from './edgeVoices';
import { claimGlobalPlayback, releaseGlobalPlayback } from './globalPlaybackCoordinator';

export type SentenceSpeechRate = 1 | 0.75;

export interface ActiveSentencePlayback {
  key: string;
  rate: SentenceSpeechRate;
  status: 'loading' | 'playing';
  /** Present when playing a multi-sentence sequence (e.g. a full paragraph). */
  groupKey?: string;
}

export interface SentencePlaybackItem {
  key: string;
  text: string;
}

export interface PlaySentenceRequest {
  key: string;
  text: string;
  language?: string | null;
  rate?: SentenceSpeechRate;
  isPrivate?: boolean;
  /** Optional ordered sentences to read sequentially with live per-sentence highlighting. */
  queue?: readonly SentencePlaybackItem[];
}

const CLIP_CACHE_LIMIT = 40;
const clipCache = new Map<string, string>();
const inFlightClips = new Map<string, Promise<string | null>>();

function rememberClip(cacheKey: string, audioUrl: string) {
  if (clipCache.has(cacheKey)) {
    clipCache.delete(cacheKey);
  } else if (clipCache.size >= CLIP_CACHE_LIMIT) {
    const oldest = clipCache.keys().next().value;
    if (oldest !== undefined) clipCache.delete(oldest);
  }
  clipCache.set(cacheKey, audioUrl);
}

function resolveEffectiveLanguage(
  language: string | null | undefined,
  text: string,
): string | null | undefined {
  if (language) return language;
  const han = text.match(/[\p{Script=Han}]/gu)?.length ?? 0;
  const latin = text.match(/[\p{Script=Latin}]/gu)?.length ?? 0;
  if (han === 0 && latin >= 2) return 'en';
  return language;
}

function resolveStudyItemVoice(
  preferredVoice: string,
  text: string,
  effectiveLang: string | null | undefined,
): string {
  const resolved = resolveSentenceVoice(preferredVoice, text, effectiveLang);
  const isPureEnglish =
    Boolean(effectiveLang && effectiveLang.toLowerCase().replaceAll('_', '-').startsWith('en'))
    && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text);
  if (isPureEnglish && resolved.includes('Multilingual')) {
    return resolveMonolingualEnglishVoice(preferredVoice);
  }
  return resolved;
}

function loadEdgeClip(text: string, voice: string, rate: SentenceSpeechRate): Promise<string | null> {
  const cacheKey = `${voice}|${rate}|${text}`;
  const cached = clipCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = inFlightClips.get(cacheKey);
  if (existing) return existing;
  const promise = synthesizeEdgeAudio(text, voice, rate)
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

function resolveSpeechSynthesisLang(language?: string | null, text = ''): string {
  const effective = resolveEffectiveLanguage(language, text);
  const raw = (effective || detectSentenceScriptLanguage(text) || 'en').trim().toLowerCase().replaceAll('_', '-');
  if (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-hans') return 'zh-CN';
  if (raw === 'zh-tw' || raw === 'zh-hant') return 'zh-TW';
  if (raw === 'zh-hk') return 'zh-HK';
  if (raw === 'en') return 'en-US';
  if (raw === 'ja') return 'ja-JP';
  if (raw === 'ko') return 'ko-KR';
  if (raw === 'fr') return 'fr-FR';
  if (raw === 'de') return 'de-DE';
  if (raw === 'es') return 'es-ES';
  return raw;
}

export function useSentenceAudioPlayer({
  onPauseListening,
  onToast,
}: {
  onPauseListening?: () => void;
  onToast?: (message: string) => void;
} = {}) {
  const [active, setActive] = useState<ActiveSentencePlayback | null>(null);
  const activeRef = useRef<ActiveSentencePlayback | null>(null);
  activeRef.current = active;

  const sessionIdRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const cancelWaiterRef = useRef<(() => void) | null>(null);
  const onPauseListeningRef = useRef(onPauseListening);
  onPauseListeningRef.current = onPauseListening;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const stop = useCallback(() => {
    sessionIdRef.current += 1;
    const cancelWaiter = cancelWaiterRef.current;
    cancelWaiterRef.current = null;
    cancelWaiter?.();
    if (audioRef.current) {
      try {
        audioRef.current.onended = null;
        audioRef.current.onerror = null;
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
        audioRef.current.src = '';
      } catch {}
      audioRef.current = null;
    }
    if (utteranceRef.current) {
      utteranceRef.current = null;
      try {
        window.speechSynthesis?.cancel();
      } catch {}
    }
    releaseGlobalPlayback('sentence-audio');
    setActive(null);
  }, []);

  const stopRef = useRef(stop);
  stopRef.current = stop;

  useEffect(() => () => stop(), [stop]);

  const speakWithSystemAsync = useCallback(
    (
      sessionId: number,
      key: string,
      text: string,
      language: string | null | undefined,
      rate: SentenceSpeechRate,
      isPrivate: boolean,
      groupKey?: string,
    ): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (typeof window === 'undefined' || !window.speechSynthesis || !window.SpeechSynthesisUtterance) {
          if (sessionIdRef.current === sessionId) {
            setActive(null);
            onToastRef.current?.(translate('当前设备没有该语言的发音。'));
          }
          resolve(false);
          return;
        }
        const targetLang = resolveSpeechSynthesisLang(language, text);
        const requestedLower = targetLang.toLowerCase();
        const base = requestedLower.split('-')[0];
        const allVoices = window.speechSynthesis.getVoices();
        const candidates = isPrivate ? allVoices.filter((v) => v.localService) : allVoices;
        const voice =
          candidates.find((v) => v.lang.toLowerCase().replaceAll('_', '-') === requestedLower) ??
          candidates.find((v) => v.lang.toLowerCase().split(/[-_]/)[0] === base);
        if (isPrivate && !voice) {
          if (sessionIdRef.current === sessionId) {
            setActive(null);
            onToastRef.current?.(translate('当前设备没有该语言的发音。'));
          }
          resolve(false);
          return;
        }

        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          if (cancelWaiterRef.current === cancel) cancelWaiterRef.current = null;
          resolve(ok);
        };
        const cancel = () => finish(false);
        cancelWaiterRef.current = cancel;

        try {
          window.speechSynthesis.cancel();
        } catch {}
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = voice?.lang ?? targetLang;
        if (voice) utterance.voice = voice;
        utterance.rate = rate;
        utterance.onstart = () => {
          if (sessionIdRef.current === sessionId) {
            setActive({ key, rate, status: 'playing', ...(groupKey ? { groupKey } : {}) });
          }
        };
        utterance.onend = () => {
          if (utteranceRef.current === utterance) utteranceRef.current = null;
          finish(sessionIdRef.current === sessionId);
        };
        utterance.onerror = () => {
          if (utteranceRef.current === utterance) utteranceRef.current = null;
          if (sessionIdRef.current === sessionId) {
            onToastRef.current?.(translate('当前设备没有该语言的发音。'));
          }
          finish(false);
        };
        utteranceRef.current = utterance;
        if (sessionIdRef.current === sessionId) {
          setActive({ key, rate, status: 'playing', ...(groupKey ? { groupKey } : {}) });
        }
        window.speechSynthesis.speak(utterance);
      }),
    [],
  );

  const playAudioUrlAsync = useCallback(
    (
      sessionId: number,
      key: string,
      rate: SentenceSpeechRate,
      audioUrl: string,
      groupKey?: string,
    ): Promise<'ended' | 'error' | 'cancelled'> =>
      new Promise((resolve) => {
        if (sessionIdRef.current !== sessionId) {
          resolve('cancelled');
          return;
        }
        let settled = false;
        const finish = (outcome: 'ended' | 'error' | 'cancelled') => {
          if (settled) return;
          settled = true;
          if (cancelWaiterRef.current === cancel) cancelWaiterRef.current = null;
          resolve(outcome);
        };
        const cancel = () => finish('cancelled');
        cancelWaiterRef.current = cancel;

        const audio = new Audio(audioUrl);
        audioRef.current = audio;
        audio.onended = () => {
          if (audioRef.current === audio) audioRef.current = null;
          finish(sessionIdRef.current === sessionId ? 'ended' : 'cancelled');
        };
        audio.onerror = () => {
          if (audioRef.current === audio) audioRef.current = null;
          finish(sessionIdRef.current === sessionId ? 'error' : 'cancelled');
        };
        void audio
          .play()
          .then(() => {
            if (sessionIdRef.current !== sessionId) {
              try {
                audio.pause();
              } catch {}
              finish('cancelled');
              return;
            }
            setActive({ key, rate, status: 'playing', ...(groupKey ? { groupKey } : {}) });
          })
          .catch(() => {
            if (audioRef.current === audio) audioRef.current = null;
            finish(sessionIdRef.current === sessionId ? 'error' : 'cancelled');
          });
      }),
    [],
  );

  const play = useCallback(
    async ({ key, text, language, rate = 1, isPrivate = false, queue }: PlaySentenceRequest) => {
      const items: SentencePlaybackItem[] = queue?.length
        ? queue
            .map((item) => ({ key: item.key, text: item.text.trim() }))
            .filter((item) => item.text.length > 0)
        : text.trim()
          ? [{ key, text: text.trim() }]
          : [];
      if (!items.length) return;

      const groupKey = queue?.length ? key : undefined;

      // Clicking the already active button stops playback.
      const current = activeRef.current;
      if (
        current &&
        current.rate === rate &&
        ((groupKey && current.groupKey === groupKey) || (!groupKey && current.key === key))
      ) {
        stop();
        return;
      }

      stop();
      onPauseListeningRef.current?.();
      claimGlobalPlayback({
        id: 'sentence-audio',
        usesSpeechSynthesis: true,
        stop: () => stopRef.current(),
      });

      const sessionId = ++sessionIdRef.current;
      const useSystemOnly = isPrivate || (typeof navigator !== 'undefined' && !navigator.onLine);
      const ttsSettings = useSystemOnly ? undefined : await getTtsSettings().catch(() => undefined);
      if (sessionIdRef.current !== sessionId) return;
      const preferredVoice = ttsSettings?.edgeVoice || 'zh-CN-XiaoxiaoNeural';

      for (let i = 0; i < items.length; i += 1) {
        if (sessionIdRef.current !== sessionId) return;
        const item = items[i];
        const effectiveLang = resolveEffectiveLanguage(language, item.text);
        setActive({ key: item.key, rate, status: 'loading', ...(groupKey ? { groupKey } : {}) });

        if (useSystemOnly) {
          const ok = await speakWithSystemAsync(sessionId, item.key, item.text, effectiveLang, rate, isPrivate, groupKey);
          if (!ok || sessionIdRef.current !== sessionId) break;
          continue;
        }

        const voice = resolveStudyItemVoice(preferredVoice, item.text, effectiveLang);
        const audioUrl = await loadEdgeClip(item.text, voice, rate);
        if (sessionIdRef.current !== sessionId) return;

        // Warm the next sentence in a paragraph queue while the current one plays.
        const nextItem = items[i + 1];
        if (nextItem) {
          const nextLang = resolveEffectiveLanguage(language, nextItem.text);
          const nextVoice = resolveStudyItemVoice(preferredVoice, nextItem.text, nextLang);
          void loadEdgeClip(nextItem.text, nextVoice, rate);
        }

        if (!audioUrl) {
          const ok = await speakWithSystemAsync(sessionId, item.key, item.text, effectiveLang, rate, isPrivate, groupKey);
          if (!ok || sessionIdRef.current !== sessionId) break;
          continue;
        }

        const outcome = await playAudioUrlAsync(sessionId, item.key, rate, audioUrl, groupKey);
        if (outcome === 'cancelled' || sessionIdRef.current !== sessionId) return;
        if (outcome === 'error') {
          const ok = await speakWithSystemAsync(sessionId, item.key, item.text, effectiveLang, rate, isPrivate, groupKey);
          if (!ok || sessionIdRef.current !== sessionId) break;
        }
      }

      if (sessionIdRef.current === sessionId) {
        releaseGlobalPlayback('sentence-audio');
        setActive(null);
      }
    },
    [playAudioUrlAsync, speakWithSystemAsync, stop],
  );

  return {
    activePlayback: active,
    playSentence: play,
    stopSentence: stop,
  };
}
