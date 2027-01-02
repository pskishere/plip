import {
  DEFAULT_TTS_SETTINGS,
  type CustomLocalVoice,
  type LocalTtsModelVariant,
  type TtsSettings,
} from '../../types/book';

export type LocalVoiceLang = 'zh' | 'en' | 'ja' | 'ko';

export interface LocalVoiceProfile {
  id: string;
  name: string;
  tagline: string;
  lang: LocalVoiceLang;
  isCustom?: boolean;
}

export const LOCAL_ZIPVOICE_VOICES: LocalVoiceProfile[] = [
  {
    id: 'news-female',
    name: '亲切女声',
    tagline: '温和明快离线女声 · 适合散文、随笔与轻阅读',
    lang: 'zh',
  },
  {
    id: 'mellow-male',
    name: '舒缓男声',
    tagline: '舒缓低沉讲书男声 · 适合历史、社科与长篇叙事',
    lang: 'zh',
  },
  {
    id: 'tw-female',
    name: '台湾女声',
    tagline: '温润柔和台湾国语女声 · 适合睡前伴读与散文',
    lang: 'zh',
  },
  {
    id: 'broadcast-male',
    name: '播音男声',
    tagline: '清亮标准播音男声 · 适合商业、科普与非虚构读物',
    lang: 'zh',
  },
  {
    id: 'calm-female',
    name: '知性女声',
    tagline: '沉静知性成熟女声 · 适合人文、传记与深度阅读',
    lang: 'zh',
  },
  {
    id: 'tw-male',
    name: '台湾男声',
    tagline: '低沉温厚台湾国语男声 · 适合文学、随笔与夜间听书',
    lang: 'zh',
  },
  {
    id: 'anchor-female',
    name: '干练女声',
    tagline: '清晰干练播音女声 · 适合时评、管理与知识类书籍',
    lang: 'zh',
  },
  {
    id: 'news-female-2',
    name: '新闻女声',
    tagline: '端庄清晰播报女声 · 适合纪实、新闻与专业非虚构',
    lang: 'zh',
  },
  {
    id: 'leijun',
    name: '雷军音色',
    tagline: '参考音色示例 · 清晰沉稳的演讲风格',
    lang: 'zh',
  },
  {
    id: 'deep-en-male',
    name: '磁性男声',
    tagline: '低沉纪录片质感双语男声 · 历史、哲学与英文原版极佳',
    lang: 'en',
  },
  {
    id: 'british-female',
    name: '英伦女声',
    tagline: '优雅清晰英音女声 · 文学名著与英文原版首选',
    lang: 'en',
  },
  {
    id: 'british-male',
    name: '英伦男声',
    tagline: '斯文知性英音男声 · 适合人文、思想与英文非虚构',
    lang: 'en',
  },
  {
    id: 'warm-en-male',
    name: '叙事男声',
    tagline: '松弛自然英文讲书男声 · 适合长篇故事与双语对照',
    lang: 'en',
  },
  {
    id: 'us-female',
    name: '美式女声',
    tagline: '自然亲切美音女声 · 适合美式小说与非虚构读物',
    lang: 'en',
  },
  {
    id: 'podcast-male',
    name: '播客男声',
    tagline: '轻松对话感美音男声 · 适合商业、科技与科普读物',
    lang: 'en',
  },
];

export const LOCAL_QWEN3_VOICES: LocalVoiceProfile[] = [
  {
    id: 'serena',
    name: '温暖女声',
    tagline: '温暖柔和年轻女声 · 适合小说、散文与睡前听书',
    lang: 'zh',
  },
  {
    id: 'ryan',
    name: '节奏男声',
    tagline: '富有节奏感英文男声 · 适合非虚构、科普与英文原版',
    lang: 'en',
  },
  {
    id: 'aiden',
    name: '阳光男声',
    tagline: '清爽自然美式男声 · 适合现代小说与技术书籍',
    lang: 'en',
  },
  {
    id: 'ono_anna',
    name: '日语女声',
    tagline: '轻快自然日语女声 · 适合日文原版与轻小说',
    lang: 'ja',
  },
  {
    id: 'sohee',
    name: '韩语女声',
    tagline: '温润柔和韩语女声 · 适合韩文文学与随笔',
    lang: 'ko',
  },
];

const LEGACY_ZIPVOICE_VOICE_MAP: Record<string, string> = {
  'gentle-female': 'news-female',
  'calm-male': 'mellow-male',
  'youth-male': 'broadcast-male',
};

