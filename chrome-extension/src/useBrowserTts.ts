import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookBlock, ChapterData } from '../../src/types/book';

export const TTS_RATES = [0.8, 1.0, 1.25, 1.5, 2.0] as const;
export type TtsRate = (typeof TTS_RATES)[number];

interface PlayCursor {
  chapterIndex: number;
  blockIndex: number;
}

function blockSpeakableText(block: BookBlock): string {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
    case 'quote':
    case 'list-item':
      return block.text.replace(/\s+/g, ' ').trim();
    default:
      return '';
  }
}

function findNextSpeakable(
  chapters: ChapterData[],
  startChapter: number,
  startBlock: number,
): { chapterIndex: number; blockIndex: number; text: string } | null {
  for (let c = Math.max(0, startChapter); c < chapters.length; c += 1) {
    const blocks = chapters[c]?.blocks ?? [];
    const fromB = c === startChapter ? Math.max(0, startBlock) : 0;
    for (let b = fromB; b < blocks.length; b += 1) {
      const text = blockSpeakableText(blocks[b]!);
      if (text.length > 0) {
        return { chapterIndex: c, blockIndex: b, text };
      }
    }
  }
  return null;
}

function findPrevSpeakable(
  chapters: ChapterData[],
  startChapter: number,
  startBlock: number,
): { chapterIndex: number; blockIndex: number; text: string } | null {
  for (let c = Math.min(chapters.length - 1, startChapter); c >= 0; c -= 1) {
    const blocks = chapters[c]?.blocks ?? [];
    const fromB = c === startChapter ? Math.min(blocks.length - 1, startBlock) : blocks.length - 1;
    for (let b = fromB; b >= 0; b -= 1) {
      const text = blockSpeakableText(blocks[b]!);
      if (text.length > 0) {
        return { chapterIndex: c, blockIndex: b, text };
      }
    }
  }
  return null;
}

function detectUtteranceLang(text: string, fallbackLang?: string): string {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja-JP';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko-KR';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  if (fallbackLang) {
    const lower = fallbackLang.toLowerCase();
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('ja')) return 'ja-JP';
    if (lower.startsWith('en')) return 'en-US';
  }
  return 'en-US';
}

function pickBestVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const prefix = lang.slice(0, 2).toLowerCase();
  const candidates = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
  if (!candidates.length) return null;
  // Prefer high-quality local/enhanced system voices (e.g. Tingting, Siri, Samantha, Google).
  const preferred = candidates.find((v) =>
    /siri|premium|enhanced|tingting|meijia|samantha|daniel|kyoko|google/i.test(v.name),
  );
  return preferred ?? candidates.find((v) => v.localService) ?? candidates[0] ?? null;
}

export interface BrowserTtsController {
  supported: boolean;
  status: 'idle' | 'playing' | 'paused';
  chapterIndex: number | null;
  blockIndex: number | null;
  sentenceText: string | null;
  rate: TtsRate;
  start: (chapterIndex: number, blockIndex: number, textOffset?: number) => void;
  togglePlay: () => void;
  stop: () => void;
  step: (delta: -1 | 1) => void;
  cycleRate: () => void;
}

