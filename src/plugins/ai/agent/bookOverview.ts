import { chapterTitle } from "../../../core/plugins/hostSdkCore";
import type { BookMeta, TocItem } from "../../../types/book";

export const LONG_BOOK_HIERARCHY_THRESHOLD = 16;

export interface BookOverviewChapterSample {
  chapter_index: number;
  chapter_title: string;
  char_count: number;
  opening: string;
}

export interface BookOverviewSection {
  section_index: number;
  title: string;
  grouping: 'explicit_part' | 'balanced_arc';
  start_chapter: number;
  end_chapter: number;
  chapter_count: number;
  progress_status: 'read' | 'current' | 'unread';
  current_chapter_in_section?: number;
  lead_titles: Array<{ chapter_index: number; title: string }>;
  lead_opening: string;
}

interface PlannedSectionRange {
  start: number;
  end: number;
  title: string;
  grouping: 'explicit_part' | 'balanced_arc';
}

const EXPLICIT_PART_HEADING_RE =
  /^(?:第[一二三四五六七八九十百千万两0-9零〇]+\s*[卷部篇编辑册季]|(?:卷|部|篇|编|辑)[一二三四五六七八九十百千万两0-9零〇]+(?:\b|[\s:：·—\-、]|$)|[上中下前后][卷部篇编册](?:[\s:：·—\-、]|$)|(?:part|book|volume|vol\.?|act|section|unit)\s*(?:[ivxlcdm]+|\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b)/i;

function normalizedBookTocEntries(book: Pick<BookMeta, 'totalChapters' | 'toc'>): Array<{
  index: number;
  title: string;
  level: number;
}> {
  const totalChapters = Math.max(book.totalChapters, book.toc.length);
  if (totalChapters <= 0) return [];
  const byIndex = new Map<number, TocItem>();
  for (let i = 0; i < book.toc.length; i += 1) {
    const item = book.toc[i];
    if (!item) continue;
    const idx = Number.isInteger(item.index) && item.index >= 0 && item.index < totalChapters
      ? item.index
      : i;
    if (!byIndex.has(idx)) byIndex.set(idx, item);
  }
  const entries: Array<{ index: number; title: string; level: number }> = [];
  for (let idx = 0; idx < totalChapters; idx += 1) {
    const item = byIndex.get(idx);
    entries.push({
      index: idx,
      title: item?.title?.trim() || chapterTitle(idx),
      level: typeof item?.level === 'number' && Number.isFinite(item.level) ? item.level : 1,
    });
  }
  return entries;
}

export function planBookOverviewRanges(book: Pick<BookMeta, 'totalChapters' | 'toc'>): PlannedSectionRange[] {
  const entries = normalizedBookTocEntries(book);
  const totalChapters = entries.length;
  if (totalChapters === 0) return [];

  // 1. Detect explicit structural Part / 卷 / 篇 headings or multi-level TOC hierarchy.
  const headingStarts: number[] = [];
  for (const entry of entries) {
    if (EXPLICIT_PART_HEADING_RE.test(entry.title)) {
      headingStarts.push(entry.index);
    }
  }

  let explicitStarts: number[] = [];
  const maxReasonableParts = Math.max(14, Math.floor(totalChapters / 2));
  if (headingStarts.length >= 2 && headingStarts.length <= maxReasonableParts) {
    explicitStarts = headingStarts;
  } else {
    const levels = new Set(entries.map((e) => e.level));
    if (levels.size >= 2) {
      const minLevel = Math.min(...levels);
      const topLevelStarts = entries.filter((e) => e.level === minLevel).map((e) => e.index);
      if (
        topLevelStarts.length >= 2
        && topLevelStarts.length <= maxReasonableParts
        && totalChapters / topLevelStarts.length >= 2
      ) {
        explicitStarts = topLevelStarts;
      }
    }
  }

  if (explicitStarts.length >= 2) {
    const ranges: PlannedSectionRange[] = [];
    if (explicitStarts[0]! > 0) {
      const end = explicitStarts[0]! - 1;
      ranges.push({
        start: 0,
        end,
        title: entries[0]!.title.slice(0, 60),
        grouping: 'explicit_part',
      });
    }
    for (let i = 0; i < explicitStarts.length; i += 1) {
      const start = explicitStarts[i]!;
      const end = i + 1 < explicitStarts.length ? explicitStarts[i + 1]! - 1 : totalChapters - 1;
      const baseTitle = entries[start]!.title.slice(0, 60);
      const span = end - start + 1;
      if (span > 32) {
        const subCount = Math.min(6, Math.ceil(span / 16));
        const subBase = Math.floor(span / subCount);
        const subRem = span % subCount;
        let cursor = start;
        for (let sub = 0; sub < subCount; sub += 1) {
          const count = subBase + (sub < subRem ? 1 : 0);
          const subStart = cursor;
          const subEnd = cursor + count - 1;
          cursor = subEnd + 1;
          ranges.push({
            start: subStart,
            end: subEnd,
            title: `${baseTitle} (${sub + 1}/${subCount})`,
            grouping: 'explicit_part',
          });
        }
      } else {
        ranges.push({
          start,
          end,
          title: baseTitle,
          grouping: 'explicit_part',
        });
      }
    }
    return ranges;
  }

  // 2. Fallback: balanced 5–8 chapter arcs (capped at 12 sections for very long books).
  const idealArcSize = totalChapters <= 24 ? 6 : 7;
  const minSections = Math.ceil(totalChapters / 8);
  const maxSections = Math.max(1, Math.min(12, Math.floor(totalChapters / 5)));
  const numSections = totalChapters <= 8
    ? 1
    : Math.min(12, Math.max(minSections, Math.min(maxSections, Math.round(totalChapters / idealArcSize))));

  const baseSize = Math.floor(totalChapters / numSections);
  const remainder = totalChapters % numSections;
  const ranges: PlannedSectionRange[] = [];
  let cursor = 0;
  for (let s = 0; s < numSections; s += 1) {
    const count = baseSize + (s < remainder ? 1 : 0);
    const start = cursor;
    const end = cursor + count - 1;
    cursor = end + 1;
    const firstTitle = entries[start]!.title.slice(0, 48);
    ranges.push({
      start,
      end,
      title: `Ch ${start + 1}–${end + 1}: ${firstTitle}`,
      grouping: 'balanced_arc',
    });
  }
  return ranges;
}

/**
 * PageIndex-style hierarchical outline builder for long books.
 * Groups chapters into explicit Part/卷/篇 sections when present, or balanced 5–8 chapter arcs,
 * annotating each section with chapter ranges, reading-progress status, lead titles, and openings.
 */
export function buildBookOverviewSections(
  book: Pick<BookMeta, 'totalChapters' | 'toc' | 'progress' | 'finished'>,
  sampledByIndex?: ReadonlyMap<number, BookOverviewChapterSample>,
): BookOverviewSection[] {
  const entries = normalizedBookTocEntries(book);
  const totalChapters = entries.length;
  if (totalChapters === 0) return [];

  const ranges = planBookOverviewRanges(book);
  const currentIdx = Math.max(0, Math.min(totalChapters - 1, book.progress?.chapterIndex ?? 0));
  const isFinished = Boolean(book.finished) || (book.progress?.percent ?? 0) >= 99.5;

  return ranges.map((range, sectionIndex) => {
    const progressStatus: BookOverviewSection['progress_status'] =
      isFinished || currentIdx > range.end
        ? 'read'
        : currentIdx >= range.start && currentIdx <= range.end
        ? 'current'
        : 'unread';

    const titlePickSet = new Set<number>([range.start, range.end]);
    if (progressStatus === 'current') titlePickSet.add(currentIdx);
    if (range.end - range.start >= 3) {
      titlePickSet.add(Math.floor((range.start + range.end) / 2));
    }
    const leadTitles = Array.from(titlePickSet)
      .sort((a, b) => a - b)
      .slice(0, 4)
      .map((idx) => ({
        chapter_index: idx,
        title: entries[idx]!.title,
      }));

    let leadOpening = sampledByIndex?.get(range.start)?.opening ?? '';
    if (!leadOpening && sampledByIndex) {
      for (let idx = range.start; idx <= range.end; idx += 1) {
        const sample = sampledByIndex.get(idx);
        if (sample?.opening) {
          leadOpening = sample.opening;
          break;
        }
      }
    }

    return {
      section_index: sectionIndex,
      title: range.title,
      grouping: range.grouping,
      start_chapter: range.start,
      end_chapter: range.end,
      chapter_count: range.end - range.start + 1,
      progress_status: progressStatus,
      ...(progressStatus === 'current' ? { current_chapter_in_section: currentIdx } : {}),
      lead_titles: leadTitles,
      lead_opening: leadOpening.slice(0, 160),
    };
  });
}

