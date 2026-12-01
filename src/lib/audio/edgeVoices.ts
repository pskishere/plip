import type { EdgeVoiceProfile } from '../../types/book';
import type { TranslationLanguage } from '../ai/bookTranslation';

const translationVoices: Record<TranslationLanguage, string> = {
  'zh-CN': 'zh-CN-XiaoxiaoNeural',
  'zh-TW': 'zh-TW-HsiaoChenNeural',
  en: 'en-US-AvaMultilingualNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  fr: 'fr-FR-DeniseNeural',
  es: 'es-ES-ElviraNeural',
  de: 'de-DE-KatjaNeural',
};

export function narrationVoice(voice: string, language?: TranslationLanguage | null): string {
  const selected = getEdgeVoiceById(voice);
  if (!language) return selected.id;
  // Multilingual voices natively support every translation language.
  if (selected.id.includes('Multilingual')) return selected.id;
  if ((language === 'zh-CN' || language === 'zh-TW') && (selected.lang === 'zh' || selected.id.startsWith('zh-'))) {
    return selected.id;
  }
  if (language === 'en' && (selected.lang === 'en' || selected.id.startsWith('en-'))) {
    return selected.id;
  }
  return translationVoices[language];
}

/**
 * Verified Microsoft Azure Neural TTS Studio Voices (broadcast-grade Chinese & bilingual prosody).
 */
export const EDGE_NEURAL_VOICES: EdgeVoiceProfile[] = [
  // Multilingual / English Original Books
  {
    id: 'en-US-AvaMultilingualNeural',
    name: 'Ava（中英双语）',
    badge: '双语旗舰',
    tagline: '无缝中英混读自然女声 · 技术书/双语读物/英文原版首选',
    category: 'english',
    lang: 'en',
  },
  {
    id: 'en-US-AndrewMultilingualNeural',
    name: 'Andrew（中英双语）',
    badge: '双语男声',
    tagline: '温暖厚实中英混读男声 · 英文原版与商业传记极佳',
    category: 'english',
    lang: 'en',
  },

  // Flagship Recommended Chinese Audiobook Narrators
  {
    id: 'zh-CN-XiaoxiaoNeural',
    name: '晓晓',
    badge: '口碑首选',
    tagline: '温暖细腻自然女声 · 媲美真人有声书，小说/散文/人文百搭',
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
    tagline: '清澈少年感声线 · 奇幻/寓言/成长故事娓娓道来',
    category: 'featured',
    lang: 'zh',
  },

  // Regional & Dialect Expressive Voices
  {
    id: 'zh-TW-HsiaoChenNeural',
    name: '晓臻',
    badge: '台湾女声',
    tagline: '温润治愈台湾国语女声 · 深夜助眠伴读极为舒适',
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

];

export function getEdgeVoiceById(id: string): EdgeVoiceProfile {
  const voiceId = id === 'en-US-AndrewNeural' ? 'en-US-AndrewMultilingualNeural' : id;
  return EDGE_NEURAL_VOICES.find((voice) => voice.id === voiceId) ?? EDGE_NEURAL_VOICES[0];
}
