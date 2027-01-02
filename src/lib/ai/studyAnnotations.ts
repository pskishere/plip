import type { AiSettings } from '../../types/book';
import type { PinyinDensity } from '../text/studyPinyin';
import { hashStudyText, splitStudySentences, type StudySentenceSpan } from '../text/studySpans';
import {
  TranslationConfigError,
  translationLanguages,
  type BookTranslationContext,
  type TranslationLanguage,
} from './bookTranslation';
import { missingChatField } from './modelSettings';

export type StudyTrack = 'source' | 'translation';
export type StudyDisplayMode = 'inline' | 'cards';

export interface StudyTrackConfig {
  enabled: boolean;
  /** Chinese ruby pinyin (offline), English phonics/IPA (offline), or foreign phonetic/IPA/furigana above annotated words. */
  pinyin: boolean;
  pinyinDensity: PinyinDensity;
  /** Show concise inline translation glosses directly beside annotated words and phrases. */
  wordTranslations: boolean;
  /** Highlight difficult/rare words with contextual definition and vocab saving. */
  difficultWords: boolean;
  /** Highlight key concepts & domain terms in the paragraph. */
  keywords: boolean;
  /** Structural & grammatical breakdown for complex or classical sentences. */
  grammar: boolean;
  /** Hover/tap sentence playback controls with 1x and 0.75x slow speed. */
  sentenceAudio: boolean;
}

export interface BookStudyPreferences {
  displayMode: StudyDisplayMode;
  source: StudyTrackConfig;
  translation: StudyTrackConfig;
}

export interface StudyWordItem {
  term: string;
  /** Ultra-short direct word/phrase translation or plain-language gloss shown inline. */
  translation?: string;
  phonetic?: string;
  partOfSpeech?: string;
  meaning: string;
  note?: string;
}

export interface StudyKeywordItem {
  term: string;
  translation?: string;
  explanation: string;
}

export interface StudyGrammarItem {
  sentence: string;
  pattern: string;
  explanation: string;
  structure?: string;
}

export interface StudyAnnotationFeatures {
  words?: boolean;
  keywords?: boolean;
  grammar?: boolean;
}

export type StudyFeatureSelection =
  | StudyTrackConfig
  | {
      wordTranslations?: boolean;
      difficultWords?: boolean;
      pinyin?: boolean;
      keywords?: boolean;
      grammar?: boolean;
      words?: boolean;
    };

export interface ParagraphStudyAnnotation {
  textHash: string;
  difficultWords: StudyWordItem[];
  keywords: StudyKeywordItem[];
  grammar: StudyGrammarItem[];
  /**
   * Tracks which AI annotation categories have been fetched for this paragraph.
   * Legacy cached entries without `features` are treated as having all categories.
   */
  features?: StudyAnnotationFeatures;
}

export interface ChapterStudyAnnotations {
  signature: string;
  version: number;
  explanationLanguage: string;
  updatedAt?: number;
  paragraphs: Record<number, ParagraphStudyAnnotation>;
}

export const STUDY_ANNOTATION_VERSION = 2;

export function createDefaultStudyTrackConfig(): StudyTrackConfig {
  return {
    enabled: false,
    pinyin: true,
    pinyinDensity: 'rare',
    wordTranslations: true,
    difficultWords: true,
    keywords: true,
    grammar: true,
    sentenceAudio: true,
  };
}

export function createDefaultBookStudyPreferences(): BookStudyPreferences {
  return {
    displayMode: 'inline',
    source: createDefaultStudyTrackConfig(),
    translation: createDefaultStudyTrackConfig(),
  };
}

function normalizeTrackConfig(raw: unknown): StudyTrackConfig {
  const defaults = createDefaultStudyTrackConfig();
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Partial<StudyTrackConfig>;
  return {
    enabled: Boolean(obj.enabled),
    pinyin: typeof obj.pinyin === 'boolean' ? obj.pinyin : defaults.pinyin,
    pinyinDensity: obj.pinyinDensity === 'all' ? 'all' : 'rare',
    wordTranslations: typeof obj.wordTranslations === 'boolean' ? obj.wordTranslations : defaults.wordTranslations,
    difficultWords: typeof obj.difficultWords === 'boolean' ? obj.difficultWords : defaults.difficultWords,
    keywords: typeof obj.keywords === 'boolean' ? obj.keywords : defaults.keywords,
    grammar: typeof obj.grammar === 'boolean' ? obj.grammar : defaults.grammar,
    sentenceAudio: typeof obj.sentenceAudio === 'boolean' ? obj.sentenceAudio : defaults.sentenceAudio,
  };
}

