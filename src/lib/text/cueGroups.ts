/**
 * Grouping of subtitle cues into readable paragraphs.
 *
 * A cue is one timed line from the caption track. Consecutive cues are
 * merged into a paragraph until a sentence ends, so the reader sees whole
 * thoughts instead of fragments. A length cap closes the group as well:
 * YouTube captions often carry no punctuation, and without the cap a group
 * can grow for a minute of speech.
 */

export interface CueLike {
  blockIndex: number;
  cueStart: number;
  cueEnd: number;
  text: string;
  /** The placeholder block that stands in for a missing transcript. */
  isPlaceholder?: boolean;
}

export interface CueGroup {
  cues: CueLike[];
  text: string;
}

/** Upper bound for one merged paragraph, in characters. */
export const GROUP_MAX_CHARS = 120;

const SENTENCE_END = /[.!?]['"”’)]?$/;

/**
 * YouTube marks the start of a new speaker with ">>" in the caption text.
 * It carries no meaning for the reader and breaks the translation, so it is
 * dropped here - the stored captions keep the marker, only the display
 * and the grouped text are cleaned.
 */
export function stripSpeakerMarker(text: string): string {
  return text.replace(/^\s*>>\s*/gm, '');
}

export function groupCues(cues: CueLike[]): CueGroup[] {
  const groups: CueGroup[] = [];
  let current: CueLike[] = [];
  let pieces: string[] = [];
  let length = 0;
  const flush = () => {
    if (!current.length) return;
    groups.push({ cues: current, text: pieces.join(' ') });
    current = [];
    pieces = [];
    length = 0;
  };
  for (const cue of cues) {
    const piece = stripSpeakerMarker(cue.text).trim();
    if (!piece) continue;
    // Close the group before adding a cue that would overshoot the cap, so
    // the paragraphs stay close to the same size.
    if (current.length && length + 1 + piece.length > GROUP_MAX_CHARS) flush();
    current.push(cue);
    pieces.push(piece);
    length += (current.length > 1 ? 1 : 0) + piece.length;
    if (SENTENCE_END.test(piece)) flush();
  }
  flush();
  return groups;
}
