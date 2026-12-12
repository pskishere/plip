import { DEFAULT_TTS_SETTINGS, type CustomLocalVoice, type TtsSettings } from '../../types/book';

export interface LocalVoiceProfile {
  id: string;
  name: string;
  tagline: string;
  lang: 'zh' | 'en';
  isCustom?: boolean;
}

export const LOCAL_ZIPVOICE_VOICES: LocalVoiceProfile[] = [
  {
    id: 'calm-male',
    name: '沉稳男声',
    tagline: '从容理性讲书男声 · 适合商业、社科与传记长篇听读',
    lang: 'zh',
  },
  {
    id: 'gentle-female',
    name: '温柔女声',
    tagline: '轻柔甜美伴读女声 · 适合小说、治愈系与睡前听书',
    lang: 'zh',
  },
  {
    id: 'news-female',
    name: '亲切女声',
    tagline: '温和明快离线女声 · 适合散文、随笔与轻阅读',
    lang: 'zh',
  },
  {
    id: 'youth-male',
    name: '清朗男声',
    tagline: '阳光自然青年男声 · 适合现代小说、成长与传记',
    lang: 'zh',
  },
  {
    id: 'tw-female',
    name: '台湾女声',
    tagline: '温润柔和台湾国语女声 · 适合睡前伴读与散文',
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
  {
    id: 'leijun',
    name: '雷军音色',
    tagline: '参考音色示例 · 清晰沉稳的演讲风格',
    lang: 'zh',
  },
];

export function getLocalVoiceById(
  id?: string,
  customVoices?: CustomLocalVoice[],
): LocalVoiceProfile {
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
  return LOCAL_ZIPVOICE_VOICES.find((voice) => voice.id === id)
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
  cfg: Pick<TtsSettings, 'localVoice' | 'localEnglishVoice'>,
  language?: string | null,
  sentenceText?: string,
): string {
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
  return isEnglishLocalVoice(cfg.localVoice) ? DEFAULT_TTS_SETTINGS.localVoice : cfg.localVoice;
}