export function normalizeBookStudyPreferences(raw: unknown): BookStudyPreferences {
  const defaults = createDefaultBookStudyPreferences();
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Partial<BookStudyPreferences>;
  return {
    displayMode: obj.displayMode === 'cards' ? 'cards' : 'inline',
    source: normalizeTrackConfig(obj.source),
    translation: normalizeTrackConfig(obj.translation),
  };
}

export function isTrackAiRequired(
  config: StudyTrackConfig,
  isChineseText = false,
  isEnglishText = false,
): boolean {
  if (!config.enabled) return false;
  if (config.wordTranslations || config.difficultWords || config.keywords || config.grammar) return true;
  // Non-Chinese / non-English phonetic/IPA/furigana annotations come from AI difficult-word phonetics.
  if (config.pinyin && !isChineseText && !isEnglishText) return true;
  return false;
}

export function resolveRequestedStudyFeatures(
  features?: StudyFeatureSelection,
  isChineseText = false,
  isEnglishText = false,
): Required<StudyAnnotationFeatures> {
  if (!features) {
    return { words: true, keywords: true, grammar: true };
  }
  const selection = features as Partial<StudyTrackConfig> & StudyAnnotationFeatures;
  return {
    words: Boolean(
      selection.words ||
        selection.difficultWords ||
        selection.wordTranslations ||
        (selection.pinyin && !isChineseText && !isEnglishText),
    ),
    keywords: Boolean(selection.keywords),
    grammar: Boolean(selection.grammar),
  };
}

export function hasAnyStudyFeature(features: StudyAnnotationFeatures | undefined): boolean {
  return Boolean(features && (features.words || features.keywords || features.grammar));
}

export function getCachedStudyFeatures(
  annotation: ParagraphStudyAnnotation | undefined,
): Required<StudyAnnotationFeatures> {
  if (!annotation) {
    return { words: false, keywords: false, grammar: false };
  }
  // Legacy cached entries without `features` were generated with full prompts.
  if (!annotation.features) {
    return { words: true, keywords: true, grammar: true };
  }
  return {
    words: Boolean(annotation.features.words),
    keywords: Boolean(annotation.features.keywords),
    grammar: Boolean(annotation.features.grammar),
  };
}

export function getMissingStudyFeatures(
  annotation: ParagraphStudyAnnotation | undefined,
  textHash: string,
  required: Required<StudyAnnotationFeatures>,
): Required<StudyAnnotationFeatures> {
  if (!annotation || annotation.textHash !== textHash) {
    return { ...required };
  }
  const cached = getCachedStudyFeatures(annotation);
  return {
    words: required.words && !cached.words,
    keywords: required.keywords && !cached.keywords,
    grammar: required.grammar && !cached.grammar,
  };
}

export function mergeParagraphStudyAnnotation(
  existing: ParagraphStudyAnnotation | undefined,
  incoming: ParagraphStudyAnnotation,
): ParagraphStudyAnnotation {
  if (!existing || existing.textHash !== incoming.textHash) {
    return incoming;
  }
  const existingFeatures = getCachedStudyFeatures(existing);
  const incomingFeatures = getCachedStudyFeatures(incoming);
  return {
    textHash: incoming.textHash,
    difficultWords: incomingFeatures.words ? incoming.difficultWords : existing.difficultWords,
    keywords: incomingFeatures.keywords ? incoming.keywords : existing.keywords,
    grammar: incomingFeatures.grammar ? incoming.grammar : existing.grammar,
    features: {
      words: existingFeatures.words || incomingFeatures.words,
      keywords: existingFeatures.keywords || incomingFeatures.keywords,
      grammar: existingFeatures.grammar || incomingFeatures.grammar,
    },
  };
}

export function mergeChapterStudyParagraphs(
  existing: Record<number, ParagraphStudyAnnotation>,
  incoming: Record<number, ParagraphStudyAnnotation>,
): Record<number, ParagraphStudyAnnotation> {
  const merged: Record<number, ParagraphStudyAnnotation> = { ...existing };
  for (const [key, item] of Object.entries(incoming)) {
    const idx = Number(key);
    merged[idx] = mergeParagraphStudyAnnotation(merged[idx], item);
  }
  return merged;
}

export function isTrackAnyFeatureActive(config: StudyTrackConfig): boolean {
  return Boolean(
    config.enabled &&
      (config.pinyin ||
        config.wordTranslations ||
        config.difficultWords ||
        config.keywords ||
        config.grammar ||
        config.sentenceAudio),
  );
}

export function isAnyStudyActive(prefs: BookStudyPreferences): boolean {
  return isTrackAnyFeatureActive(prefs.source) || isTrackAnyFeatureActive(prefs.translation);
}

export function sameStudyTrackConfig(a: StudyTrackConfig, b: StudyTrackConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.pinyin === b.pinyin &&
    a.pinyinDensity === b.pinyinDensity &&
    a.wordTranslations === b.wordTranslations &&
    a.difficultWords === b.difficultWords &&
    a.keywords === b.keywords &&
    a.grammar === b.grammar &&
    a.sentenceAudio === b.sentenceAudio
  );
}

