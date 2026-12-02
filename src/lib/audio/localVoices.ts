import { DEFAULT_TTS_SETTINGS, type CustomLocalVoice } from '../../types/book';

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
    id: 'leijun',
    name: '雷军音色',
    tagline: 'ZipVoice 零样本克隆示例 · 演讲风格鲜明有辨识度',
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
      name: '自定义声音克隆',
      tagline: '已导入的自定义参考人声',
      lang: 'zh',
      isCustom: true,
    };
  }
  return LOCAL_ZIPVOICE_VOICES.find((voice) => voice.id === id)
    ?? LOCAL_ZIPVOICE_VOICES.find((voice) => voice.id === DEFAULT_TTS_SETTINGS.localVoice)
    ?? LOCAL_ZIPVOICE_VOICES[0];
}
