import type { AiSettings, ChapterData } from '../../types/book';
import { missingChatField } from './modelSettings';
import { detectSourceLanguage } from './sourceLanguage';

export { detectSourceLanguage } from './sourceLanguage';

export const translationLanguages = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  es: 'Español',
  de: 'Deutsch',
} as const;

export type TranslationLanguage = keyof typeof translationLanguages;
export type TranslationEngine = 'llm' | 'hy_mt' | 'local';

export function normalizeTranslationEngine(engine: unknown): TranslationEngine {
  if (engine === 'hy_mt' || engine === 'local' || engine === 'llm') return engine;
  return 'llm';
}

export interface BookTranslationPreferences {
  language: TranslationLanguage;
  visible: boolean;
  showSavedTranslations?: boolean;
}

export interface DefaultTranslationPreferences {
  language: 'auto' | TranslationLanguage;
  autoShow: boolean;
  engine?: TranslationEngine;
}

export interface ChapterTranslation {
  signature: string;
  engine?: TranslationEngine;
  promptVersion?: number;
  paragraphs: Record<number, string>;
}

import { protectGlossaryTerms } from './glossaryGuard';
export { protectGlossaryTerms };

export const LLM_TRANSLATION_PROMPT_VERSION = 2;

export interface TranslationGlossaryEntry {
  source: string;
  target: string;
}

export interface BookTranslationContext {
  bookTitle?: string;
  bookAuthor?: string;
  chapterTitle?: string;
  glossary?: TranslationGlossaryEntry[];
}

const BOOK_GLOSSARY_PREFIX = 'plip.translation.glossary.v1:';

export function loadBookGlossary(bookId: string): TranslationGlossaryEntry[] {
  if (!bookId || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is TranslationGlossaryEntry =>
        Boolean(item && typeof item.source === 'string' && typeof item.target === 'string')
      )
      .map((item) => ({ source: item.source.trim(), target: item.target.trim() }))
      .filter((item) => item.source && item.target)
      .slice(0, 60);
  } catch {
    return [];
  }
}

