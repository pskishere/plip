export type PinyinDensity = 'all' | 'rare';

export interface PinyinCharRun {
  /** Exact UTF-16 substring from the source text (1 code point for annotated Han, or contiguous unannotated text). */
  text: string;
  /** UTF-16 start offset within the input string. */
  start: number;
  /** UTF-16 end offset within the input string. */
  end: number;
  /** Tone-marked pinyin when this run should display ruby above it. */
  pinyin?: string;
}

type PinyinAllItem = {
  origin: string;
  pinyin: string;
  isZh: boolean;
};

type PinyinFn = (
  text: string,
  options: { type: 'all'; toneType?: 'symbol' | 'num' | 'none' },
) => PinyinAllItem[];

const HAN_RE = /\p{Script=Han}/u;

// High-frequency everyday Simplified + Traditional Chinese characters kept clean in `rare` mode.
const COMMON_ZH_CHARS = new Set(Array.from(
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严龙飞' +
  '吗呢吧啊呀哦哇嘛嗯哈哎嘿喂呗啦哪谁啥怎您咱它她他谁么' +
  '吃喝睡走跑跳笑哭看听说读写买卖找拿放坐站开关进出回来上下左右前后里外大小多少好坏新旧冷热快慢早晚高低长短轻重远近黑白色红黄蓝绿紫灰粉金银' +
  '父母爸妈爷奶叔姨哥姐弟妹夫妻儿女孩子朋友同学老师医生学生老板同事邻居客人' +
  '春夏秋冬风雨雪云雷电霜雾冰山水河海湖江溪林树花草叶木竹石沙土田野村镇城街路桥楼房室门窗床桌椅灯镜书笔纸画歌影球车船飞机票钱卡钟表衣服鞋帽包手机电脑网' +
  '开心快乐高兴幸福喜欢爱恨怕怒悲伤难过担心着急紧张放松平静希望相信知道明白懂记得忘以为觉得认为感觉发现看到听到遇到收到得到找到想到' +
  '虽然但是因为所以如果那么只要只有不管无论即使尽管而且并且或者还是不仅不但虽然然而不过其实原来已经曾经正在刚刚马上立刻终于一直总是经常常常有时偶尔从来仍然依然非常十分特别极其比较稍微稍微有点有点儿完全全部几乎大概可能也许应该必须需要可以能够愿意敢肯' +
  '今天明天昨天现在过去未来刚才以后以前时候时间秒分点钟天日周星期月年岁' +
  '身体头脸眼耳鼻口舌牙手脚腿臂背胸腹心血骨皮毛发疾病痛药医院健康休息' +
  '世界社会国家城市地方环境自然动物植物生命生活工作学习读书教育知识文化历史科学艺术音乐电影体育游戏新闻信息问题答案方法办法原因结果目的意义价值影响作用机会条件标准规则原则计划目标任务安排准备开始结束继续停止完成成功失败变化发展进步提高改善增加减少保持保护支持帮助合作交流沟通联系分享介绍说明解释证明表示表达反映表现体现' +
  '這為時們來個國說產種後動經過進著部電裡實機當從業開還因些然義樣與關線數問建無係軍最立想並提題程員位總設管長頭資邊級圖統較將組見計別處給導壓濟階術極聯認權證改清採轉單風教帶場車務萬達積示議聲報鬥類離華確書復際驗連斷難礦委備辦省響約歷構稱準號率維劃選標寫候親效查養置層專狀廠識適屬圓調滿縣照參紅細聽鐵價嚴龍飛' +
  '嗎麼誰讓對會點學話讀寫買賣找開關進來從這裡邊裡面東西南北朋友老師學生醫生孩子媽媽爸爸爺爺奶奶哥哥姐姐弟弟妹妹時間今天明天昨天現在以後以前已經曾經正在馬上終於經常有時應該必須需要能夠願意雖然但是因為所以如果那麼而且或者不僅非常特別完全幾乎大概可能也許希望相信知道明白記得覺得認為感覺發現遇到收到幫助支持合作交流說明解釋問題方法原因結果目標計劃準備開始結束繼續完成成功失敗變化發展' +
  '一二三四五六七八九十百千万亿零两半双全每各某'
));

const CUSTOM_LITERARY_PINYIN: Record<string, string> = {
  '般若': 'bō rě',
  '南无': 'nā mó',
  '阿弥陀佛': 'ē mí tuó fó',
  '阿耨多罗': 'ā nòu duō luó',
  '药叉': 'yào chā',
  '夜叉': 'yè chā',
  '梵行': 'fàn xíng',
  '阿难': 'ā nán',
  '菩萨': 'pú sà',
  '菩提': 'pú tí',
  '伽蓝': 'qié lán',
  '单于': 'chán yú',
  '龟兹': 'qiū cí',
  '大宛': 'dà yuān',
  '吐蕃': 'tǔ bō',
  '身毒': 'yuān dú',
  '月氏': 'ròu zhī',
  '冒顿': 'mò dú',
  '可汗': 'kè hán',
  '便宜行事': 'biàn yí xíng shì',
  '说客': 'shuì kè',
  '游说': 'yóu shuì',
  '长物': 'zhàng wù',
  '重创': 'zhòng chuāng',
  '乐山': 'yào shān',
};