export const LOCAL_QWEN3_ZH_VOICES = LOCAL_QWEN3_VOICES.filter((voice) => voice.lang === 'zh');
export const LOCAL_QWEN3_MULTI_VOICES = LOCAL_QWEN3_VOICES.filter((voice) => voice.lang !== 'zh');

export function isQwen3LocalVoice(id?: string): boolean {
  return Boolean(id && LOCAL_QWEN3_VOICES.some((voice) => voice.id === id));
}

export function getLocalVoiceById(
  id?: string,
  customVoices?: CustomLocalVoice[],
): LocalVoiceProfile {
  if (id) {
    const qwen = LOCAL_QWEN3_VOICES.find((voice) => voice.id === id);
    if (qwen) return qwen;
  }
  if (id && customVoices?.length) {
    const custom = customVoices.find((voice) => voice.id === id);
    if (custom) {
      return {
        id: custom.id,
        name: custom.name,
        tagline: custom.fileName,
        lang: 'zh',
        isCustom: true,
      };
    }
  }
  if (id === 'custom') {
    return {
      id: 'custom',
      name: '自定义人声',
      tagline: '已导入的自定义参考人声',
      lang: 'zh',
      isCustom: true,
    };
  }
  const resolvedId = id ? (LEGACY_ZIPVOICE_VOICE_MAP[id] ?? id) : id;
  return LOCAL_ZIPVOICE_VOICES.find((voice) => voice.id === resolvedId)
    ?? LOCAL_ZIPVOICE_VOICES.find((voice) => voice.id === DEFAULT_TTS_SETTINGS.localVoice)
    ?? LOCAL_ZIPVOICE_VOICES[0];
}

export const LOCAL_ZH_VOICES = LOCAL_ZIPVOICE_VOICES.filter((voice) => voice.lang === 'zh');
export const LOCAL_EN_VOICES = LOCAL_ZIPVOICE_VOICES.filter((voice) => voice.lang === 'en');

export function isEnglishLocalVoice(id?: string): boolean {
  return Boolean(id && LOCAL_EN_VOICES.some((voice) => voice.id === id));
}

export function isCustomLocalVoice(id?: string): boolean {
  return Boolean(id && (id === 'custom' || id.startsWith('custom_')));
}

export function resolveLocalPlaybackVoice(
  cfg: Pick<TtsSettings, 'localVoice' | 'localEnglishVoice' | 'localQwenVoice'>,
  language?: string | null,
  sentenceText?: string,
  modelVariant?: LocalTtsModelVariant,
): string {
  if (modelVariant === 'qwen3') {
    if (isQwen3LocalVoice(cfg.localQwenVoice)) {
      return cfg.localQwenVoice!;
    }
    const langNorm = language?.trim().toLowerCase() ?? '';
    if (langNorm.startsWith('ja')) return 'ono_anna';
    if (langNorm.startsWith('ko')) return 'sohee';
    if (langNorm === 'en' || langNorm.startsWith('en-')) return 'ryan';
    return DEFAULT_TTS_SETTINGS.localQwenVoice ?? 'serena';
  }
  if (isCustomLocalVoice(cfg.localVoice)) return cfg.localVoice;
  const langNorm = language?.trim().toLowerCase() ?? '';
  let isEnglish = langNorm === 'en' || langNorm.startsWith('en-');
  if (!langNorm && sentenceText) {
    const han = sentenceText.match(/[\p{Script=Han}]/gu)?.length ?? 0;
    const latin = sentenceText.match(/[\p{Script=Latin}]/gu)?.length ?? 0;
    isEnglish = han === 0 && latin >= 6;
  } else if (sentenceText) {
    const han = sentenceText.match(/[\p{Script=Han}]/gu)?.length ?? 0;
    const latin = sentenceText.match(/[\p{Script=Latin}]/gu)?.length ?? 0;
    if (han >= 2 && han * 3 >= latin) isEnglish = false;
    else if (han === 0 && latin >= 12) isEnglish = true;
  }
  if (isEnglish) {
    const preferredEn = cfg.localEnglishVoice ?? DEFAULT_TTS_SETTINGS.localEnglishVoice ?? 'british-male';
    return isEnglishLocalVoice(preferredEn) ? preferredEn : 'british-male';
  }
  const normalizedZh = LEGACY_ZIPVOICE_VOICE_MAP[cfg.localVoice] ?? cfg.localVoice;
  return LOCAL_ZH_VOICES.some((voice) => voice.id === normalizedZh)
    ? normalizedZh
    : DEFAULT_TTS_SETTINGS.localVoice;
}
