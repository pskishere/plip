import type { AiSettings } from '../../types/book';
import { getBookGlossaryKv, saveBookGlossaryKv } from '../storage/db';
import { protectGlossaryTerms } from './glossaryGuard';
import { missingChatField } from './modelSettings';
import { detectSourceLanguage } from './sourceLanguage';
import {
  DEFAULT_TRANSLATION_PACK_ID,
  LLM_TRANSLATION_PROMPT_VERSION,
  buildTranslationPackId,
  isBaihuaTranslationLanguage,
  isValidTranslationPackId,
  normalizeTranslationEngine,
  translationLanguages,
  type BookTranslationContext,
  type BookTranslationPreferences,
  type ChapterTranslation,
  type DefaultTranslationPreferences,
  type TranslateBatchOptions,
  type TranslationContextItem,
  type TranslationEngine,
  type TranslationGlossaryEntry,
  type TranslationLanguage,
  type TranslationPackMeta,
} from './translationTypes';
import { chapterSignature, chapterSource } from './wholeBookTranslationCore';

export {
  DEFAULT_TRANSLATION_PACK_ID,
  LLM_TRANSLATION_PROMPT_VERSION,
  buildTranslationPackId,
  chapterSignature,
  chapterSource,
  isBaihuaTranslationLanguage,
  isValidTranslationPackId,
  normalizeTranslationEngine,
  translationLanguages,
  type BookTranslationContext,
  type BookTranslationPreferences,
  type ChapterTranslation,
  type DefaultTranslationPreferences,
  type TranslateBatchOptions,
  type TranslationContextItem,
  type TranslationEngine,
  type TranslationGlossaryEntry,
  type TranslationLanguage,
  type TranslationPackMeta,
};

const BOOK_GLOSSARY_PREFIX = 'plip.translation.glossary.v1:';

function glossaryLocalStorage(): Storage | null {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

function normalizeGlossaryEntries(raw: unknown): TranslationGlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw
    .filter((item): item is TranslationGlossaryEntry =>
      Boolean(
        item &&
          typeof item === 'object' &&
          typeof (item as { source?: unknown }).source === 'string' &&
          typeof (item as { target?: unknown }).target === 'string',
      ),
    )
    .map((item) => ({ source: item.source.trim(), target: item.target.trim() }))
    .filter((item) => {
      if (!item.source || !item.target) return false;
      const key = item.source.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 60);
}

function writeGlossaryLocalStorage(bookId: string, cleaned: TranslationGlossaryEntry[]): void {
  const storage = glossaryLocalStorage();
  if (!bookId || !storage) return;
  try {
    if (cleaned.length === 0) {
      storage.removeItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`);
    } else {
      storage.setItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`, JSON.stringify(cleaned));
    }
  } catch {}
}

