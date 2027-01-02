import type { EdgeVoiceProfile, LocalTtsModelVariant } from '../../types/book';

const languageVoices: Record<string, string> = {
  zh: 'zh-CN-XiaoxiaoNeural',
  'zh-cn': 'zh-CN-XiaoxiaoNeural',
  'zh-hans': 'zh-CN-XiaoxiaoNeural',
  zh_hant: 'zh-TW-HsiaoChenNeural',
  'zh-tw': 'zh-TW-HsiaoChenNeural',
  'zh-hant': 'zh-TW-HsiaoChenNeural',
  'zh-hk': 'zh-HK-HiuGaaiNeural',
  en: 'en-US-AvaMultilingualNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  fr: 'fr-FR-DeniseNeural',
  es: 'es-ES-ElviraNeural',
  de: 'de-DE-KatjaNeural',
  it: 'it-IT-ElsaNeural',
  pt: 'pt-BR-FranciscaNeural',
  ru: 'ru-RU-SvetlanaNeural',
  ar: 'ar-SA-ZariyahNeural',
  th: 'th-TH-PremwadeeNeural',
  vi: 'vi-VN-HoaiMyNeural',
  nl: 'nl-NL-ColetteNeural',
  pl: 'pl-PL-ZofiaNeural',
  tr: 'tr-TR-EmelNeural',
  sv: 'sv-SE-SofieNeural',
  da: 'da-DK-ChristelNeural',
  nb: 'nb-NO-PernilleNeural',
  no: 'nb-NO-PernilleNeural',
  fi: 'fi-FI-NooraNeural',
  cs: 'cs-CZ-VlastaNeural',
  hu: 'hu-HU-NoemiNeural',
  ro: 'ro-RO-AlinaNeural',
  el: 'el-GR-AthinaNeural',
  he: 'he-IL-HilaNeural',
  hi: 'hi-IN-SwaraNeural',
  id: 'id-ID-GadisNeural',
  ms: 'ms-MY-YasminNeural',
  uk: 'uk-UA-PolinaNeural',
  ca: 'ca-ES-JoanaNeural',
  bg: 'bg-BG-KalinaNeural',
  sk: 'sk-SK-ViktoriaNeural',
  sl: 'sl-SI-PetraNeural',
  fa: 'fa-IR-DilaraNeural',
  ur: 'ur-PK-UzmaNeural',
  bn: 'bn-IN-TanishaaNeural',
  ta: 'ta-IN-PallaviNeural',
  te: 'te-IN-ShrutiNeural',
  ml: 'ml-IN-SobhanaNeural',
  mr: 'mr-IN-AarohiNeural',
  gu: 'gu-IN-DhwaniNeural',
  kn: 'kn-IN-SapnaNeural',
  af: 'af-ZA-AdriNeural',
  tl: 'fil-PH-BlessicaNeural',
};

function normalizeNarrationLanguage(language?: string | null): string | null {
  if (!language) return null;
  const raw = language.trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'zh_hant' || raw === 'zh-tw' || raw === 'zh-hant') return 'zh-tw';
  if (raw === 'zh-hk' || raw === 'zh-mo') return 'zh-hk';
  if (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-hans' || raw === 'zh-sg') return 'zh-cn';
  const primary = raw.replaceAll('_', '-').split('-')[0];
  return primary || null;
}

export function narrationVoice(voice: string, language?: string | null): string {
  const selected = getEdgeVoiceById(voice);
  const normalized = normalizeNarrationLanguage(language);
  if (!normalized) return selected.id;
  // Multilingual voices natively support every language.
  if (selected.id.includes('Multilingual')) return selected.id;
  if ((normalized === 'zh-cn' || normalized === 'zh-tw' || normalized === 'zh-hk')
    && (selected.lang === 'zh' || selected.id.startsWith('zh-'))) {
    return selected.id;
  }
  if (normalized === 'en' && (selected.lang === 'en' || selected.id.startsWith('en-'))) {
    return selected.id;
  }
  if (selected.id.toLowerCase().startsWith(normalized + '-')) {
    return selected.id;
  }
  return languageVoices[normalized] ?? 'en-US-AvaMultilingualNeural';
}