export function sameBookStudyPreferences(a: BookStudyPreferences, b: BookStudyPreferences): boolean {
  return (
    a.displayMode === b.displayMode &&
    sameStudyTrackConfig(a.source, b.source) &&
    sameStudyTrackConfig(a.translation, b.translation)
  );
}

export function resolveExplanationLanguageName(locale: string): string {
  if (locale === 'zh-TW') return '繁體中文';
  if (locale === 'en') return 'English';
  if (locale === 'ja') return '日本語';
  if (Object.hasOwn(translationLanguages, locale)) {
    return translationLanguages[locale as TranslationLanguage];
  }
  return '简体中文';
}

function stripReasoningAndFences(raw: string): string {
  const withoutThink = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  // Match a fenced JSON block even when surrounded by prose or cut off before the closing fence.
  const fenced = /```(?:json|[a-z0-9_-]+)?\s*\n([\s\S]*?)(?:\n```|$)/i.exec(withoutThink);
  return fenced ? fenced[1].trim() : withoutThink;
}

function stripTrailingCommas(jsonText: string): string {
  return jsonText.replace(/,\s*([}\]])/g, '$1');
}

function extractBalancedJsonObjects(text: string): unknown[] {
  const objects: unknown[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          const slice = text.slice(start, i + 1);
          try {
            objects.push(JSON.parse(stripTrailingCommas(slice)));
          } catch {
            // Skip malformed fragment and keep salvaging later complete objects.
          }
          start = -1;
        }
      }
    }
  }
  return objects;
}

function isNonRetryableStudyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof TranslationConfigError) return true;
  const status =
    (error as { statusCode?: number; status?: number }).statusCode ??
    (error as { status?: number }).status;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return /\b(401|403|invalid[_ ]api[_ ]key|incorrect api key|unauthorized|forbidden|insufficient_quota)\b/.test(msg);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function formatStudyErrorDetail(error: unknown): string | undefined {
  if (!error) return undefined;
  const errObj = error as { statusCode?: number; status?: number; message?: string; cause?: unknown };
  const status = typeof errObj.statusCode === 'number'
    ? errObj.statusCode
    : typeof errObj.status === 'number'
      ? errObj.status
      : undefined;
  let rawMessage =
    typeof errObj.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : typeof error === 'string'
        ? error.trim()
        : '';
  if (!rawMessage && errObj.cause instanceof Error) {
    rawMessage = errObj.cause.message.trim();
  }
  // Collapse whitespace and strip HTML error bodies if a proxy returned a webpage.
  rawMessage = rawMessage.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (status === 429) return 'HTTP 429 · 请求过于频繁，请稍后重试';
  if (status === 401 || status === 403) return `HTTP ${status} · 鉴权失败，请检查 AI 配置`;
  if (status && status >= 500) return `HTTP ${status} · AI 服务暂时不可用`;
  if (status && rawMessage) return `HTTP ${status} · ${rawMessage.slice(0, 100)}`;
  if (status) return `HTTP ${status}`;
  return rawMessage ? rawMessage.slice(0, 120) : undefined;
}

function trimString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function sanitizeWordItems(raw: unknown): StudyWordItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StudyWordItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const term = trimString(obj.term ?? obj.word, 60);
    const translation = trimString(obj.translation ?? obj.gloss ?? obj.trans, 36) || undefined;
    const meaning = trimString(obj.meaning ?? obj.definition, 180) || translation || '';
    if (!term || !meaning) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const phonetic = trimString(obj.phonetic ?? obj.pinyin ?? obj.reading, 60) || undefined;
    const partOfSpeech = trimString(obj.partOfSpeech ?? obj.pos, 24) || undefined;
    const note = trimString(obj.note ?? obj.usage, 180) || undefined;
    out.push({ term, translation, phonetic, partOfSpeech, meaning, note });
    if (out.length >= 12) break;
  }
  return out;
}

function sanitizeKeywordItems(raw: unknown): StudyKeywordItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StudyKeywordItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const term = trimString(obj.term ?? obj.keyword, 60);
    const translation = trimString(obj.translation ?? obj.gloss ?? obj.trans, 36) || undefined;
    const explanation = trimString(obj.explanation ?? obj.meaning, 180) || translation || '';
    if (!term || !explanation) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ term, translation, explanation });
    if (out.length >= 6) break;
  }
  return out;
}

