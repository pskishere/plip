import type { BookMeta, ChapterData, LocalTtsStatus } from '../types/book';
import {
  getBookChapter,
  getBookTranslationPreferences,
  getChapterTranslation,
} from '../lib/storage/db';
import type { TranslationLanguage } from '../lib/ai/bookTranslation';
import { detectSourceLanguage } from '../lib/ai/sourceLanguage';
import type { LocalAudiobookPackSummary } from '../lib/audio/offlineAudiobook';
import { hasSpeakableText, segmentNarration } from '../lib/audio/narrationSegments';

export type AudioCommandResult = { status: 'playing' | 'paused' } | { error: string };
export type AudioPlaybackStatus = 'idle' | 'playing' | 'paused' | 'loading';
export type SleepTimerOption = 0 | -1 | 10 | 20 | 30 | 45 | 60;

export interface SyncedSentence {
  index: number;
  blockIndex: number;
  text: string;
  isHeading: boolean;
  startOffset?: number;
}

export interface NarrationChapter {
  bookId: string;
  chapter: ChapterData;
  sentences: SyncedSentence[];
  language: TranslationLanguage | null;
  detectedLanguage?: string | null;
}

export interface NarrationTarget {
  chapterIndex: number;
  sentenceIndex: number | 'last';
  blockIndex?: number;
  sentenceInBlock?: number;
  sentenceText?: string;
  textOffset?: number;
}

export interface CachedAudio {
  promise: Promise<string>;
  ready?: string;
}

export const EMPTY_SENTENCES: SyncedSentence[] = [];
export const UNKNOWN_LOCAL_TTS: LocalTtsStatus = {
  supported: false,
  ready: false,
  installing: false,
  runtimeReady: false,
  modelReady: false,
  customPromptReady: false,
  message: '',
};

export function buildChapterSentences(
  chapter: ChapterData | undefined,
  paragraphs?: Record<number, string>,
): SyncedSentence[] {
  if (!chapter) return [];
  const out: SyncedSentence[] = [];
  chapter.blocks.forEach((block, blockIndex) => {
    if (!('text' in block) || (paragraphs && block.type === 'code')) return;
    const raw = paragraphs ? paragraphs[blockIndex] ?? '' : block.text;
    const clean = raw.trim();
    if (!clean || !hasSpeakableText(clean)) return;
    const leading = raw.length - raw.trimStart().length;
    if (block.type === 'heading') {
      out.push({ index: out.length, blockIndex, text: clean, isHeading: true, startOffset: leading });
      return;
    }
    const merged = segmentNarration(clean, leading);
    for (const sentence of merged) {
      out.push({ index: out.length, blockIndex, ...sentence, isHeading: false });
    }
  });
  return out;
}

export class MissingNarrationTranslation extends Error {}

export function isSpokenBlock(narration: NarrationChapter, index: number): boolean {
  const block = narration.chapter.blocks[index];
  return Boolean(
    block
      && 'text' in block
      && hasSpeakableText(block.text)
      && (!narration.language || block.type !== 'code'),
  );
}

export function firstSpokenBlock(narration: NarrationChapter, start: number): number | undefined {
  const { blocks } = narration.chapter;
  for (let i = Math.max(0, start); i < blocks.length; i += 1) {
    if (isSpokenBlock(narration, i)) return i;
  }
}

export function sentenceTarget(narration: NarrationChapter, sentence: SyncedSentence): NarrationTarget {
  let first = sentence.index;
  while (first > 0 && narration.sentences[first - 1].blockIndex === sentence.blockIndex) first -= 1;
  return {
    chapterIndex: narration.chapter.index,
    sentenceIndex: sentence.index,
    blockIndex: sentence.blockIndex,
    sentenceInBlock: sentence.index - first,
    sentenceText: sentence.text,
  };
}

export function nextSentenceTarget(narration: NarrationChapter, sentence: SyncedSentence): NarrationTarget {
  const next = narration.sentences[sentence.index + 1];
  if (next?.blockIndex === sentence.blockIndex) return sentenceTarget(narration, next);
  return {
    chapterIndex: narration.chapter.index,
    sentenceIndex: sentence.index + 1,
    blockIndex: sentence.blockIndex + 1,
  };
}

