import type { ChapterData } from '../../types/book';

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

export interface BookTranslationPreferences {
  language: TranslationLanguage;
  visible: boolean;
}

export interface ChapterTranslation {
  signature: string;
  paragraphs: Record<number, string>;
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

const detectedLanguageTags: Record<string, string> = {
  afr: 'af', ara: 'ar', arb: 'ar', bel: 'be', ben: 'bn', bul: 'bg', cat: 'ca', ces: 'cs',
  cmn: 'zh', dan: 'da', deu: 'de', ell: 'el', eng: 'en', est: 'et', eus: 'eu', fas: 'fa',
  fin: 'fi', fra: 'fr', gle: 'ga', glg: 'gl', guj: 'gu', heb: 'he', hin: 'hi', hrv: 'hbs',
  hun: 'hu', ind: 'id', isl: 'is', ita: 'it', jpn: 'ja', kan: 'kn', kor: 'ko', lit: 'lt',
  lav: 'lv', mal: 'ml', mar: 'mr', nld: 'nl', nob: 'nb', nno: 'no', nor: 'no', pes: 'fa',
  pol: 'pl', por: 'pt', ron: 'ro', rus: 'ru', slk: 'sk', slv: 'sl', spa: 'es', sqi: 'sq',
  srp: 'hbs', swe: 'sv', tam: 'ta', tel: 'te', tha: 'th', tgl: 'tl', tur: 'tr',
  uig: 'ug', ukr: 'uk', urd: 'ur', vie: 'vi', yue: 'zh', zho: 'zh', zsm: 'ms',
};

function chineseScript(sample: string) {
  const traditional = sample.match(/[國學書體語廣讀發這為時麼觀與樣實們來說個會點讓裡麵]/g)?.length ?? 0;
  const simplified = sample.match(/[国学书体语广读发这为时么观与样实们来说个会点让里面]/g)?.length ?? 0;
  return traditional > simplified ? 'zh_hant' : 'zh';
}

function languageTag(hint: string | undefined, sample: string) {
  const tag = hint?.trim().toLowerCase().replaceAll('_', '-') ?? '';
  const primary = tag.split('-')[0];
  const language = detectedLanguageTags[primary] ?? (/^[a-z]{2}$/.test(primary) ? primary : undefined);
  if (language === 'zh') {
    if (/^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(tag)) return 'zh_hant';
    if (/^zh-(?:hans|cn|sg)(?:-|$)/.test(tag)) return 'zh';
    return chineseScript(sample);
  }
  return language;
}

export class TranslationLanguageError extends Error {
  constructor(readonly reason: 'unknown' | 'same') {
    super(reason);
  }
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
  bookLanguage: string | undefined, sample: string, language: TranslationLanguage, signal: AbortSignal,
) {
  let from = languageTag(bookLanguage, sample);
  if (!from) {
    const { franc } = await import('franc-min');
    from = languageTag(franc(sample), sample);
  }
  const to = language === 'zh-CN' ? 'zh' : language === 'zh-TW' ? 'zh_hant' : language;
  signal.throwIfAborted();
  if (!from) throw new TranslationLanguageError('unknown');
  if (from === to) throw new TranslationLanguageError('same');
  let translateBatch: (texts: string[]) => Promise<string[]>;
  let dispose = () => {};
  if ((from === 'zh' || from === 'zh_hant') && (to === 'zh' || to === 'zh_hant')) {
    const { Converter } = to === 'zh' ? await import('opencc-js/t2cn') : await import('opencc-js/cn2t');
    const convert = Converter({ from: from === 'zh' ? 'cn' : 'tw', to: to === 'zh' ? 'cn' : 'tw' });
    translateBatch = async texts => texts.map(convert);
  } else {
    const { createLocalTranslator } = await import('../translation/localTranslator');
    const engine = await createLocalTranslator(signal);
    translateBatch = texts => engine.translate(from, to, texts);
    dispose = () => engine.dispose();
  }

  const translate = async (source: ReturnType<typeof chapterSource>): Promise<Record<number, string>> => {
    const parts: Part[] = [];
    for (const { text, index } of source) {
      for (const part of splitParagraph(text)) parts.push({ index, text: part });
    }
    const translations: Record<number, string> = {};
    const separator = ['zh-CN', 'zh-TW', 'ja'].includes(language) ? '' : ' ';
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
      const translated = await translateBatch(batch.map(part => part.text));
      signal.throwIfAborted();
      batch.forEach((part, index) => {
        const text = translated[index]?.trim();
        if (!text) throw new Error('Incomplete translation');
        translations[part.index] = translations[part.index]
          ? translations[part.index] + separator + text : text;
      });
    }
    return translations;
  };
  return { translate, dispose };
}