export function useBrowserTts(
  chapters: ChapterData[],
  bookLanguage?: string | string[],
  onUnsupported?: () => void,
): BrowserTtsController {
  const supported = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
  const [status, setStatus] = useState<'idle' | 'playing' | 'paused'>('idle');
  const [cursor, setCursor] = useState<PlayCursor | null>(null);
  const [sentenceText, setSentenceText] = useState<string | null>(null);
  const [rate, setRate] = useState<TtsRate>(1.0);

  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const cursorRef = useRef<PlayCursor | null>(cursor);
  cursorRef.current = cursor;
  const statusRef = useRef(status);
  statusRef.current = status;
  const genRef = useRef(0);
  const langHint = Array.isArray(bookLanguage) ? bookLanguage[0] : bookLanguage;
  const langHintRef = useRef(langHint);
  langHintRef.current = langHint;

  const stop = useCallback(() => {
    genRef.current += 1;
    if (supported) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel errors.
      }
    }
    setStatus('idle');
    setCursor(null);
    setSentenceText(null);
  }, [supported]);

  const speakAt = useCallback((chapterIndex: number, blockIndex: number, textOffset?: number) => {
    if (!supported) {
      onUnsupported?.();
      return;
    }
    const next = findNextSpeakable(chaptersRef.current, chapterIndex, blockIndex);
    if (!next) {
      stop();
      return;
    }

    const gen = ++genRef.current;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore cancel errors.
    }

    const rawText = next.text;
    const spoken = typeof textOffset === 'number' && textOffset > 0 && textOffset < rawText.length - 4
      ? rawText.slice(textOffset).trim()
      : rawText;
    const utterance = new SpeechSynthesisUtterance(spoken || rawText);
    const lang = detectUtteranceLang(spoken || rawText, langHintRef.current);
    utterance.lang = lang;
    utterance.rate = rateRef.current;
    const voice = pickBestVoice(lang);
    if (voice) utterance.voice = voice;

    setCursor({ chapterIndex: next.chapterIndex, blockIndex: next.blockIndex });
    setSentenceText(spoken || rawText);
    setStatus('playing');

    utterance.onend = () => {
      if (genRef.current !== gen) return;
      speakAt(next.chapterIndex, next.blockIndex + 1);
    };
    utterance.onerror = (event) => {
      if (genRef.current !== gen) return;
      if (event.error === 'canceled' || event.error === 'interrupted') return;
      // Skip problematic block and advance once; stop if nothing remains.
      speakAt(next.chapterIndex, next.blockIndex + 1);
    };

    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      stop();
    }
  }, [onUnsupported, stop, supported]);

  const start = useCallback((chapterIndex: number, blockIndex: number, textOffset?: number) => {
    speakAt(chapterIndex, blockIndex, textOffset);
  }, [speakAt]);

  const togglePlay = useCallback(() => {
    if (!supported) {
      onUnsupported?.();
      return;
    }
    if (statusRef.current === 'playing') {
      try {
        window.speechSynthesis.pause();
        setStatus('paused');
      } catch {
        stop();
      }
      return;
    }
    if (statusRef.current === 'paused') {
      try {
        window.speechSynthesis.resume();
        setStatus('playing');
      } catch {
        if (cursorRef.current) {
          speakAt(cursorRef.current.chapterIndex, cursorRef.current.blockIndex);
        }
      }
      return;
    }
    speakAt(0, 0);
  }, [onUnsupported, speakAt, stop, supported]);

  const step = useCallback((delta: -1 | 1) => {
    const cur = cursorRef.current;
    if (!cur) return;
    if (delta > 0) {
      speakAt(cur.chapterIndex, cur.blockIndex + 1);
    } else {
      const prev = findPrevSpeakable(chaptersRef.current, cur.chapterIndex, cur.blockIndex - 1);
      if (prev) speakAt(prev.chapterIndex, prev.blockIndex);
    }
  }, [speakAt]);

  const cycleRate = useCallback(() => {
    setRate((prev) => {
      const idx = TTS_RATES.indexOf(prev);
      const next = TTS_RATES[(idx + 1) % TTS_RATES.length] ?? 1.0;
      rateRef.current = next;
      if (statusRef.current === 'playing' && cursorRef.current) {
        const cur = cursorRef.current;
        queueMicrotask(() => speakAt(cur.chapterIndex, cur.blockIndex));
      }
      return next;
    });
  }, [speakAt]);

  // Cancel speech cleanly when switching articles or closing the reader iframe.
  useEffect(() => {
    stop();
  }, [chapters, stop]);

  useEffect(() => {
    const onUnload = () => {
      if (supported) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore.
        }
      }
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      onUnload();
    };
  }, [supported]);

  return {
    supported,
    status,
    chapterIndex: cursor?.chapterIndex ?? null,
    blockIndex: cursor?.blockIndex ?? null,
    sentenceText,
    rate,
    start,
    togglePlay,
    stop,
    step,
    cycleRate,
  };
}