function sanitizeGrammarItems(
  raw: unknown,
  sentences?: readonly StudySentenceSpan[],
): StudyGrammarItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StudyGrammarItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawIdx = obj.s ?? obj.sentenceIndex ?? obj.sentence_index;
    const sIdx = typeof rawIdx === 'number' ? rawIdx : typeof rawIdx === 'string' && /^\d+$/.test(rawIdx.trim()) ? Number(rawIdx.trim()) : NaN;
    const indexedSentence =
      Number.isInteger(sIdx) && sentences && sIdx >= 0 && sIdx < sentences.length
        ? sentences[sIdx].text
        : '';
    const sentence = trimString(indexedSentence || obj.sentence || obj.quote, 320);
    const pattern = trimString(obj.pattern ?? obj.point, 80);
    const explanation = trimString(obj.explanation ?? obj.analysis, 320);
    if (!sentence || !explanation) continue;
    const structure = trimString(obj.structure ?? obj.breakdown, 220) || undefined;
    out.push({
      sentence,
      pattern: pattern || '句式结构',
      explanation,
      structure,
    });
    if (out.length >= 4) break;
  }
  return out;
}

const STUDY_WRAPPER_KEYS = new Set(['items', 'paragraphs', 'results', 'data', 'annotations']);

function hasStudyPayloadFields(obj: Record<string, unknown>): boolean {
  return (
    'difficultWords' in obj ||
    'words' in obj ||
    'keywords' in obj ||
    'grammar' in obj
  );
}

function buildParagraphAnnotationFromRow(
  obj: Record<string, unknown>,
  target: { index: number; text: string },
  features: Required<StudyAnnotationFeatures>,
  sentences?: readonly StudySentenceSpan[],
): ParagraphStudyAnnotation {
  return {
    textHash: hashStudyText(target.text),
    difficultWords: features.words ? sanitizeWordItems(obj.difficultWords ?? obj.words) : [],
    keywords: features.keywords ? sanitizeKeywordItems(obj.keywords) : [],
    grammar: features.grammar ? sanitizeGrammarItems(obj.grammar, sentences) : [],
    features: { ...features },
  };
}

export interface IncrementalStudyParagraphHit {
  index: number;
  annotation: ParagraphStudyAnnotation;
}

/**
 * Incrementally extracts completed paragraph annotation JSON objects from a live
 * LLM text stream (skipping `<think>...</think>` blocks and markdown fences) so
 * each paragraph can be rendered as soon as its JSON object closes.
 */