export function detectSentenceScriptLanguage(text: string): string | null {
  const kana = text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  if (kana >= 2) return 'ja';
  const hangul = text.match(/[\p{Script=Hangul}]/gu)?.length ?? 0;
  if (hangul >= 2) return 'ko';
  const thai = text.match(/[\p{Script=Thai}]/gu)?.length ?? 0;
  if (thai >= 3) return 'th';
  const cyrillic = text.match(/[\p{Script=Cyrillic}]/gu)?.length ?? 0;
  if (cyrillic >= 4) return 'ru';
  const arabic = text.match(/[\p{Script=Arabic}]/gu)?.length ?? 0;
  if (arabic >= 4) return 'ar';
  const hebrew = text.match(/[\p{Script=Hebrew}]/gu)?.length ?? 0;
  if (hebrew >= 4) return 'he';
  const greek = text.match(/[\p{Script=Greek}]/gu)?.length ?? 0;
  if (greek >= 4) return 'el';
  const devanagari = text.match(/[\p{Script=Devanagari}]/gu)?.length ?? 0;
  if (devanagari >= 4) return 'hi';
  const han = text.match(/[\p{Script=Han}]/gu)?.length ?? 0;
  const latin = text.match(/[\p{Script=Latin}]/gu)?.length ?? 0;
  if (han >= 2 && han * 3 >= latin) return 'zh-cn';
  // Only switch away from a Chinese voice for pure Latin prose (not short inline acronyms).
  if (han === 0 && latin >= 12) return 'en';
  return null;
}

export function resolveSentenceVoice(
  voice: string,
  sentenceText: string,
  chapterLanguage?: string | null,
): string {
  const selected = getEdgeVoiceById(voice);
  if (selected.id.includes('Multilingual')) return selected.id;
  const scriptLang = detectSentenceScriptLanguage(sentenceText);
  if (scriptLang) {
    // If the chapter is already detected as a specific Latin language (e.g. fr/de/es/it/pt),
    // keep that Latin language instead of downgrading to generic 'en'.
    const normalizedChapter = normalizeNarrationLanguage(chapterLanguage);
    if (scriptLang === 'en' && normalizedChapter && !['zh-cn', 'zh-tw', 'zh-hk', 'ja', 'ko', 'ru', 'ar', 'th', 'he', 'el', 'hi'].includes(normalizedChapter)) {
      return narrationVoice(voice, normalizedChapter);
    }
    return narrationVoice(voice, scriptLang);
  }
  return narrationVoice(voice, chapterLanguage);
}

const LOCAL_ZIPVOICE_LANGUAGES = new Set(['zh-cn', 'zh-tw', 'zh-hk', 'en']);
const LOCAL_QWEN3_LANGUAGES = new Set([
  'zh-cn',
  'zh-tw',
  'zh-hk',
  'en',
  'ja',
  'ko',
  'de',
  'es',
  'fr',
  'it',
  'pt',
  'ru',
]);

export function supportsLocalZipVoice(
  language?: string | null,
  sentenceText?: string,
  modelVariant?: LocalTtsModelVariant,
): boolean {
  const allowed = modelVariant === 'qwen3' ? LOCAL_QWEN3_LANGUAGES : LOCAL_ZIPVOICE_LANGUAGES;
  if (sentenceText) {
    const scriptLang = detectSentenceScriptLanguage(sentenceText);
    if (scriptLang && !allowed.has(scriptLang)) {
      return false;
    }
  }
  const normalized = normalizeNarrationLanguage(language);
  if (normalized && !allowed.has(normalized)) {
    return false;
  }
  return true;
}

/**
 * Verified Microsoft Azure Neural TTS Studio Voices (broadcast-grade Chinese & bilingual prosody).
 */
