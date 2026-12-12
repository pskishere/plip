import { formatClock } from '../utils/clock.ts';

export type SubtitleFormat = 'srt' | 'vtt' | 'ass';

/** A single timed subtitle line, seconds relative to the media start. */
export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

function timestampSeconds(raw: string): number | undefined {
  const match = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*$/.exec(raw);
  if (!match) return;
  const [, hours, minutes, seconds, fraction] = match;
  const value =
    Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) +
    Number(fraction.padEnd(3, '0')) / 1000;
  return Number.isFinite(value) ? value : undefined;
}

/** Strip srt/ass markup and speaker prefixes that hurt translation and search. */
function cleanCueText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/\\N|\\n/g, '\n')
    .replace(/^\s*[-–—]\s*/gm, '')
    .replace(/\{\\[^}]*\}/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function parseSrt(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const blocks = source.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim() && !/^\d+$/.test(line.trim()));
    const timing = lines.find((line) => line.includes('-->'));
    if (!timing) continue;
    const [startRaw, endRaw] = timing.split('-->');
    const start = timestampSeconds(startRaw ?? '');
    const end = timestampSeconds(endRaw?.split(/\s+/).filter(Boolean).at(0) ?? '');
    if (start === undefined || end === undefined) continue;
    const textIndex = lines.indexOf(timing) + 1;
    const text = cleanCueText(lines.slice(textIndex).join('\n'));
    if (text) cues.push({ start, end: Math.max(end, start), text });
  }
  return cues;
}

function parseVtt(source: string): SubtitleCue[] {
  const body = source.replace(/\r\n?/g, '\n');
  if (!/^WEBVTT/m.test(body.trimStart())) return [];
  return parseSrt(body.split('\n').filter((line) => !/^NOTE\b|^STYLE\b|^REGION\b/.test(line)).join('\n'));
}

function assTime(raw: string): number | undefined {
  // H:MM:SS.cc (centiseconds)
  const match = /^\s*(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3})\s*$/.exec(raw);
  if (!match) return;
  const [, hours, minutes, seconds, fraction] = match;
  const value =
    Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds) +
    Number(fraction.padEnd(3, '0')) / 1000;
  return Number.isFinite(value) ? value : undefined;
}

function parseAss(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (!/^Dialogue:\s*/i.test(line)) continue;
    const fields = line.replace(/^Dialogue:\s*/i, '').split(',');
    if (fields.length < 10) continue;
    const start = assTime(fields[1] ?? '');
    const end = assTime(fields[2] ?? '');
    // Text may itself contain commas: rejoin everything after the 9th field.
    const text = cleanCueText(fields.slice(9).join(','));
    if (start === undefined || end === undefined || !text) continue;
    cues.push({ start, end: Math.max(end, start), text });
  }
  return cues;
}

export function subtitleFormatOf(fileName: string): SubtitleFormat | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.ass') || lower.endsWith('.ssa')) return 'ass';
  if (lower.endsWith('.vtt')) return 'vtt';
  if (lower.endsWith('.srt')) return 'srt';
}

export function parseSubtitleFile(fileName: string, content: string): SubtitleCue[] {
  const format = subtitleFormatOf(fileName);
  const cues = format === 'ass' ? parseAss(content)
    : format === 'vtt' ? parseVtt(content)
    : format === 'srt' ? parseSrt(content)
    : [];
  return cues.sort((a, b) => a.start - b.start);
}

export function subtitleExtension(format: SubtitleFormat): string {
  return format;
}

/** Pair a media file name with an uploaded subtitle (same stem, any supported format). */
export function subtitleMatchesMedia(mediaName: string, subtitleName: string): boolean {
  const stem = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase();
  return Boolean(subtitleFormatOf(subtitleName)) && stem(mediaName) === stem(subtitleName);
}

export function formatCueTime(seconds: number): string {
  return formatClock(seconds);
}

/** Merge consecutive cues into paragraph-like blocks (chapter splitting for long files). */
export interface CueSection {
  title: string;
  cues: SubtitleCue[];
}

export function cueSections(cues: SubtitleCue[], targetSeconds = 600): CueSection[] {
  if (cues.length === 0) return [];
  const sections: CueSection[] = [];
  let current: SubtitleCue[] = [];
  let start = cues[0]!.start;
  const push = () => {
    if (!current.length) return;
    const from = current[0]!.start;
    const to = current[current.length - 1]!.end;
    sections.push({
      title: `${formatCueTime(from)} – ${formatCueTime(to)}`,
      cues: current,
    });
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