export function createIncrementalStudyParser(params: {
  paragraphs: readonly { index: number; text: string }[];
  requestedFeatures?: StudyAnnotationFeatures;
  sentencesByBatchPos?: readonly (readonly StudySentenceSpan[])[];
}) {
  const { paragraphs, requestedFeatures, sentencesByBatchPos } = params;
  const features: Required<StudyAnnotationFeatures> = requestedFeatures
    ? {
        words: Boolean(requestedFeatures.words),
        keywords: Boolean(requestedFeatures.keywords),
        grammar: Boolean(requestedFeatures.grammar),
      }
    : { words: true, keywords: true, grammar: true };

  let buf = '';
  let pos = 0;
  let inThink = false;
  let rootMode: 'seeking' | 'array' | 'object' | 'done' = 'seeking';
  let inString = false;
  let escaped = false;
  let objDepth = 0;
  let arrDepth = 0;
  let itemStart = -1;
  let itemTargetDepth = 1;
  let inWrapperArray = false;
  let stringStart = -1;
  let lastTopKey = '';
  let sequentialCursor = 0;
  const emitted = new Set<number>();

  const tryEmitObject = (slice: string, allowSequential: boolean): IncrementalStudyParagraphHit | null => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripTrailingCommas(slice));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const idNum =
      typeof obj.id === 'number'
        ? obj.id
        : typeof obj.id === 'string' && /^\d+$/.test(obj.id.trim())
          ? Number(obj.id.trim())
          : NaN;

    let batchPos = -1;
    if (Number.isInteger(idNum) && idNum >= 0 && idNum < paragraphs.length) {
      batchPos = idNum;
    } else if (paragraphs.length === 1 && hasStudyPayloadFields(obj)) {
      batchPos = 0;
    } else if (allowSequential && hasStudyPayloadFields(obj) && sequentialCursor < paragraphs.length) {
      batchPos = sequentialCursor;
    }
    if (batchPos < 0) return null;
    sequentialCursor = Math.max(sequentialCursor, batchPos + 1);
    const target = paragraphs[batchPos];
    if (emitted.has(target.index)) return null;
    emitted.add(target.index);
    return {
      index: target.index,
      annotation: buildParagraphAnnotationFromRow(obj, target, features, sentencesByBatchPos?.[batchPos]),
    };
  };

  const push = (delta: string): IncrementalStudyParagraphHit[] => {
    if (!delta || rootMode === 'done') return [];
    buf += delta;
    const hits: IncrementalStudyParagraphHit[] = [];

    while (pos < buf.length && rootMode !== 'done') {
      if (inThink) {
        const lowerTail = buf.slice(Math.max(0, pos - 8)).toLowerCase();
        const closeRel = lowerTail.indexOf('</think>');
        if (closeRel === -1) {
          pos = Math.max(pos, buf.length - 8);
          break;
        }
        pos = Math.max(0, pos - 8) + closeRel + '</think>'.length;
        inThink = false;
        continue;
      }

      if (rootMode === 'seeking') {
        const ch = buf[pos];
        if (ch === '<') {
          const rest = buf.slice(pos, pos + 7).toLowerCase();
          if (rest === '<think>') {
            inThink = true;
            pos += 7;
            continue;
          }
          if ('<think>'.startsWith(rest)) {
            // Wait for more characters to decide whether this is `<think>`.
            break;
          }
        }
        if (ch === '[') {
          rootMode = 'array';
          arrDepth = 1;
          objDepth = 0;
          itemTargetDepth = 1;
          pos += 1;
          continue;
        }
        if (ch === '{') {
          rootMode = 'object';
          objDepth = 1;
          arrDepth = 0;
          itemStart = pos;
          itemTargetDepth = 1;
          pos += 1;
          continue;
        }
        pos += 1;
        continue;
      }

      const ch = buf[pos];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
          if (rootMode === 'object' && objDepth === 1 && arrDepth === 0 && stringStart !== -1) {
            lastTopKey = buf.slice(stringStart + 1, pos);
          }
          stringStart = -1;
        }
        pos += 1;
        continue;
      }

      if (ch === '"') {
        inString = true;
        stringStart = pos;
        pos += 1;
        continue;
      }

      if (rootMode === 'array') {
        if (ch === '[') {
          arrDepth += 1;
        } else if (ch === ']') {
          arrDepth -= 1;
          if (arrDepth === 0) rootMode = 'done';
        } else if (ch === '{') {
          if (arrDepth === 1 && objDepth === 0) {
            itemStart = pos;
          }
          objDepth += 1;
        } else if (ch === '}') {
          if (objDepth > 0) {
            objDepth -= 1;
            if (arrDepth === 1 && objDepth === 0 && itemStart !== -1) {
              const hit = tryEmitObject(buf.slice(itemStart, pos + 1), true);
              if (hit) hits.push(hit);
              itemStart = -1;
            }
          }
        }
      } else if (rootMode === 'object') {
        if (ch === '[') {
          if (objDepth === 1 && arrDepth === 0 && STUDY_WRAPPER_KEYS.has(lastTopKey)) {
            inWrapperArray = true;
            itemStart = -1;
            itemTargetDepth = 2;
          }
          arrDepth += 1;
        } else if (ch === ']') {
          if (arrDepth > 0) {
            arrDepth -= 1;
            if (inWrapperArray && arrDepth === 0) {
              inWrapperArray = false;
            }
          }
        } else if (ch === '{') {
          if (inWrapperArray && arrDepth === 1 && objDepth === 1) {
            itemStart = pos;
          }
          objDepth += 1;
        } else if (ch === '}') {
          if (objDepth > 0) {
            objDepth -= 1;
            if (inWrapperArray && arrDepth === 1 && objDepth === 1 && itemStart !== -1) {
              const hit = tryEmitObject(buf.slice(itemStart, pos + 1), true);
              if (hit) hits.push(hit);
              itemStart = -1;
            } else if (!inWrapperArray && objDepth === 0 && itemTargetDepth === 1 && itemStart !== -1) {
              const hit = tryEmitObject(buf.slice(itemStart, pos + 1), false);
              if (hit) hits.push(hit);
              itemStart = -1;
              rootMode = 'done';
            } else if (objDepth === 0) {
              rootMode = 'done';
            }
          }
        }
      }

      pos += 1;
    }

    return hits;
  };

  return { push };
}

interface StudyParseOutcome {
  annotations: Record<number, ParagraphStudyAnnotation>;
  validJson: boolean;
}