export function saveBookGlossary(bookId: string, entries: TranslationGlossaryEntry[]): TranslationGlossaryEntry[] {
  const seen = new Set<string>();
  const cleaned = entries
    .map((item) => ({ source: item.source.trim(), target: item.target.trim() }))
    .filter((item) => {
      if (!item.source || !item.target) return false;
      const key = item.source.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 60);
  if (bookId && typeof localStorage !== 'undefined') {
    try {
      if (cleaned.length === 0) {
        localStorage.removeItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`);
      } else {
        localStorage.setItem(`${BOOK_GLOSSARY_PREFIX}${bookId}`, JSON.stringify(cleaned));
      }
    } catch {}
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
  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.2 });
  const targetName = translationLanguages[targetLanguage];
  const meta = buildBookContextLineEn(bookContext);
  const systemPrompt = [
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

export interface TranslationContextItem {
  source: string;
  translated?: string;
}

export function chapterSource(chapter: ChapterData) {
  return chapter.blocks.flatMap((block, index) =>
    'text' in block && block.type !== 'code' && block.text.trim()
      ? [{ index, text: block.text }]
      : []
  );
}

export function chapterSignature(source: ReturnType<typeof chapterSource>) {
  const serialized = JSON.stringify(source);
  let hash = 2166136261;
  for (let index = 0; index < serialized.length; index++) {
    hash = Math.imul(hash ^ serialized.charCodeAt(index), 16777619);
  }
  return `${serialized.length}:${hash >>> 0}`;
}

type Part = { index: number; text: string };
const MAX_PART_LENGTH = 1100;
const MAX_BATCH_LENGTH = 2800;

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
  if (targetLanguage === 'zh-CN') {
    return `本书固定术语表（遇到以下专有名词、人名或术语时请严格保持译名一致）：\n${items.join('\n')}`;
  }
  if (targetLanguage === 'zh-TW') {
    return `本書固定術語表（遇到以下專有名詞、人名或術語時請嚴格保持譯名一致）：\n${items.join('\n')}`;
  }
  return `Book glossary (keep these proper nouns and terms consistently translated):\n${items.join('\n')}`;
}

function buildLlmTranslationSystemPrompt(
  targetLanguage: TranslationLanguage,
  batchMode: boolean,
  bookContext?: BookTranslationContext,
): string {
  const glossaryBlock = formatGlossaryBlock(bookContext?.glossary, targetLanguage);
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

export interface TranslateBatchOptions {
  contextBefore?: TranslationContextItem[];
  chapterTitle?: string;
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
  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.35 });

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
  const invokeOnce = async (systemPrompt: string, userPrompt: string): Promise<string> => {
    let firstError: unknown;
    for (let attempt = 0; attempt < TRANSLATION_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      try {
        const result = streamText({
          model: resolved.model,
          system: systemPrompt,
          prompt: userPrompt,
          temperature: resolved.temperature,
          maxOutputTokens: resolved.maxOutputTokens,
          maxRetries: resolved.maxRetries,
          providerOptions: resolved.providerOptions,
          abortSignal: signal,
        });
        let full = '';
        for await (const chunk of result.textStream) {
          if (chunk) full += chunk;
        }
        if (full.trim()) return full;
        firstError ??= new Error('Empty translation response');
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        firstError ??= error;
        if (isNonRetryableTranslationError(error)) throw error;
      }
      if (attempt < TRANSLATION_ATTEMPTS - 1) {
        // A short, growing backoff keeps a failing provider from being hammered.
        await sleepAbortable(TRANSLATION_RETRY_DELAY_MS * (attempt + 1), signal);
      }
    }
    throw firstError instanceof Error ? firstError : new Error('Translation failed');
  };

  const translateSingle = async (
    text: string,
    options?: TranslateBatchOptions,
  ): Promise<string> => {
    const systemPrompt = buildLlmTranslationSystemPrompt(targetLanguage, false, mergedContext(options?.chapterTitle));
    const prefix = formatContextBlock(options?.contextBefore);
    const userPrompt = prefix
      ? `${prefix}${targetLanguage === 'zh-CN' || targetLanguage === 'zh-TW' ? '请仅翻译以下正文：' : 'Translate ONLY the following passage:'}\n${text}`
      : text;
    const raw = await invokeOnce(systemPrompt, userPrompt);
    const cleaned = stripReasoningAndFences(raw).replace(/^<p[^>]*>|<\/p>$/gi, '').trim();
    if (!cleaned) throw new Error('Empty translation response');
    return cleaned;
  };

  return async (texts: string[], options?: TranslateBatchOptions): Promise<string[]> => {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await translateSingle(texts[0], options)];
    const systemPrompt = buildLlmTranslationSystemPrompt(targetLanguage, true, mergedContext(options?.chapterTitle));
    const prefix = formatContextBlock(options?.contextBefore);
    const payload = prefix + texts.map((text, idx) => `<p id="${idx}">${text}</p>`).join('\n');
    const raw = await invokeOnce(systemPrompt, payload);
    const parsed = parseTaggedBatch(raw, texts.length);
    if (parsed) return parsed;

    // The batch came back in a shape the tags could not be read from. Only the
    // paragraphs that are actually missing are asked for again, so a single
    // malformed tag does not cost the whole batch.
    const partial = parsePartialBatch(raw, texts.length);
    const missing: number[] = [];
    for (let index = 0; index < texts.length; index += 1) {
      if (!partial[index]) missing.push(index);
    }
    if (missing.length === 0) return partial;

    for (const index of missing) {
      signal.throwIfAborted();
      const contextBefore: TranslationContextItem[] = [...(options?.contextBefore ?? [])];
      for (let prev = 0; prev < index; prev += 1) {
        if (partial[prev]) {
          contextBefore.push({ source: texts[prev], translated: partial[prev] });
        }
      }
      const translated = await translateSingle(texts[index], {
        contextBefore: contextBefore.slice(-3),
        chapterTitle: options?.chapterTitle,
      });
      partial[index] = translated;
    }
    return partial;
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
  const from = await detectSourceLanguage(bookLanguage, sample);
  const to = language === 'zh-CN' ? 'zh' : language === 'zh-TW' ? 'zh_hant' : language;
  signal.throwIfAborted();
  const engine: TranslationEngine = options?.engine ?? 'llm';
  if (engine === 'local' && !from) throw new TranslationLanguageError('unknown');
  if (from && from === to) throw new TranslationLanguageError('same');
  let translateBatch: (texts: string[], options?: TranslateBatchOptions) => Promise<string[]>;
  let dispose = () => {};
  if ((from === 'zh' || from === 'zh_hant') && (to === 'zh' || to === 'zh_hant')) {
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
    translateBatch = async texts => {
      const guard = protectGlossaryTerms(texts, options?.bookContext?.glossary);
      return guard.restore(await translateWithLocalMt(guard.texts, language));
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
    const parts: Part[] = [];
    for (const { text, index } of source) {
      for (const part of splitParagraph(text)) parts.push({ index, text: part });
    }
    const translations: Record<number, string> = {};
    const separator = ['zh-CN', 'zh-TW', 'ja'].includes(language) ? '' : ' ';
    const rollingContext: TranslationContextItem[] = [...(translateOptions?.contextBefore ?? [])];
    let cursor = 0;
    while (cursor < parts.length) {
      signal.throwIfAborted();
      const batch: Part[] = [];
      let length = 0;
      while (cursor < parts.length && batch.length < 8 && length + parts[cursor].text.length <= MAX_BATCH_LENGTH) {
        const part = parts[cursor++];
        length += part.text.length;
        batch.push(part);
      }
      const translated = await translateBatch(batch.map(part => part.text), {
        contextBefore: rollingContext.slice(-3),
        chapterTitle: translateOptions?.chapterTitle,
      });
      signal.throwIfAborted();
      batch.forEach((part, index) => {
        const text = translated[index]?.trim();
        if (!text) throw new Error('Incomplete translation');
        translations[part.index] = translations[part.index]
          ? translations[part.index] + separator + text : text;
        rollingContext.push({ source: part.text, translated: text });
      });
    }
    return translations;
  };
  return { translate, dispose };
}
