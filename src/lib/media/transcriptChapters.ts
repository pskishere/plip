import type { BookBlock, ChapterData } from '../../types/book';

/**
 * Turning a list of recognised sentences into the chapters of a book.
 *
 * The sentences come in as cues with a position in the recording; the
 * reader wants them grouped into sections with a title.
 */

export interface TranscriptCue {
  start: number;
  end: number;
  text: string;
}

export const PLACEHOLDER_SUBTITLE_TEXTS = [
  '该视频暂无字幕文本，可直接播放。',
  '该媒体暂无字幕文本，可直接播放。',
  '这个视频没有可用的字幕，只能直接播放。',
  '没能取到这个视频的字幕，可以在阅读页重试。',
] as const;

/**
 * Whether a video book's chapters still hold only an empty or placeholder
 * subtitle entry rather than a real transcript.
 */
export function isPlaceholderSubtitleChapters(
  chapters: readonly ChapterData[],
  extraPlaceholders: readonly string[] = [],
): boolean {
  if (chapters.length === 0) return true;
  if (chapters.length !== 1 || chapters[0]!.blocks.length !== 1) return false;
  const only = chapters[0]!.blocks[0]!;
  if (only.type === 'paragraph' && Boolean(only.isPlaceholder)) return true;
  if (!('text' in only)) return false;
  const trimmed = only.text.trim();
  if (!trimmed) return true;
  return (
    PLACEHOLDER_SUBTITLE_TEXTS.some((entry) => trimmed === entry)
    || extraPlaceholders.some((entry) => trimmed === entry)
  );
}

/** Turn a list of cues into the book's chapters. */
export function cueChapters(bookId: string, cues: TranscriptCue[]): ChapterData[] {
  if (!cues.length) return [];
  const sections = groupIntoSections(cues);
  return sections.map((section, index) => {
    const blocks: BookBlock[] = section.cues.map((cue) => ({
      type: 'paragraph',
      text: cue.text,
      cueStart: Math.round(cue.start * 1000) / 1000,
      cueEnd: Math.round(cue.end * 1000) / 1000,
    }));
    const charCount = blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : 0), 0);
    return {
      id: `${bookId}:${index}`,
      bookId,
      index,
      title: `${index + 1} · ${clock(section.cues[0]!.start)} – ${clock(section.cues[section.cues.length - 1]!.end)}`,
      level: 0,
      charCount,
      blocks,
    };
  });
}

import { formatClock } from '../utils/clock.ts';

/** The clock time of a position in the recording. */
export const clock = formatClock;

/** Group the cues into sections of about ten minutes each. */
function groupIntoSections(cues: TranscriptCue[], targetSeconds = 600) {
  const sections: { cues: TranscriptCue[] }[] = [];
  if (!cues.length) return sections;
  let current: TranscriptCue[] = [];
  let start = cues[0]!.start;
  const push = () => {
    if (!current.length) return;
    sections.push({ cues: current });
    current = [];
  };
  for (const cue of cues) {
    if (current.length && cue.start - start >= targetSeconds) {
      push();
      start = cue.start;
    }
    current.push(cue);
  }
  push();
  return sections;
}