function parseStudyAnalysisWithMeta(
  raw: string,
  paragraphs: readonly { index: number; text: string }[],
  requestedFeatures?: StudyAnnotationFeatures,
  sentencesByBatchPos?: readonly (readonly StudySentenceSpan[])[],
): StudyParseOutcome {
  const cleaned = stripReasoningAndFences(raw);
  const startArr = cleaned.indexOf('[');
  const startObj = cleaned.indexOf('{');
  let jsonText = cleaned;
  if (startArr !== -1 && (startObj === -1 || startArr < startObj)) {
    const endArr = cleaned.lastIndexOf(']');
    jsonText = endArr > startArr ? cleaned.slice(startArr, endArr + 1) : cleaned.slice(startArr);
  } else if (startObj !== -1) {
    const endObj = cleaned.lastIndexOf('}');
    jsonText = endObj > startObj ? cleaned.slice(startObj, endObj + 1) : cleaned.slice(startObj);
  }

  let parsed: unknown;
  let validJson = false;
  try {
    parsed = JSON.parse(stripTrailingCommas(jsonText));
    validJson = true;
  } catch {
    // Salvage complete top-level paragraph objects from the full array/text (not truncated at an inner `]`).
    const salvageSource = startArr !== -1 && (startObj === -1 || startArr < startObj)
      ? cleaned.slice(startArr)
      : startObj !== -1
        ? cleaned.slice(startObj)
        : cleaned;
    const salvaged = extractBalancedJsonObjects(salvageSource);
    if (salvaged.length === 0) {
      return { annotations: {}, validJson: false };
    }
    parsed = salvaged;
    validJson = false;
  }

  const extractRows = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return [];
    const obj = value as Record<string, unknown>;
    for (const key of ['items', 'paragraphs', 'results', 'data', 'annotations']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
    // Support keyed maps like { "0": { ... }, "1": { ... } }.
    const numericEntries = Object.entries(obj).filter(
      ([k, v]) => /^\d+$/.test(k) && v && typeof v === 'object' && !Array.isArray(v),
    );
    if (numericEntries.length > 0) {
      return numericEntries.map(([k, v]) => ({ id: Number(k), ...(v as Record<string, unknown>) }));
    }
    return [obj];
  };

  const rows = extractRows(parsed);

  const features: Required<StudyAnnotationFeatures> = requestedFeatures
    ? {
        words: Boolean(requestedFeatures.words),
        keywords: Boolean(requestedFeatures.keywords),
        grammar: Boolean(requestedFeatures.grammar),
      }
    : { words: true, keywords: true, grammar: true };

  const result: Record<number, ParagraphStudyAnnotation> = {};
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;
    const obj = row as Record<string, unknown>;
    const idNum = typeof obj.id === 'number' ? obj.id : typeof obj.id === 'string' ? Number(obj.id) : NaN;
    const batchPos = Number.isInteger(idNum) && idNum >= 0 && idNum < paragraphs.length
      ? idNum
      : rows.length === paragraphs.length
        ? i
        : -1;
    if (batchPos < 0) continue;
    const target = paragraphs[batchPos];
    result[target.index] = buildParagraphAnnotationFromRow(
      obj,
      target,
      features,
      sentencesByBatchPos?.[batchPos],
    );
  }
  return { annotations: result, validJson };
}

export function parseStudyAnalysisJson(
  raw: string,
  paragraphs: readonly { index: number; text: string }[],
  requestedFeatures?: StudyAnnotationFeatures,
  sentencesByBatchPos?: readonly (readonly StudySentenceSpan[])[],
): Record<number, ParagraphStudyAnnotation> {
  return parseStudyAnalysisWithMeta(raw, paragraphs, requestedFeatures, sentencesByBatchPos).annotations;
}

export function buildStudyParagraphPayload(
  paragraphs: readonly { index: number; text: string }[],
  includeSentenceTags: boolean,
): {
  payload: string;
  sentencesByBatchPos: StudySentenceSpan[][];
} {
  const sentencesByBatchPos: StudySentenceSpan[][] = [];
  const lines: string[] = [];
  for (let idx = 0; idx < paragraphs.length; idx += 1) {
    const clipped = paragraphs[idx].text.slice(0, 1400);
    if (includeSentenceTags) {
      const sentences = splitStudySentences(clipped);
      sentencesByBatchPos.push(sentences);
      if (sentences.length > 0) {
        const tagged = sentences.map((s, si) => `<s id="${si}">${s.text}</s>`).join('');
        lines.push(`<p id="${idx}">${tagged}</p>`);
        continue;
      }
    } else {
      sentencesByBatchPos.push([]);
    }
    lines.push(`<p id="${idx}">${clipped}</p>`);
  }
  return { payload: lines.join('\n'), sentencesByBatchPos };
}

