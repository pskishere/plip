// Keep the boundaries and short-sentence merge rules in sync with IOSAudiobook.swift.
const narrationBoundary = /[。！？!?；;؟؛।.]+[”"’'）】》〉」』)\]}]*|[\r\n\u2028\u2029]+/g;
const narrationAbbreviation = /(?:^|[^a-z0-9])(?:mr|mrs|ms|mx|dr|prof|sr|jr|rev|st|vs|fig|no|vol|inc|ltd|co|corp|dept|est|jan|feb|mar|apr|aug|sep|sept|oct|nov|dec|pp|ch|ed|eq|al|ph\.d|[a-z](?:\.[a-z])*)$/;

const wideChars = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const speakableChar = /[\p{L}\p{N}]/u;

/** True if the text contains at least one letter or digit (filters out scene dividers like "***" or "……"). */
export function hasSpeakableText(text: string): boolean {
  return speakableChar.test(text);
}

/** UTF-16 length where CJK/kana/hangul count double (they carry ~2-3x more speech per char). */
export function narrationWeight(text: string): number {
  return text.length + (text.match(wideChars)?.length ?? 0);
}

/**
 * Estimate spoken duration (in seconds) at `rate`.
 * CJK/kana/hangul read at ~4.4 chars/s; Latin/other scripts read at ~14 non-whitespace chars/s.
 * Keep in sync with Sentence.estimatedSeconds in IOSAudiobook.swift.
 */
export function estimateSentenceDurationSec(text: string, rate = 1.0): number {
  const safeRate = Math.max(0.5, Math.min(3.0, rate || 1.0));
  const nonWs = text.replace(/\s+/g, '');
  const wide = nonWs.match(wideChars)?.length ?? 0;
  const other = Math.max(0, nonWs.length - wide);
  const baseSeconds = Math.max(1.2, wide / 4.4 + other / 14.0);
  return baseSeconds / safeRate;
}

/** Split one trimmed paragraph into narration sentences (offsets relative to `clean`, plus `leading`). */
export function segmentNarration(clean: string, leading = 0): { text: string; startOffset: number }[] {
  const merged: { text: string; startOffset: number }[] = [];
  let start = 0;
  let lastStart = 0;
  const append = (end: number) => {
    const part = clean.slice(start, end);
    const sentence = part.trim();
    if (!sentence || !hasSpeakableText(sentence)) return;
    const last = merged.length - 1;
    if (last >= 0 && narrationWeight(merged[last].text) < 22 && narrationWeight(sentence) < 34) {
      // Keep the original separator so merged sentences still match the reader text.
      merged[last].text = clean.slice(lastStart, end).trim();
    } else {
      merged.push({ text: sentence, startOffset: leading + start + part.length - part.trimStart().length });
      lastStart = start;
    }
  };
  for (const match of clean.matchAll(narrationBoundary)) {
    const boundary = match[0];
    const end = match.index + boundary.length;
    if (boundary.startsWith('.') && !/[。！？!?；;؟؛।]/.test(boundary)) {
      if (end < clean.length && !/\s/.test(clean[end])) continue;
      if (!boundary.startsWith('..') && narrationAbbreviation.test(clean.slice(start, match.index).toLowerCase())) continue;
    }
    append(/[\r\n\u2028\u2029]/.test(boundary) ? match.index : end);
    start = end;
  }
  append(clean.length);
  return merged;
}
