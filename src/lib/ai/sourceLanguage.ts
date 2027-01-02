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

const NON_LATIN_HINT_LANGUAGES = new Set([
  'zh', 'zh_hant', 'ja', 'ko', 'ru', 'uk', 'bg', 'be', 'ar', 'fa', 'ur', 'ug',
  'he', 'hi', 'th', 'el', 'bn', 'ta', 'te', 'ml', 'mr', 'gu', 'kn',
]);
const CYRILLIC_HINT_LANGUAGES = new Set(['ru', 'uk', 'bg', 'be', 'hbs']);
const ARABIC_HINT_LANGUAGES = new Set(['ar', 'fa', 'ur', 'ug']);

function countMatches(sample: string, pattern: RegExp) {
  return sample.match(pattern)?.length ?? 0;
}

function chineseScript(sample: string, preferred?: 'zh' | 'zh_hant'): 'zh' | 'zh_hant' {
  const traditional = countMatches(
    sample,
    /[國學書體語廣讀發這為時麼觀與樣實們來說個會點讓裡麵對還經過進無開關見機動長問題頭從種當應現電話愛親聽車門間風飛馬鳥魚龍葉潔線]/g,
  );
  const simplified = countMatches(
    sample,
    /[国学书体语广读发这为时么观与样实们来说个会让里对还经过进无开关见机动长问题头从种当应现电话爱亲听车门间风飞马鸟鱼龙叶洁线]/g,
  );
  if (traditional > simplified) return 'zh_hant';
  if (simplified > traditional) return 'zh';
  return preferred ?? 'zh';
}

function languageTag(hint: unknown, sample: string) {
  // Book metadata can carry a non-string language (imported comics store an
  // array like ["zh"]), so never call `.trim()` blindly.
  const raw = Array.isArray(hint) ? hint[0] : hint;
  const tag = typeof raw === 'string' ? raw.trim().toLowerCase().replaceAll('_', '-') : '';
  const primary = tag.split('-')[0];
  const language = detectedLanguageTags[primary] ?? (/^[a-z]{2}$/.test(primary) ? primary : undefined);
  if (language === 'zh') {
    const preferred = /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(tag)
      ? 'zh_hant'
      : /^zh-(?:hans|cn|sg)(?:-|$)/.test(tag)
        ? 'zh'
        : undefined;
    return chineseScript(sample, preferred);
  }
  return language;
}

export async function detectSourceLanguage(
  bookLanguage: unknown,
  sample: string,
): Promise<string | undefined> {
  const hint = languageTag(bookLanguage, sample);
  const totalLetters = countMatches(sample, /\p{Letter}/gu);
  if (totalLetters === 0) return hint;

  const kana = countMatches(sample, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = countMatches(sample, /\p{Script=Hangul}/gu);
  const han = countMatches(sample, /\p{Script=Han}/gu);
  const cyrillic = countMatches(sample, /\p{Script=Cyrillic}/gu);
  const arabic = countMatches(sample, /\p{Script=Arabic}/gu);
  const latin = countMatches(sample, /\p{Script=Latin}/gu);

  // Weight CJK characters higher than Latin letters so Chinese/Japanese/Korean
  // prose containing English acronyms or proper nouns is not mistaken for English.
  const cjkCount = kana + hangul + han;
  const nonCjkLetters = Math.max(0, totalLetters - cjkCount);
  if (cjkCount > 0 && cjkCount * 3 >= nonCjkLetters) {
    if (kana > 0 && (kana >= 2 || kana * 4 >= han)) return 'ja';
    if (hangul > 0 && hangul >= han && hangul >= kana) return 'ko';
    if (han > 0) {
      if (hint === 'ja' && han < 12 && kana === 0) return 'ja';
      return chineseScript(sample, hint === 'zh_hant' ? 'zh_hant' : 'zh');
    }
  }

  const detectWithFranc = async () => {
    const { franc } = await import('franc-min');
    return languageTag(franc(sample), sample);
  };

  if (cyrillic > 0 && cyrillic * 2 >= totalLetters) {
    if (hint && CYRILLIC_HINT_LANGUAGES.has(hint) && cyrillic < 60) return hint;
    const detected = await detectWithFranc();
    if (detected && CYRILLIC_HINT_LANGUAGES.has(detected)) return detected;
    return hint && CYRILLIC_HINT_LANGUAGES.has(hint) ? hint : 'ru';
  }

  if (arabic > 0 && arabic * 2 >= totalLetters) {
    if (hint && ARABIC_HINT_LANGUAGES.has(hint) && arabic < 60) return hint;
    const detected = await detectWithFranc();
    if (detected && ARABIC_HINT_LANGUAGES.has(detected)) return detected;
    return hint && ARABIC_HINT_LANGUAGES.has(hint) ? hint : 'ar';
  }

  if (latin > 0 && latin * 2 >= totalLetters) {
    const latinHint = hint && !NON_LATIN_HINT_LANGUAGES.has(hint) ? hint : undefined;
    if (latin >= 60) {
      const detected = await detectWithFranc();
      if (detected && !NON_LATIN_HINT_LANGUAGES.has(detected)) return detected;
    }
    if (latinHint) return latinHint;
    const detected = await detectWithFranc();
    return detected && !NON_LATIN_HINT_LANGUAGES.has(detected) ? detected : undefined;
  }

  return (await detectWithFranc()) ?? hint;
}