export function loadBookGlossary(bookId: string): TranslationGlossaryEntry[] {
  const storage = glossaryLocalStorage();
  if (!bookId || !storage) return [];
  try {
    const raw = storage.getItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`);
    if (!raw) return [];
    return normalizeGlossaryEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

export async function hydrateBookGlossary(bookId: string): Promise<TranslationGlossaryEntry[]> {
  if (!bookId) return [];
  const local = loadBookGlossary(bookId);
  try {
    const stored = await getBookGlossaryKv(bookId);
    if (stored && typeof stored === 'object' && Array.isArray(stored.entries)) {
      const cleaned = normalizeGlossaryEntries(stored.entries);
      if (cleaned.length > 0 || (typeof stored.updatedAt === 'number' && stored.updatedAt > 0)) {
        writeGlossaryLocalStorage(bookId, cleaned);
        return cleaned;
      }
    }
    if (local.length > 0) {
      await saveBookGlossaryKv(bookId, { updatedAt: Date.now(), entries: local }).catch(() => {});
    }
  } catch {
    // Ignore KV failures outside browser/Tauri environments.
  }
  return local;
}

export function saveBookGlossary(bookId: string, entries: TranslationGlossaryEntry[]): TranslationGlossaryEntry[] {
  const cleaned = normalizeGlossaryEntries(entries);
  writeGlossaryLocalStorage(bookId, cleaned);
  if (bookId) {
    void saveBookGlossaryKv(bookId, { updatedAt: Date.now(), entries: cleaned }).catch(() => {});
  }
  return cleaned;
}

export async function extractBookGlossaryWithLlm(params: {
  sample: string;
  targetLanguage: TranslationLanguage;
  aiSettings: AiSettings | undefined;
  bookContext?: Pick<BookTranslationContext, 'bookTitle' | 'bookAuthor'>;
  signal?: AbortSignal;
}): Promise<TranslationGlossaryEntry[]> {
  const { sample, targetLanguage, aiSettings, bookContext, signal } = params;
  if (!aiSettings || missingChatField(aiSettings) !== null) {
    throw new TranslationConfigError();
  }
  const trimmed = sample.trim().slice(0, 3600);
  if (!trimmed) return [];
  const [{ createChatLanguageModel }, { generateText }] = await Promise.all([
    import('./modelRuntime'),
    import('ai'),
  ]);
  signal?.throwIfAborted();
  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.2, reasoning: 'none' });
  const targetName = translationLanguages[targetLanguage];
  const meta = buildBookContextLineEn(bookContext);
  const systemPrompt = isBaihuaTranslationLanguage(targetLanguage)
    ? [
        `Extract 6 to 12 key Classical Chinese proper nouns, personal/era names, official titles, place names, or specialized terms from the excerpt and provide consistent, accurate ${targetLanguage === 'zh-TW-baihua' ? 'Modern Traditional Chinese (繁體白話)' : 'Modern Simplified Chinese (简体白话)'} renderings.`,
        meta ? `Context: ${meta}.` : '',
        'Return ONLY a JSON array of objects like [{"source":"...","target":"..."}]. No markdown fences or extra commentary.',
      ].filter(Boolean).join('\n')
    : [
        `Extract 6 to 12 key proper nouns, character names, or domain terms from the book excerpt and provide consistent, publication-grade ${targetName} translations.`,
        meta ? `Context: ${meta}.` : '',
        'Return ONLY a JSON array of objects like [{"source":"...","target":"..."}]. No markdown fences or extra commentary.',
      ].filter(Boolean).join('\n');
  const { text: raw } = await generateText({
    model: resolved.model,
    system: systemPrompt,
    prompt: trimmed,
    temperature: resolved.temperature,
    maxOutputTokens: resolved.maxOutputTokens,
    maxRetries: resolved.maxRetries,
    providerOptions: resolved.providerOptions,
    abortSignal: signal,
  });
  const cleaned = stripReasoningAndFences(raw);
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is TranslationGlossaryEntry =>
        Boolean(item && typeof item.source === 'string' && typeof item.target === 'string')
      )
      .map((item) => ({ source: item.source.trim(), target: item.target.trim() }))
      .filter((item) => item.source && item.target && item.source.length <= 60 && item.target.length <= 60)
      .slice(0, 20);
  } catch {
    return [];
  }
}

type Part = { index: number; text: string };
const MAX_PART_LENGTH = 1100;
const MAX_BATCH_LENGTH = 4800;
const MAX_SINGLETON_FALLBACK_CONCURRENCY = 3;

export class TranslationLanguageError extends Error {
  readonly reason: 'unknown' | 'same';
  constructor(reason: 'unknown' | 'same') {
    super(reason);
    this.reason = reason;
  }
}

export class TranslationConfigError extends Error {
  readonly code = 'ai_unconfigured' as const;
  constructor(message = 'AI model is not configured for translation') {
    super(message);
  }
}

export class TranslationLocalMtNotReadyError extends Error {
  readonly code = 'hy_mt_not_ready' as const;
  constructor(message = 'Hunyuan local translation model is not downloaded') {
    super(message);
  }
}

function stripReasoningAndFences(raw: string): string {
  let text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<context>[\s\S]*?<\/context>/gi, '')
    .trim();
  const fenced = /^```(?:[a-z0-9_-]+)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  return text;
}

function buildBookContextLine(context?: BookTranslationContext): string {
  if (!context) return '';
  const parts: string[] = [];
  if (context.bookTitle?.trim()) parts.push(`《${context.bookTitle.trim()}》`);
  if (context.bookAuthor?.trim()) parts.push(context.bookAuthor.trim());
  if (context.chapterTitle?.trim()) parts.push(context.chapterTitle.trim());
  return parts.join(' · ');
}

function buildBookContextLineEn(context?: BookTranslationContext): string {
  if (!context) return '';
  const parts: string[] = [];
  if (context.bookTitle?.trim()) parts.push(`Book: "${context.bookTitle.trim()}"`);
  if (context.bookAuthor?.trim()) parts.push(`Author: ${context.bookAuthor.trim()}`);
  if (context.chapterTitle?.trim()) parts.push(`Chapter: "${context.chapterTitle.trim()}"`);
  return parts.join(' | ');
}

function formatContextBlock(items: TranslationContextItem[] | undefined): string {
  if (!items || items.length === 0) return '';
  const lines = items
    .filter((item) => item.source.trim())
    .slice(-3)
    .map((item) => {
      const src = item.source.trim().slice(0, 320);
      const tr = item.translated?.trim().slice(0, 320);
      return tr ? `SRC: ${src}\nTR: ${tr}` : `SRC: ${src}`;
    });
  if (lines.length === 0) return '';
  return `<context>\n${lines.join('\n---\n')}\n</context>\n\n`;
}

function formatGlossaryBlock(
  glossary: TranslationGlossaryEntry[] | undefined,
  targetLanguage: TranslationLanguage,
): string {
  if (!glossary || glossary.length === 0) return '';
  const items = glossary
    .filter((g) => g.source.trim() && g.target.trim())
    .slice(0, 40)
    .map((g) => `- ${g.source.trim()} → ${g.target.trim()}`);
  if (items.length === 0) return '';
  if (targetLanguage === 'zh-CN' || targetLanguage === 'zh-CN-baihua') {
    return `本书固定术语表（遇到以下专有名词、人名或术语时请严格保持译名一致）：\n${items.join('\n')}`;
  }
  if (targetLanguage === 'zh-TW' || targetLanguage === 'zh-TW-baihua') {
    return `本書固定術語表（遇到以下專有名詞、人名或術語時請嚴格保持譯名一致）：\n${items.join('\n')}`;
  }
  return `Book glossary (keep these proper nouns and terms consistently translated):\n${items.join('\n')}`;
}

export function buildLlmTranslationSystemPrompt(
  targetLanguage: TranslationLanguage,
  batchMode: boolean,
  bookContext?: BookTranslationContext,
): string {
  const glossaryBlock = formatGlossaryBlock(bookContext?.glossary, targetLanguage);
  if (targetLanguage === 'zh-CN-baihua') {
    const meta = buildBookContextLine(bookContext);
    return [
      '你是一位精通先秦至明清古籍、文言文、诗词与传统典籍的出版级古籍今译专家，擅长将文言文与半文言译为准确、晓畅、典雅的现代简体白话文。',
      meta ? `当前书籍语境：${meta}。请据此把握时代背景、人物称谓、文风与典故。` : '',
      glossaryBlock,
      '今译准则：',
      '1. 准确疏通古义，严防望文生义：精准处理古今异义词、通假字、词类活用、互文、倒装与判断/被动句式；依据语境自然补全省略的主语、宾语或承前指代，使现代读者清晰读懂。',
      '2. 晓畅自然且保留文气：译为现代人顺畅可读的简体白话，句子干净利落、富有节奏；兼顾原著的典雅气质与情感张力，切忌生造网络热词、口水话或时代错位的现代术语。',
      '3. 妥善处理专名与典故：人名、字号、地名、年号、官职与成典保留通行写法，必要时以极简自然语义融入行文，不加括号注释或考据说明。',
      '4. 诗词韵文与对偶句：忠实传达意象、层次与言外之意，译为凝练优美的现代白话散句或短句，不凭空扩写。',
      '5. 忠实连贯与排版规范：若原文已是通顺现代白话，仅作极克制的润色而不改原意；若消息中附带 <context> 前文参考，仅用于保持人名、称谓与叙事连贯，切勿翻译或复述 <context> 内容；使用标准简体中文标点（如“”、——、……）。',
      batchMode
        ? '输出格式：严格逐段翻译每个 <p id="N">...</p>，保持完全相同的 <p id="N">...</p> 标签、编号与段数；只输出白话译文标签，不要任何前言、译注、赏析或 Markdown 代码块。'
        : '输出格式：只输出翻译后的现代简体白话正文，不要任何前言、译注、引号包裹、赏析或 Markdown 代码块。',
    ].filter(Boolean).join('\n');
  }

  if (targetLanguage === 'zh-TW-baihua') {
    const meta = buildBookContextLine(bookContext);
    return [
      '你是一位精通先秦至明清古籍、文言文、詩詞與傳統典籍的出版級古籍今譯專家，擅長將文言文與半文言譯為準確、曉暢、典雅的現代繁體白話文（臺灣出版用語習慣）。',
      meta ? `當前書籍語境：${meta}。請據此掌握時代背景、人物稱謂、文風與典故。` : '',
      glossaryBlock,
      '今譯準則：',
      '1. 準確疏通古義，嚴防望文生義：精準處理古今異義詞、通假字、詞類活用、互文、倒裝與判斷／被動句式；依語境自然補全省略的主語、賓語或承前指代，讓現代讀者一目了然。',
      '2. 曉暢自然且保留文氣：譯為現代人順暢可讀的繁體白話，句式明快有節奏；兼顧原著的典雅氣質與情感張力，切忌濫用網路流行語、口水話或時代錯置的現代詞彙。',
      '3. 妥善處理專名與典故：人名、字號、地名、年號、官職與成典保留通行寫法，必要時以極簡自然語義融入句中，不附加括號註釋或考據說明。',
      '4. 詩詞韻文與對偶句：忠實傳達意象、層次與言外之意，譯為凝練優美的現代白話散句或短句，不憑空擴寫。',
      '5. 忠實連貫與標點規範：若原文已是通順現代白話，僅作極克制的潤飾而不改原意；若訊息附帶 <context> 前文參考，僅供保持人名、稱謂與敘事連貫，切勿翻譯或重複輸出 <context>；使用繁體中文全形標點與引號（「」、『』、——、……）。',
      batchMode
        ? '輸出格式：嚴格逐段翻譯每個 <p id="N">...</p>，保持完全相同的 <p id="N">...</p> 標籤、編號與段數；只輸出白話譯文標籤，不要任何前言、譯註、賞析或 Markdown 程式碼區塊。'
        : '輸出格式：只輸出翻譯後的現代繁體白話正文，不要任何前言、譯註、賞析或 Markdown 程式碼區塊。',
    ].filter(Boolean).join('\n');
  }
  if (targetLanguage === 'zh-CN') {
    const meta = buildBookContextLine(bookContext);
    return [
      '你是一位经验丰富的中文出版级图书译者，擅长将外文书籍译为地道、传神、毫无翻译腔的现代简体中文。',
      meta ? `当前书籍语境：${meta}。请据此把握全书文风、人称与术语。` : '',
      glossaryBlock,
      '翻译准则：',
      '1. 重组语序，拒绝逐词直译：将外文长定语从句、倒装和嵌套结构拆解，按中文时间顺序、因果逻辑与流水短句自然重组。',
      '2. 彻底去翻译腔：尽量把生硬的被动语态（“被……所……”）改为主动或无主句；避免堆砌“的”字、多余的“一个/一种/进行/作为/当……时”；不引起歧义时自然省略或替换反复出现的“他/她/它/他们”。',
      '3. 贴合文体与语气：文学与对话自然传神、富有节奏感，对话要像真人说话；社科、随笔与传记凝练犀利；技术或专业内容准确克制，业内通行英文缩写或专名可自然保留，不生造拗口译名。',
      '4. 忠实原文、前后一致：完整传达原意、细微语气与修辞，不漏译也不凭空发挥；若用户消息中附带 <context> 前文参考，仅用于保持人名、称谓、术语和口吻连贯，切勿翻译或复述 <context> 内容。',
      '5. 排版规范：使用标准简体中文标点（如“”、——、……）。',
      batchMode
        ? '输出格式：严格逐段翻译每个 <p id="N">...</p>，保持完全相同的 <p id="N">...</p> 标签、编号与段数；只输出译文标签，不要任何前言、译注、解释或 Markdown 代码块。'
        : '输出格式：只输出翻译后的简体中文正文，不要任何前言、译注、引号包裹、解释或 Markdown 代码块。',
    ].filter(Boolean).join('\n');
  }

  if (targetLanguage === 'zh-TW') {
    const meta = buildBookContextLine(bookContext);
    return [
      '你是一位資深中文出版級圖書譯者，擅長將外文書籍譯為地道、傳神、毫無翻譯腔的現代繁體中文（臺灣出版用語習慣）。',
      meta ? `當前書籍語境：${meta}。請據此掌握全書文風、人稱與術語。` : '',
      glossaryBlock,
      '翻譯準則：',
      '1. 重組語序，拒絕逐詞直譯：將外文長定語從句、倒裝與嵌套結構拆解，依中文敘事邏輯與流暢短句自然重組。',
      '2. 徹底去除翻譯腔：盡量將生硬的被動語態改為主動或無主句；避免堆砌「的」字與多餘的「一個／一種／進行／作為」；不致歧義時自然省略反覆出現的代名詞。',
      '3. 貼合文體與語氣：文學與對話自然生動，社科與隨筆凝練有力，技術內容準確克制並尊重業界慣用術語。',
      '4. 忠實原文、前後一致：完整傳達原意與細微語氣，不漏譯亦不擅自增刪；若訊息附帶 <context> 前文參考，僅供保持人名、稱謂與術語一致，切勿翻譯或重複輸出 <context>。',
      '5. 標點規範：使用繁體中文全形標點與引號（「」、『』、——、……）。',
      batchMode
        ? '輸出格式：嚴格逐段翻譯每個 <p id="N">...</p>，保持完全相同的 <p id="N">...</p> 標籤、編號與段數；只輸出譯文標籤，不要任何前言、譯註、解釋或 Markdown 程式碼區塊。'
        : '輸出格式：只輸出翻譯後的繁體中文正文，不要任何前言、譯註、解釋或 Markdown 程式碼區塊。',
    ].filter(Boolean).join('\n');
  }

  const targetName = translationLanguages[targetLanguage];
  const meta = buildBookContextLineEn(bookContext);
  return [
    `You are an acclaimed literary and non-fiction book translator translating into idiomatic, publication-grade ${targetName}.`,
    meta ? `Book context: ${meta}. Adapt tone, register, and terminology accordingly.` : '',
    glossaryBlock,
    'Translation principles:',
    `1. Write like a native ${targetName} author rather than mirroring source syntax: restructure awkward clauses, passive constructions, and stiff literal idioms into natural prose.`,
    '2. Preserve the author’s voice, rhythm, nuance, and subtext—dialogue should sound genuinely spoken, narrative should flow, and technical terms should remain precise.',
    '3. Stay faithful to every detail without omissions or fabricated additions.',
    '4. If a <context> block is provided, use it ONLY to keep names, pronouns, terminology, and tone consistent; never translate or repeat <context>.',
    batchMode
      ? 'Output format: Translate each <p id="N">...</p> block while preserving the exact <p id="N">...</p> tags, IDs, and count. Output ONLY the translated <p id="N">...</p> blocks with no preamble, notes, or markdown fences.'
      : `Output format: Output ONLY the translated ${targetName} text with no preamble, notes, quotes, or markdown fences.`,
  ].filter(Boolean).join('\n');
}

function parseTaggedBatch(raw: string, expectedCount: number): string[] | null {
  const cleaned = stripReasoningAndFences(raw);
  const results = new Array<string>(expectedCount).fill('');
  const pattern = /<p\s+id=["']?(\d+)["']?\s*>([\s\S]*?)<\/p>/gi;
  let matched = 0;
  for (const match of cleaned.matchAll(pattern)) {
    const id = Number(match[1]);
    if (Number.isInteger(id) && id >= 0 && id < expectedCount) {
      const text = match[2].trim();
      if (text && !results[id]) {
        results[id] = text;
        matched++;
      }
    }
  }
  if (matched === expectedCount) return results;
  if (expectedCount === 1 && cleaned) {
    return [cleaned.replace(/^<p[^>]*>|<\/p>$/gi, '').trim()];
  }
  const blocks = cleaned.split(/\n{2,}/).map(s => s.replace(/^<p[^>]*>|<\/p>$/gi, '').trim()).filter(Boolean);
  if (blocks.length === expectedCount) return blocks;
  return null;
}

/**
 * Read whatever the model did return out of a tagged batch.
 *
 * The entries that carry a usable id are kept, and the others stay empty so
 * the caller can ask for just those again.
 */
function parsePartialBatch(raw: string, expectedCount: number): string[] {
  const cleaned = stripReasoningAndFences(raw);
  const results = new Array<string>(expectedCount).fill('');
  const pattern = /<p\s+id=["']?(\d+)["']?\s*>([\s\S]*?)<\/p>/gi;
  for (const match of cleaned.matchAll(pattern)) {
    const id = Number(match[1]);
    if (Number.isInteger(id) && id >= 0 && id < expectedCount) {
      const text = match[2].trim();
      if (text && !results[id]) results[id] = text;
    }
  }
  return results;
}

function linkAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!secondary) return { signal: primary, cleanup: () => {} };
  const controller = new AbortController();
  if (primary.aborted) {
    controller.abort(primary.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (secondary.aborted) {
    controller.abort(secondary.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onPrimary = () => controller.abort(primary.reason);
  const onSecondary = () => controller.abort(secondary.reason);
  primary.addEventListener('abort', onPrimary, { once: true });
  secondary.addEventListener('abort', onSecondary, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener('abort', onPrimary);
      secondary.removeEventListener('abort', onSecondary);
    },
  };
}

/**
 * Translate a batch of tagged paragraphs, recovering from partial `<p id="N">`
 * responses by retrying multiple missing items together in one tagged batch
 * call first before falling back to bounded-concurrency singleton calls.
 */
export async function translateTaggedBatchWithFallback(params: {
  texts: string[];
  contextBefore?: TranslationContextItem[];
  chapterTitle?: string;
  signal: AbortSignal;
  invokeTagged: (texts: string[], contextBefore?: TranslationContextItem[]) => Promise<string>;
  translateSingle: (text: string, options?: TranslateBatchOptions) => Promise<string>;
}): Promise<string[]> {
  const { texts, contextBefore, chapterTitle, signal, invokeTagged, translateSingle } = params;
  if (texts.length === 0) return [];
  if (texts.length === 1) {
    return [await translateSingle(texts[0], { contextBefore, chapterTitle, signal })];
  }

  const raw = await invokeTagged(texts, contextBefore);
  const parsed = parseTaggedBatch(raw, texts.length);
  if (parsed) return parsed;

  // The batch came back in a shape the tags could not be read from. Only the
  // paragraphs that are actually missing are asked for again, so a single
  // malformed tag does not cost the whole batch.
  const partial = parsePartialBatch(raw, texts.length);
  let missing: number[] = [];
  for (let index = 0; index < texts.length; index += 1) {
    if (!partial[index]) missing.push(index);
  }
  if (missing.length === 0) return partial;

  // If multiple paragraphs are missing, retry them together in a single tagged
  // batch call first before falling back to per-paragraph singleton calls.
  if (missing.length > 1) {
    signal.throwIfAborted();
    const retryContext: TranslationContextItem[] = [...(contextBefore ?? [])];
    for (let prev = 0; prev < missing[0]; prev += 1) {
      if (partial[prev]) {
        retryContext.push({ source: texts[prev], translated: partial[prev] });
      }
    }
    const retryRaw = await invokeTagged(
      missing.map((origIdx) => texts[origIdx]),
      retryContext.slice(-3),
    );
    const retryParsed = parseTaggedBatch(retryRaw, missing.length) ?? parsePartialBatch(retryRaw, missing.length);
    const stillMissing: number[] = [];
    for (let pos = 0; pos < missing.length; pos += 1) {
      const origIdx = missing[pos];
      const recovered = retryParsed[pos]?.trim();
      if (recovered) {
        partial[origIdx] = recovered;
      } else {
        stillMissing.push(origIdx);
      }
    }
    missing = stillMissing;
  }

  if (missing.length === 0) return partial;

  const singletonController = new AbortController();
  const { signal: singletonSignal, cleanup } = linkAbortSignals(signal, singletonController.signal);
  let cursor = 0;
  let firstError: unknown;
  const workerCount = Math.min(MAX_SINGLETON_FALLBACK_CONCURRENCY, missing.length);

  try {
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < missing.length && !singletonSignal.aborted) {
        const index = missing[cursor++];
        singletonSignal.throwIfAborted();
        const singleContext: TranslationContextItem[] = [...(contextBefore ?? [])];
        for (let prev = 0; prev < index; prev += 1) {
          if (partial[prev]) {
            singleContext.push({ source: texts[prev], translated: partial[prev] });
          } else {
            singleContext.push({ source: texts[prev] });
          }
        }
        try {
          const translated = await translateSingle(texts[index], {
            contextBefore: singleContext.slice(-3),
            chapterTitle,
            signal: singletonSignal,
          });
          partial[index] = translated;
        } catch (error) {
          if (firstError === undefined) firstError = error;
          singletonController.abort(error);
          throw error;
        }
      }
    });
    const settled = await Promise.allSettled(workers);
    if (signal.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (firstError !== undefined) throw firstError;
    const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (firstRejected) throw firstRejected.reason;
  } finally {
    cleanup();
  }
  return partial;
}

/**
 * How often a translation request is repeated before it is given up on.
 *
 * A chapter is translated in batches, so a single failed request would cost
 * the reader a whole batch of work. Two retries with a growing backoff cover
 * the transient failures (gateway hiccup, rate limit, dropped connection)
 * without hammering a provider that is genuinely down.
 */
const TRANSLATION_ATTEMPTS = 3;
const TRANSLATION_RETRY_DELAY_MS = 600;

function isNonRetryableTranslationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { statusCode?: number; status?: number }).statusCode
    ?? (error as { status?: number }).status;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return /\b(401|403|invalid[_ ]api[_ ]key|incorrect api key|unauthorized|forbidden|insufficient_quota)\b/.test(msg);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function createLlmBatchTranslator(
  targetLanguage: TranslationLanguage,
  aiSettings: AiSettings | undefined,
  signal: AbortSignal,
  bookContext?: BookTranslationContext,
): Promise<(texts: string[], options?: TranslateBatchOptions) => Promise<string[]>> {
  if (!aiSettings || missingChatField(aiSettings) !== null) {
    throw new TranslationConfigError();
  }
  const [{ createChatLanguageModel }, { streamText }] = await Promise.all([
    import('./modelRuntime'),
    import('ai'),
  ]);
  signal.throwIfAborted();
  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.35, reasoning: 'none' });

  const mergedContext = (chapterTitle?: string): BookTranslationContext | undefined => {
    if (!bookContext && !chapterTitle) return undefined;
    return { ...bookContext, chapterTitle: chapterTitle ?? bookContext?.chapterTitle };
  };

  /**
   * Call the model once, with a bounded retry for transient failures.
   *
   * A gateway hiccup, a rate limit or a dropped connection must not abort a
   * whole chapter of translation: the request is simply repeated, and the
   * first failure is re-thrown so the original error is not lost.
   */
  const invokeOnce = async (
    systemPrompt: string,
    userPrompt: string,
    activeSignal: AbortSignal,
  ): Promise<string> => {
    let firstError: unknown;
    for (let attempt = 0; attempt < TRANSLATION_ATTEMPTS; attempt += 1) {
      activeSignal.throwIfAborted();
      try {
        let streamError: unknown;
        const result = streamText({
          model: resolved.model,
          system: systemPrompt,
          prompt: userPrompt,
          temperature: resolved.temperature,
          maxOutputTokens: resolved.maxOutputTokens,
          // invokeOnce already handles bounded abortable retries with backoff.
          maxRetries: 0,
          providerOptions: resolved.providerOptions,
          abortSignal: activeSignal,
          onError: ({ error }) => {
            streamError ??= error;
          },
        });
        let full = '';
        for await (const part of result.fullStream) {
          if (part.type === 'text-delta' && part.text) {
            full += part.text;
          } else if (part.type === 'error') {
            streamError ??= part.error;
          }
        }
        if (streamError) throw streamError;
        if (full.trim()) return full;
        firstError ??= new Error('Empty translation response');
      } catch (error) {
        activeSignal.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        firstError ??= error;
        if (isNonRetryableTranslationError(error)) throw error;
      }
      if (attempt < TRANSLATION_ATTEMPTS - 1) {
        // A short, growing backoff keeps a failing provider from being hammered.
        await sleepAbortable(TRANSLATION_RETRY_DELAY_MS * (attempt + 1), activeSignal);
      }
    }
    throw firstError instanceof Error ? firstError : new Error('Translation failed');
  };

  const translateSingle = async (
    text: string,
    options?: TranslateBatchOptions,
  ): Promise<string> => {
    const activeSignal = options?.signal ?? signal;
    const systemPrompt = buildLlmTranslationSystemPrompt(targetLanguage, false, mergedContext(options?.chapterTitle));
    const prefix = formatContextBlock(options?.contextBefore);
    const isChineseTarget =
      targetLanguage === 'zh-CN' ||
      targetLanguage === 'zh-TW' ||
      targetLanguage === 'zh-CN-baihua' ||
      targetLanguage === 'zh-TW-baihua';
    const userPrompt = prefix
      ? `${prefix}${isChineseTarget ? '请仅翻译以下正文：' : 'Translate ONLY the following passage:'}\n${text}`
      : text;
    const raw = await invokeOnce(systemPrompt, userPrompt, activeSignal);
    const cleaned = stripReasoningAndFences(raw).replace(/^<p[^>]*>|<\/p>$/gi, '').trim();
    if (!cleaned) throw new Error('Empty translation response');
    return cleaned;
  };

  return async (texts: string[], options?: TranslateBatchOptions): Promise<string[]> => {
    const activeSignal = options?.signal ?? signal;
    const systemPrompt = buildLlmTranslationSystemPrompt(targetLanguage, true, mergedContext(options?.chapterTitle));
    return translateTaggedBatchWithFallback({
      texts,
      contextBefore: options?.contextBefore,
      chapterTitle: options?.chapterTitle,
      signal: activeSignal,
      invokeTagged: (batchTexts, batchContext) => {
        const prefix = formatContextBlock(batchContext);
        const payload = prefix + batchTexts.map((text, idx) => `<p id="${idx}">${text}</p>`).join('\n');
        return invokeOnce(systemPrompt, payload, activeSignal);
      },
      translateSingle,
    });
  };
}