export const EDGE_NEURAL_VOICES: EdgeVoiceProfile[] = [
  // Multilingual / English Original Books (primary default voice)
  {
    id: 'en-US-AvaMultilingualNeural',
    name: 'Ava（中英双语）',
    badge: '中英双语',
    tagline: '无缝中英混读自然女声 · 技术书/双语读物/英文原版首选',
    category: 'english',
    lang: 'en',
  },

  // Flagship Recommended Chinese Audiobook Narrators
  {
    id: 'zh-CN-XiaoxiaoNeural',
    name: '晓晓',
    badge: '口碑首选',
    tagline: '温暖自然女声 · 适合小说、散文与人文类书籍',
    category: 'featured',
    lang: 'zh',
  },
  {
    id: 'zh-CN-YunjianNeural',
    name: '云健',
    badge: '沉稳播音',
    tagline: '浑厚磁性播音男声 · 历史/中医/哲学/商业/悬疑讲书极佳',
    category: 'featured',
    lang: 'zh',
  },
  {
    id: 'zh-CN-YunxiNeural',
    name: '云希',
    badge: '情感叙事',
    tagline: '阳光清朗青年男声 · 现代小说/传记/长篇叙事流畅自然',
    category: 'featured',
    lang: 'zh',
  },
  {
    id: 'zh-CN-XiaoyiNeural',
    name: '晓伊',
    badge: '灵动柔美',
    tagline: '轻柔生动女声 · 情感读物/轻小说/散文随笔细腻有情绪',
    category: 'featured',
    lang: 'zh',
  },
  {
    id: 'zh-CN-YunyangNeural',
    name: '云扬',
    badge: '专业知识',
    tagline: '沉静专业播音男声 · 科普/管理/深度非虚构如播客主持人',
    category: 'featured',
    lang: 'zh',
  },
  {
    id: 'zh-CN-YunxiaNeural',
    name: '云夏',
    badge: '清新故事',
    tagline: '清澈少年声线 · 适合奇幻、寓言与成长故事',
    category: 'featured',
    lang: 'zh',
  },

  // Secondary Multilingual Male Voice (kept selectable & recognized for saved
  // user settings/packs, ordered below reliable flagship voices due to higher
  // upstream TLS stream drops on Microsoft's gateway)
  {
    id: 'en-US-AndrewMultilingualNeural',
    name: 'Andrew（中英双语）',
    badge: '双语男声',
    tagline: '温暖厚实中英混读男声 · 英文原版与商业传记极佳',
    category: 'english',
    lang: 'en',
  },

  // Regional & Dialect Expressive Voices
  {
    id: 'zh-TW-HsiaoChenNeural',
    name: '晓臻',
    badge: '台湾女声',
    tagline: '温和台湾国语女声 · 适合夜间睡前听书',
    category: 'dialect',
    lang: 'zh',
  },
  {
    id: 'zh-TW-YunJheNeural',
    name: '云哲',
    badge: '台湾男声',
    tagline: '儒雅温和台湾国语男声 · 文学随笔与温情叙事',
    category: 'dialect',
    lang: 'zh',
  },
  {
    id: 'zh-HK-HiuGaaiNeural',
    name: '晓佳',
    badge: '粤语女声',
    tagline: '标准自然粤语女声 · 粤语听书地道流畅',
    category: 'dialect',
    lang: 'zh',
  },
  {
    id: 'zh-HK-WanLungNeural',
    name: '云龙',
    badge: '粤语男声',
    tagline: '沉稳磁性粤语男声 · 武侠/历史/都市粤语演绎',
    category: 'dialect',
    lang: 'zh',
  },
  {
    id: 'zh-CN-liaoning-XiaobeiNeural',
    name: '晓北',
    badge: '东北评书',
    tagline: '幽默接地气东北腔女声 · 听书解闷超有烟火气',
    category: 'dialect',
    lang: 'zh',
  },
  {
    id: 'zh-CN-shaanxi-XiaoniNeural',
    name: '晓妮',
    badge: '陕西风韵',
    tagline: '温婉关中腔调女声 · 乡土文学与民俗故事别具韵味',
    category: 'dialect',
    lang: 'zh',
  },

  // Japanese Voices
  {
    id: 'ja-JP-NanamiNeural',
    name: '七海（日语女声）',
    badge: '日语女声',
    tagline: '温柔清晰日语女声 · 适合日文小说、轻小说与随笔',
    category: 'japanese',
    lang: 'ja',
  },
  {
    id: 'ja-JP-KeitaNeural',
    name: '圭太（日语男声）',
    badge: '日语男声',
    tagline: '沉稳自然日语男声 · 适合历史、推理与社科书籍',
    category: 'japanese',
    lang: 'ja',
  },

  // Korean Voices
  {
    id: 'ko-KR-SunHiNeural',
    name: '善熙（韩语女声）',
    badge: '韩语女声',
    tagline: '清亮自然韩语女声 · 适合文学、散文与日常阅读',
    category: 'korean',
    lang: 'ko',
  },
  {
    id: 'ko-KR-InJoonNeural',
    name: '仁俊（韩语男声）',
    badge: '韩语男声',
    tagline: '温和稳重韩语男声 · 适合传记、人文与长篇叙事',
    category: 'korean',
    lang: 'ko',
  },

  // Other International Voices
  {
    id: 'fr-FR-DeniseNeural',
    name: '丹妮丝（法语女声）',
    badge: '法语女声',
    tagline: '优雅自然法语女声 · 适合法国文学与随笔',
    category: 'international',
    lang: 'fr',
  },
  {
    id: 'fr-FR-HenriNeural',
    name: '亨利（法语男声）',
    badge: '法语男声',
    tagline: '沉稳清朗法语男声 · 适合历史、哲学与纪实',
    category: 'international',
    lang: 'fr',
  },
  {
    id: 'de-DE-KatjaNeural',
    name: '卡佳（德语女声）',
    badge: '德语女声',
    tagline: '清晰温和德语女声 · 适合德语文学与科普',
    category: 'international',
    lang: 'de',
  },
  {
    id: 'de-DE-ConradNeural',
    name: '康拉德（德语男声）',
    badge: '德语男声',
    tagline: '厚实理性德语男声 · 适合思想、历史与传记',
    category: 'international',
    lang: 'de',
  },
  {
    id: 'es-ES-ElviraNeural',
    name: '艾尔维拉（西语女声）',
    badge: '西语女声',
    tagline: '明快自然西班牙语女声 · 适合拉美与西语文学',
    category: 'international',
    lang: 'es',
  },
  {
    id: 'es-ES-AlvaroNeural',
    name: '阿尔瓦罗（西语男声）',
    badge: '西语男声',
    tagline: '温暖稳重西班牙语男声 · 适合长篇故事与纪实',
    category: 'international',
    lang: 'es',
  },

];