export function resolveNarrationTarget(narration: NarrationChapter, target: NarrationTarget): number {
  const { sentences } = narration;
  const startBlock = target.blockIndex ?? (narration.language && target.sentenceIndex === 0 ? 0 : undefined);
  if (startBlock === undefined) {
    if (target.sentenceIndex !== 'last') return target.sentenceIndex;
    if (!narration.language) return Math.max(0, sentences.length - 1);
    let lastBlock = narration.chapter.blocks.length - 1;
    while (lastBlock >= 0 && !isSpokenBlock(narration, lastBlock)) lastBlock -= 1;
    if (lastBlock >= 0 && sentences.at(-1)?.blockIndex !== lastBlock) throw new MissingNarrationTranslation();
    return Math.max(0, sentences.length - 1);
  }
  const blockIndex = firstSpokenBlock(narration, startBlock);
  if (blockIndex === undefined) return sentences.length;
  const first = sentences.findIndex((sentence) => sentence.blockIndex === blockIndex);
  if (first < 0) {
    if (narration.language) throw new MissingNarrationTranslation();
    return sentences.length;
  }
  if (target.sentenceText && blockIndex === target.blockIndex) {
    const preferred = first + (target.sentenceInBlock ?? 0);
    if (sentences[preferred]?.blockIndex === blockIndex && sentences[preferred]?.text === target.sentenceText) {
      return preferred;
    }
    for (let i = first; sentences[i]?.blockIndex === blockIndex; i += 1) {
      if (sentences[i].text === target.sentenceText) return i;
    }
  }
  if (target.textOffset !== undefined && blockIndex === target.blockIndex) {
    let index = first;
    while (
      sentences[index + 1]?.blockIndex === blockIndex
      && (sentences[index + 1].startOffset ?? Infinity) <= target.textOffset
    ) {
      index += 1;
    }
    return index;
  }
  return first;
}

export async function loadNarration(
  book: BookMeta,
  index: number,
  language: TranslationLanguage | null,
): Promise<NarrationChapter> {
  const chapter = await getBookChapter(book.id, index);
  if (!chapter) throw new Error('Missing audiobook chapter');
  let paragraphs: Record<number, string> | undefined;
  if (language) {
    const {
      chapterSignature,
      chapterSource,
      isValidTranslationPackId,
    } = await import('../lib/ai/bookTranslation');
    const source = chapterSource(chapter);
    if (!source.length) return { bookId: book.id, chapter, sentences: [], language };
    const expectedSignature = chapterSignature(source);
    const prefs = await getBookTranslationPreferences(book.id).catch(() => undefined);
    const rawPackId = prefs?.activePackByLanguage?.[language];
    const packId =
      rawPackId && rawPackId !== 'default' && isValidTranslationPackId(rawPackId)
        ? rawPackId
        : undefined;
    let cached = await getChapterTranslation(book.id, index, language, packId).catch(() => undefined);
    if (packId && (!cached || cached.signature !== expectedSignature)) {
      cached = await getChapterTranslation(book.id, index, language);
    }
    if (!cached || cached.signature !== expectedSignature) throw new MissingNarrationTranslation();
    paragraphs = cached.paragraphs;
  }
  const sentences = buildChapterSentences(chapter, paragraphs);
  if (language && !sentences.length) throw new MissingNarrationTranslation();
  const sample = sentences
    .slice(0, 24)
    .map((s) => s.text)
    .join(' ')
    .slice(0, 1200);
  const detectedLanguage =
    (await detectSourceLanguage(language ?? book.language, sample).catch(() => undefined)) ?? null;
  return { bookId: book.id, chapter, sentences, language, detectedLanguage };
}

export function scoreAudiobookPackMatch(
  pack: { voice: string; engine: string; quality?: string },
  preferredVoice: string,
  preferredEngine?: string,
  preferredQuality?: string,
): number {
  let score = 0;
  if (preferredVoice && pack.voice === preferredVoice) score += 50;
  if (preferredEngine && pack.engine === preferredEngine) score += 25;
  if (preferredQuality && pack.quality === preferredQuality) {
    score += 10;
  }
  return score;
}

export function findMatchingLocalPackId(
  packs: readonly LocalAudiobookPackSummary[],
  chapterIndex: number,
  language: string | null,
  preferredVoice: string,
  preferredEngine?: string,
  preferredQuality?: string,
): string | null {
  let best: LocalAudiobookPackSummary | null = null;
  let bestScore = -1;
  for (const pack of packs) {
    if ((pack.language ?? null) !== (language ?? null)) continue;
    if (!pack.downloadedChapters.includes(chapterIndex)) continue;
    const score = scoreAudiobookPackMatch(pack, preferredVoice, preferredEngine, preferredQuality);
    if (!best || score > bestScore || (score === bestScore && pack.updatedAt > best.updatedAt)) {
      best = pack;
      bestScore = score;
    }
  }
  return best?.packId ?? null;
}

export function offlineSentenceCacheKey(
  packId: string,
  chapterIndex: number,
  sentenceIndex: number,
  text: string,
): string {
  return `offline|${packId}|${chapterIndex}|${sentenceIndex}\0${text}`;
}
