import { translate } from '../i18n';
import type { BookBlock, BookFormat, ParsedBookResult } from '../../types/book';
import { buildImportedBook } from './importedBook';
import { cueSections, parseSubtitleFile, type SubtitleCue } from './subtitleParser';
import { formatClockShort } from '../utils/clock.ts';

export interface MediaSubtitleFile {
  name: string;
  content: string;
}

/**
 * Full media import path used by the parsers registry: probe metadata,
 * parse paired subtitles (staged by the importer), and build the book.
 */
export async function parseMediaBookFile(
  file: File,
  format: Extract<BookFormat, 'video' | 'audio'>,
  onProgress?: (status: string, fraction?: number) => void,
  subtitles: MediaSubtitleFile[] = [],
): Promise<ParsedBookResult> {
  onProgress?.(translate('正在读取媒体信息…'));
  const probe = await probeMediaMetadata(file);
  if (format === 'video' && !probe.hasVideo && probe.duration <= 0) {
    throw new Error(translate('此设备可能不支持该视频编码，请尝试 MP4 (H.264) 格式。'));
  }
  onProgress?.(translate('正在解析字幕…'));
  return mediaBook(file, subtitles, probe);
}

const MEDIA_MIMES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/mp4',
};

export function mediaMimeOf(fileName: string): string | undefined {
  return MEDIA_MIMES[fileName.toLowerCase().split('.').at(-1) ?? ''];
}

/** Read duration/size hints by loading metadata in a detached media element. */
export function probeMediaMetadata(
  file: Blob,
): Promise<{ duration: number; hasVideo: boolean }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const element = document.createElement('video');
    let settled = false;
    const finish = (duration: number, hasVideo: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
      resolve({ duration, hasVideo });
    };
    const timer = window.setTimeout(() => finish(0, false), 8000);
    element.preload = 'metadata';
    element.muted = true;
    element.onloadedmetadata = () => {
      const duration = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : 0;
      // Audio-only files report videoWidth/Height 0 even when played through <video>.
      finish(duration, element.videoWidth > 0 && element.videoHeight > 0);
    };
    element.onerror = () => finish(0, false);
    element.src = url;
  });
}

function cueBlocks(cues: SubtitleCue[]): BookBlock[] {
  return cues.map((cue) => ({
    type: 'paragraph',
    text: cue.text,
    cueStart: Math.round(cue.start * 1000) / 1000,
    cueEnd: Math.round(cue.end * 1000) / 1000,
  }));
}

function sectionTitle(index: number, from: number, to: number, format: (v: number) => string) {
  return `${index + 1} · ${format(from)} – ${format(to)}`;
}

/**
 * Build a media book: one chapter per ~10 minutes of timeline (cues split there),
 * with fallback placeholder chapters when no subtitles were provided.
 */
export async function mediaBook(
  file: Pick<File, 'name' | 'size'>,
  subtitles: MediaSubtitleFile[],
  probe: { duration: number; hasVideo: boolean },
  id?: string,
): Promise<ParsedBookResult> {
  const format: Extract<BookFormat, 'video' | 'audio'> =
    /\.(mp4|m4v|webm|mov|mkv|avi)$/i.test(file.name) ? 'video' : 'audio';
  const cues = subtitles.flatMap(({ name, content }) => parseSubtitleFile(name, content))
    .sort((a, b) => a.start - b.start);
  const sections: { title: string; blocks: BookBlock[] }[] = cues.length
    ? cueSections(cues).map((section, index) => ({
      title: sectionTitle(index, section.cues[0]!.start, section.cues[section.cues.length - 1]!.end,
        (v) => formatClockShort(v, true)),
      blocks: cueBlocks(section.cues),
    }))
    : [{
      title: probe.hasVideo ? translate('视频') : translate('音频'),
      blocks: [{
        type: 'paragraph',
        text: translate('该媒体暂无字幕文本，可直接播放。'),
        cueStart: 0,
        cueEnd: probe.duration || 0,
      } satisfies BookBlock],
    }];
  const parsed = buildImportedBook(file, format, sections, {}, id);
  parsed.meta.mediaDuration = Math.round((probe.duration || lastCueEnd(cues)) * 1000) / 1000;
  parsed.meta.mediaHasVideo = probe.hasVideo;
  return parsed;
}

function lastCueEnd(cues: SubtitleCue[]): number {
  return cues.length ? cues[cues.length - 1]!.end : 0;
}