function splitParagraph(text: string) {
  const parts: string[] = [];
  let remaining = text.trim();
  while (remaining.length > MAX_PART_LENGTH) {
    const sample = remaining.slice(0, MAX_PART_LENGTH);
    const boundaries = Array.from(sample.matchAll(/[。！？]|[.!?](?:\s+|$)|\n+|\s+/gu));
    const last = boundaries.at(-1);
    let end = last && (last.index ?? 0) > MAX_PART_LENGTH / 2
      ? (last.index ?? 0) + last[0].length : MAX_PART_LENGTH;
    if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    parts.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export async function createChapterTranslator(
  bookLanguage: string | string[] | undefined,
  sample: string,
  language: TranslationLanguage,
  signal: AbortSignal,
  options?: { engine?: TranslationEngine; aiSettings?: AiSettings; bookContext?: BookTranslationContext },
) {
  const isBaihua = isBaihuaTranslationLanguage(language);
  const from = await detectSourceLanguage(bookLanguage, sample);
  const to = language === 'zh-CN' || language === 'zh-CN-baihua'
    ? 'zh'
    : language === 'zh-TW' || language === 'zh-TW-baihua'
      ? 'zh_hant'
      : language;
  signal.throwIfAborted();
  const engine: TranslationEngine = options?.engine ?? 'llm';
  if (engine === 'local' && isBaihua) {
    throw Object.assign(
      new Error('Local Bergamot translation does not support Classical Chinese to Modern Chinese translation'),
      { code: 'unsupported' as const },
    );
  }
  if (engine === 'local' && !from) throw new TranslationLanguageError('unknown');
  if (!isBaihua && from && from === to) throw new TranslationLanguageError('same');
  let translateBatch: (texts: string[], options?: TranslateBatchOptions) => Promise<string[]>;
  let dispose = () => {};
  if (!isBaihua && (from === 'zh' || from === 'zh_hant') && (to === 'zh' || to === 'zh_hant')) {
    const { Converter } = to === 'zh' ? await import('opencc-js/t2cn') : await import('opencc-js/cn2t');
    const convert = Converter({ from: from === 'zh' ? 'cn' : 'tw', to: to === 'zh' ? 'cn' : 'tw' });
    translateBatch = async texts => texts.map(convert);
  } else if (engine === 'llm') {
    translateBatch = await createLlmBatchTranslator(language, options?.aiSettings, signal, options?.bookContext);
  } else if (engine === 'hy_mt') {
    const { getLocalMtStatus, translateWithLocalMt } = await import('../native/tauriBridge');
    const status = await getLocalMtStatus();
    signal.throwIfAborted();
    if (!status.supported) {
      throw Object.assign(new Error('Hunyuan local translation is not supported on this platform'), { code: 'unsupported' as const });
    }
    if (!status.ready) {
      throw new TranslationLocalMtNotReadyError();
    }
    translateBatch = async (texts, batchOptions) => {
      const guard = protectGlossaryTerms(texts, options?.bookContext?.glossary);
      return guard.restore(
        await translateWithLocalMt(guard.texts, language, { signal: batchOptions?.signal ?? signal }),
      );
    };
  } else {
    const { createLocalTranslator } = await import('../translation/localTranslator');
    const localEngine = await createLocalTranslator(signal);
    translateBatch = async texts => {
      const guard = protectGlossaryTerms(texts, options?.bookContext?.glossary);
      return guard.restore(await localEngine.translate(from!, to, guard.texts));
    };
    dispose = () => localEngine.dispose();
  }

  const translate = async (
    source: ReturnType<typeof chapterSource>,
    translateOptions?: TranslateBatchOptions,
  ): Promise<Record<number, string>> => {
    const { signal: activeSignal, cleanup } = linkAbortSignals(signal, translateOptions?.signal);
    const parts: Part[] = [];
    for (const { text, index } of source) {
      for (const part of splitParagraph(text)) parts.push({ index, text: part });
    }
    const translations: Record<number, string> = {};
    const separator = ['zh-CN', 'zh-TW', 'zh-CN-baihua', 'zh-TW-baihua', 'ja'].includes(language) ? '' : ' ';
    const rollingContext: TranslationContextItem[] = [...(translateOptions?.contextBefore ?? [])];
    const maxSubBatchCount = engine === 'hy_mt' ? 16 : engine === 'llm' ? 10 : 8;
    const maxSubBatchLength = engine === 'hy_mt' ? 16_000 : MAX_BATCH_LENGTH;
    let cursor = 0;
    try {
      while (cursor < parts.length) {
        activeSignal.throwIfAborted();
        const batch: Part[] = [];
        let length = 0;
        while (
          cursor < parts.length
          && batch.length < maxSubBatchCount
          && (batch.length === 0 || length + parts[cursor].text.length <= maxSubBatchLength)
        ) {
          const part = parts[cursor++];
          length += part.text.length;
          batch.push(part);
        }
        const translated = await translateBatch(batch.map(part => part.text), {
          contextBefore: rollingContext.slice(-3),
          chapterTitle: translateOptions?.chapterTitle,
          signal: activeSignal,
        });
        activeSignal.throwIfAborted();
        batch.forEach((part, index) => {
          const text = translated[index]?.trim();
          if (!text) throw new Error('Incomplete translation');
          translations[part.index] = translations[part.index]
            ? translations[part.index] + separator + text : text;
          rollingContext.push({ source: part.text, translated: text });
        });
      }
      return translations;
    } finally {
      cleanup();
    }
  };
  return { translate, dispose };
}