export function buildStudySystemPrompt(params: {
  explanationLanguage: string;
  passageLanguageHint?: string;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor' | 'chapterTitle'>;
  features?: StudyFeatureSelection;
  isChineseText?: boolean;
  isEnglishText?: boolean;
}): string {
  const { explanationLanguage, passageLanguageHint, bookContext, features, isChineseText, isEnglishText } = params;
  const resolved = resolveRequestedStudyFeatures(features, isChineseText, isEnglishText);
  const metaParts: string[] = [];
  if (bookContext?.bookTitle?.trim()) metaParts.push(`Book: "${bookContext.bookTitle.trim()}"`);
  if (bookContext?.bookAuthor?.trim()) metaParts.push(`Author: ${bookContext.bookAuthor.trim()}`);
  if (bookContext?.chapterTitle?.trim()) metaParts.push(`Chapter: "${bookContext.chapterTitle.trim()}"`);
  const metaLine = metaParts.length ? `Context: ${metaParts.join(' | ')}.` : '';
  const langLine = passageLanguageHint ? `Passage language: ${passageLanguageHint}.` : '';

  const fieldLines: string[] = ['- "id": integer matching <p id="N">'];
  if (resolved.words) {
    // Offline phonics/pinyin handles common English IPA and Chinese pinyin locally; skip redundant phonetics to save tokens.
    const phoneticSpec = isEnglishText
      ? ''
      : isChineseText
        ? ',"phonetic":"optional tone-marked pinyin ONLY for rare/polyphonic/archaic words"'
        : ',"phonetic":"IPA/reading"';
    fieldLines.push(
      `- "difficultWords": 2-6 worthwhile vocabulary words, idioms, archaic or domain terms appearing VERBATIM in the paragraph (skip basic words). Item: {"term":"exact substring","translation":"1-5 word direct inline gloss"${phoneticSpec},"partOfSpeech":"short POS","meaning":"optional brief contextual definition (omit if translation suffices)","note":"optional brief nuance only if needed"}.`,
    );
  }
  if (resolved.keywords) {
    fieldLines.push(
      '- "keywords": 0-3 core conceptual terms or proper nouns appearing VERBATIM. Item: {"term":"exact substring","translation":"optional short gloss","explanation":"1 brief phrase on role in context"}.',
    );
  }
  if (resolved.grammar) {
    fieldLines.push(
      '- "grammar": 0-2 notable complex/multi-clause/archaic sentences (skip simple lines). Item: {"s":integer matching <s id="K">,"pattern":"short grammatical label","structure":"optional clause skeleton","explanation":"1 crisp breakdown sentence"}.',
    );
  }

  const rules: string[] = [];
  if (resolved.words || resolved.keywords) {
    rules.push(
      `Copy every "term" verbatim from the paragraph. Keep "translation" ultra-short as an inline gloss in ${explanationLanguage} (for same-language classical/domain terms, give a crisp plain-language gloss).`,
    );
  }
  if (resolved.grammar) {
    rules.push(
      `For "grammar", reference sentences by integer "s" matching <s id="K"> instead of repeating the sentence text. In "structure", NEVER use abbreviations (S/V/O/C/N/Adj/Adv); spell out full English terms (Subject, Verb, Object, Complement, Adjective, Adverb, Clause), paired with ${explanationLanguage} when non-English (e.g. "主语(Subject) + 动词(Verb) + 宾语(Object)").`,
    );
  }
  rules.push(
    'Be concise: omit optional empty fields, do not pad trivial paragraphs (empty arrays are fine), and output ONLY a compact JSON array ordered by id with no markdown fences or commentary.',
  );

  return [
    `Close-reading tutor. Analyze each <p id="N">...</p> passage; write all glosses and explanations in ${explanationLanguage}.`,
    metaLine,
    langLine,
    'Return a JSON array; each object has:',
    ...fieldLines,
    'Rules:',
    ...rules.map((rule, idx) => `${idx + 1}. ${rule}`),
  ]
    .filter(Boolean)
    .join('\n');
}

const STUDY_ATTEMPTS = 3;
const STUDY_RETRY_DELAY_MS = 500;