export function getEdgeVoiceById(id: string): EdgeVoiceProfile {
  const voiceId = id === 'en-US-AndrewNeural' ? 'en-US-AndrewMultilingualNeural' : id;
  return EDGE_NEURAL_VOICES.find((voice) => voice.id === voiceId) ?? EDGE_NEURAL_VOICES[0];
}

const DEFAULT_MONOLINGUAL_EN_FEMALE = 'en-US-AriaNeural';
const DEFAULT_MONOLINGUAL_EN_MALE = 'en-US-GuyNeural';

/**
 * Returns a strict monolingual US English Neural voice for isolated English
 * words, phonics playback, and pure-English study clips.
 *
 * Microsoft's `*MultilingualNeural` voices run per-utterance language detection
 * and frequently mispronounce isolated English cognates (e.g. reading `decide`
 * as Italian/Spanish "de-chi-de" or `table`/`chance` as French) and ignore
 * slow `<prosody rate>` changes on single words.
 */
export function resolveMonolingualEnglishVoice(preferredVoice?: string | null): string {
  const raw = (preferredVoice ?? '').trim();
  if (raw && raw.startsWith('en-') && !raw.includes('Multilingual')) {
    return raw;
  }
  if (/Andrew|Guy|Christopher|Eric|Roger|Steffan|Yun|Jhe|Lung|Keita|InJoon|Henri|Conrad|Alvaro/i.test(raw)) {
    return DEFAULT_MONOLINGUAL_EN_MALE;
  }
  return DEFAULT_MONOLINGUAL_EN_FEMALE;
}