let pinyinFn: PinyinFn | null = null;
let loadPromise: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

const CACHE_LIMIT = 2000;
const pinyinCache = new Map<string, PinyinCharRun[]>();

function fnv1aHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function pinyinCacheKey(density: PinyinDensity, text: string): string {
  return `${density}:${text.length}:${fnv1aHash(text)}:${text.slice(0, 16)}:${text.slice(-16)}`;
}

export function hasChineseChars(text: string): boolean {
  return HAN_RE.test(text);
}

export function isPinyinEngineReady(): boolean {
  return pinyinFn !== null;
}

export function subscribePinyinReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensurePinyinEngineLoaded(): Promise<boolean> {
  if (pinyinFn) return true;
  if (!loadPromise) {
    loadPromise = import('pinyin-pro')
      .then((mod) => {
        if (typeof mod.customPinyin === 'function') {
          try {
            mod.customPinyin(CUSTOM_LITERARY_PINYIN);
          } catch {
            // Keep default dictionary if custom entries fail.
          }
        }
        pinyinFn = mod.pinyin as unknown as PinyinFn;
        for (const listener of listeners) {
          try {
            listener();
          } catch {}
        }
        return true;
      })
      .catch(() => {
        loadPromise = null;
        return false;
      });
  }
  return loadPromise;
}

/**
 * Synchronously builds ruby pinyin runs for `text` once `pinyin-pro` is loaded.
 * Returns `null` if the engine is still loading or `text` contains no Han characters.
 *
 * Every UTF-16 code unit in `text` is preserved verbatim and in order across runs.
 */
export function buildChinesePinyinRuns(
  text: string,
  density: PinyinDensity = 'rare',
): PinyinCharRun[] | null {
  if (!pinyinFn || !text || !HAN_RE.test(text)) return null;
  const cacheKey = pinyinCacheKey(density, text);
  const cached = pinyinCache.get(cacheKey);
  if (cached) {
    // Refresh entry recency for true LRU eviction.
    pinyinCache.delete(cacheKey);
    pinyinCache.set(cacheKey, cached);
    return cached;
  }

  let items: PinyinAllItem[];
  try {
    items = pinyinFn(text, { type: 'all', toneType: 'symbol' });
  } catch {
    return null;
  }

  const runs: PinyinCharRun[] = [];
  let offset = 0;

  const pushPlain = (chunk: string, start: number, end: number) => {
    const prev = runs[runs.length - 1];
    if (prev && !prev.pinyin && prev.end === start) {
      prev.text += chunk;
      prev.end = end;
    } else {
      runs.push({ text: chunk, start, end });
    }
  };

  for (const item of items) {
    const origin = item.origin ?? '';
    if (!origin) continue;
    const start = offset;
    const end = start + origin.length;
    offset = end;

    const shouldAnnotate =
      item.isZh &&
      Boolean(item.pinyin) &&
      HAN_RE.test(origin) &&
      (density === 'all' || !COMMON_ZH_CHARS.has(origin));

    if (shouldAnnotate) {
      runs.push({ text: origin, start, end, pinyin: item.pinyin });
    } else {
      pushPlain(origin, start, end);
    }
  }

  // Guard against any edge case where the library dropped trailing code units.
  if (offset < text.length) {
    pushPlain(text.slice(offset), offset, text.length);
  }

  if (pinyinCache.size >= CACHE_LIMIT) {
    const firstKey = pinyinCache.keys().next().value;
    if (firstKey !== undefined) pinyinCache.delete(firstKey);
  }
  pinyinCache.set(cacheKey, runs);
  return runs;
}

/**
 * Slices precomputed paragraph pinyin runs into `[sliceStart, sliceEnd)` without
 * re-running pinyin disambiguation on fragments (so multi-character polyphonic words
 * keep their exact paragraph-level pronunciation even across highlight boundaries!).
 */
export function slicePinyinRuns(
  runs: readonly PinyinCharRun[],
  sliceStart: number,
  sliceEnd: number,
): PinyinCharRun[] {
  if (runs.length === 0 || sliceEnd <= sliceStart) return [];

  // Binary search for the first run whose `end > sliceStart`.
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid].end <= sliceStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const out: PinyinCharRun[] = [];
  for (let i = lo; i < runs.length; i += 1) {
    const run = runs[i];
    if (run.start >= sliceEnd) break;
    const start = Math.max(sliceStart, run.start);
    const end = Math.min(sliceEnd, run.end);
    if (end <= start) continue;
    if (start === run.start && end === run.end) {
      out.push(run);
    } else {
      out.push({
        text: run.text.slice(start - run.start, end - run.start),
        start,
        end,
        pinyin: run.pinyin,
      });
    }
  }
  return out;
}