export async function analyzeParagraphsForStudy(params: {
  paragraphs: readonly { index: number; text: string }[];
  explanationLanguage: string;
  passageLanguageHint?: string;
  aiSettings: AiSettings | undefined;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor' | 'chapterTitle'>;
  features?: StudyFeatureSelection;
  isChineseText?: boolean;
  isEnglishText?: boolean;
  signal?: AbortSignal;
  onParagraph?: (index: number, annotation: ParagraphStudyAnnotation) => void;
}): Promise<Record<number, ParagraphStudyAnnotation>> {
  const {
    paragraphs,
    explanationLanguage,
    passageLanguageHint,
    aiSettings,
    bookContext,
    features,
    isChineseText,
    isEnglishText,
    signal,
    onParagraph,
  } = params;
  if (paragraphs.length === 0) return {};
  const requestedFeatures = resolveRequestedStudyFeatures(features, isChineseText, isEnglishText);
  if (!hasAnyStudyFeature(requestedFeatures)) return {};
  if (!aiSettings || missingChatField(aiSettings) !== null) {
    throw new TranslationConfigError();
  }

  const [{ createChatLanguageModel }, { streamText }] = await Promise.all([
    import('./modelRuntime'),
    import('ai'),
  ]);
  signal?.throwIfAborted();

  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.2, reasoning: 'none' });
  const systemPrompt = buildStudySystemPrompt({
    explanationLanguage,
    passageLanguageHint,
    bookContext,
    features: requestedFeatures,
    isChineseText,
    isEnglishText,
  });

  const invokeBatch = async (
    batch: readonly { index: number; text: string }[],
  ): Promise<Record<number, ParagraphStudyAnnotation>> => {
    const { payload, sentencesByBatchPos } = buildStudyParagraphPayload(batch, requestedFeatures.grammar);

    let lastError: unknown;
    let salvaged: Record<number, ParagraphStudyAnnotation> = {};
    const notified = new Set<number>();
    const emitParagraph = (index: number, annotation: ParagraphStudyAnnotation) => {
      salvaged[index] = annotation;
      if (!notified.has(index)) {
        notified.add(index);
        onParagraph?.(index, annotation);
      }
    };
    const maxAttempts = batch.length > 1 ? 2 : STUDY_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      signal?.throwIfAborted();
      try {
        let streamError: unknown;
        let finishReason: string | undefined;
        let full = '';
        const incremental = createIncrementalStudyParser({
          paragraphs: batch,
          requestedFeatures,
          sentencesByBatchPos,
        });
        const result = streamText({
          model: resolved.model,
          system: systemPrompt,
          prompt: payload,
          temperature: resolved.temperature,
          maxOutputTokens: resolved.maxOutputTokens,
          // Retries and batch splitting are handled explicitly here with abort support.
          maxRetries: 0,
          providerOptions: resolved.providerOptions,
          abortSignal: signal,
          onError: ({ error }) => {
            streamError ??= error;
          },
        });
        for await (const part of result.fullStream) {
          if (part.type === 'text-delta' && part.text) {
            full += part.text;
            const readyHits = incremental.push(part.text);
            for (const hit of readyHits) {
              emitParagraph(hit.index, hit.annotation);
            }
          } else if (part.type === 'error') {
            streamError ??= part.error;
          } else if (part.type === 'finish') {
            finishReason = part.finishReason;
          }
        }
        signal?.throwIfAborted();
        if (streamError) throw streamError;
        if (!full.trim()) {
          throw new Error('Empty study annotation response');
        }

        const outcome = parseStudyAnalysisWithMeta(full, batch, requestedFeatures, sentencesByBatchPos);
        for (const [k, ann] of Object.entries(outcome.annotations)) {
          emitParagraph(Number(k), ann);
        }

        const completeForBatch =
          outcome.validJson &&
          finishReason !== 'length' &&
          (Object.keys(outcome.annotations).length > 0 || batch.length === 1 || /^\s*\[\s*\]\s*$/.test(stripReasoningAndFences(full)));

        if (completeForBatch) {
          const completed: Record<number, ParagraphStudyAnnotation> = { ...salvaged };
          for (const p of batch) {
            if (!completed[p.index]) {
              const emptyAnn: ParagraphStudyAnnotation = {
                textHash: hashStudyText(p.text),
                difficultWords: [],
                keywords: [],
                grammar: [],
                features: { ...requestedFeatures },
              };
              completed[p.index] = emptyAnn;
              emitParagraph(p.index, emptyAnn);
            }
          }
          return completed;
        }

        // If truncated or partially salvaged on a multi-paragraph batch, break immediately
        // so we only re-run the missing paragraphs instead of re-generating completed ones.
        if (batch.length > 1 && (finishReason === 'length' || Object.keys(salvaged).length > 0)) {
          lastError = new Error(
            finishReason === 'length' ? 'Study annotation output truncated' : 'Partial study annotation response',
          );
          break;
        }

        lastError = new Error('Could not parse study annotation response');
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        lastError = error;
        if (isNonRetryableStudyError(error)) throw error;
      }

      if (attempt < maxAttempts - 1) {
        await sleepAbortable(STUDY_RETRY_DELAY_MS * (attempt + 1), signal);
      }
    }

    // If a multi-paragraph batch failed or truncated, preserve any salvaged paragraphs and split the rest in parallel.
    if (batch.length > 1) {
      const remaining = batch.filter((p) => !salvaged[p.index]);
      if (remaining.length === 0) return salvaged;
      if (remaining.length < batch.length) {
        const rest = await invokeBatch(remaining);
        return { ...salvaged, ...rest };
      }
      const mid = Math.ceil(batch.length / 2);
      const [left, right] = await Promise.all([
        invokeBatch(batch.slice(0, mid)),
        invokeBatch(batch.slice(mid)),
      ]);
      return { ...salvaged, ...left, ...right };
    }

    // On a single-paragraph request, return salvaged result if we decoded its object despite trailing noise.
    if (salvaged[batch[0].index]) return salvaged;
    throw lastError instanceof Error ? lastError : new Error('Study annotation failed');
  };

  return invokeBatch(paragraphs);
}
