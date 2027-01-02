'use strict';

/**
 * Plip Reference Third-Party Source Plugin: Study Companion
 *
 * - Zero Plip internal imports, zero network calls, zero DOM access.
 * - Pure CommonJS executed inside Agoric SES `Compartment` with frozen primordials.
 * - Demonstrates `declarative-ui`, `knowledge-source`, and `dictionary-lookup`.
 */

const LEXICON = Object.freeze({
  microkernel: Object.freeze({
    term: 'microkernel',
    phonetic: '/ˌmaɪkroʊˈkɜːrnəl/',
    partOfSpeech: 'noun',
    zhLabel: '微内核架构',
    roots: [
      ['micro-', 'Greek mikros (small)', '最小化核心职责'],
      ['kernel', 'Old English cyrnel (seed/core)', '仅保留调度、隔离与最小原语'],
    ],
    definition:
      'A software architecture pattern that keeps only minimal core mechanisms (isolation, scheduling, IPC/slots) in the kernel while delegating domain features to replaceable plugins.',
    zhDefinition:
      '将宿主收缩为最小稳定原语（生命周期、权限边界、插槽与通信），把可变业务与扩展下沉为可插拔模块的架构范式。',
    example:
      'Plip follows a microkernel core where the reader kernel stays stable while plugins supply external sources and study cards.',
    quiz: Object.freeze({
      question: '微内核架构的核心设计原则是什么？',
      options: [
        '内核只保留最小稳定原语与安全边界，将可扩展功能下沉为插件',
        '将所有业务插件直接合并进单一不可拆分的单体文件',
        '允许第三方插件绕过宿主直接操作底层数据库与网络',
      ],
      answerIndex: 0,
      explanation:
        '微内核通过最小化内核攻击面并统一扩展协议，在保证宿主稳定与安全的同时支持生态独立演进。',
    }),
  }),
  rag: Object.freeze({
    term: 'RAG',
    phonetic: '/ræɡ/',
    partOfSpeech: 'noun',
    zhLabel: '检索增强生成',
    roots: [
      ['Retrieval', '拉丁语 re- + trouver (找回)', '先从可信语料检索证据片段'],
      ['Augmented', '拉丁语 augere (增强)', '将证据注入上下文以约束回答'],
      ['Generation', '拉丁语 generare (生成)', '基于证据生成可溯源结论'],
    ],
    definition:
      'Retrieval-Augmented Generation: a technique that retrieves grounded passages from an external or local knowledge base before generating an answer, improving factual accuracy and citation traceability.',
    zhDefinition:
      '检索增强生成：在模型生成前先检索书籍原文或笔记证据，并将证据与出处注入上下文以降低幻觉、支持精确引文跳转。',
    example:
      'Hybrid BM25 and dense vector retrieval strengthens RAG recall on both exact terms and paraphrased ideas.',
    quiz: Object.freeze({
      question: '在阅读场景中引入 RAG 最主要的收益是什么？',
      options: [
        '让回答锚定原文证据并支持可验证的引用溯源',
        '完全取消上下文窗口长度限制',
        '绕过用户隐私边界上传私密书籍',
      ],
      answerIndex: 0,
      explanation:
        'RAG 通过先检索再生成，使 AI 结论基于真实文本片段，既减少编造也便于核对原文。',
    }),
  }),
  ocap: Object.freeze({
    term: 'OCap',
    phonetic: '/ˈoʊkæp/',
    partOfSpeech: 'noun',
    zhLabel: '对象能力安全模型',
    roots: [
      ['Object', '拉丁语 objectum', '封装状态与行为的不可伪造引用'],
      ['Capability', '拉丁语 capabilis', '同时代表对象引用与最小访问权限'],
    ],
    definition:
      'Object-Capability security model: code can only exercise authority explicitly granted to it as object references (endowments), eliminating ambient authority such as unrestricted globals.',
    zhDefinition:
      '对象能力（Object-Capability）安全模型：消除隐式全局权限，代码只能通过宿主显式注入的受限能力对象（如 SES Compartment endowments）执行操作。',
    example:
      'Agoric SES lockdown combined with a Compartment enforces OCap discipline for untrusted JavaScript plugins.',
    quiz: Object.freeze({
      question: '对象能力（OCap）模型如何降低第三方插件风险？',
      options: [
        '移除隐式全局权限，仅通过显式注入的最小能力句柄授权',
        '依赖插件开发者自觉不调用全局 fetch 与 eval',
        '只检查文件名后缀而不限制运行时能力',
      ],
      answerIndex: 0,
      explanation:
        'OCap 与最小权限原则结合，通过冻结内置原型和按需注入受限宿主 RPC，从机制上阻断越权访问。',
    }),
  }),
  epistemology: Object.freeze({
    term: 'epistemology',
    phonetic: '/ɪˌpɪstəˈmɒlədʒi/',
    partOfSpeech: 'noun',
    zhLabel: '认识论',
    roots: [
      ['episteme', 'Greek ἐπιστήμη (knowledge)', '系统化、可辩护的知识'],
      ['-logy', 'Greek -λογία (study of)', '关于……的学问与方法论'],
    ],
    definition:
      'The branch of philosophy investigating the nature, origin, scope, and justification of human knowledge—how we distinguish justified belief from opinion.',
    zhDefinition:
      '哲学中研究知识本质、来源、边界与正当性辩护的分支：追问“我们如何知道某件事是真的，以及证据是否充分”。',
    example:
      'Critical reading is applied epistemology: always inspect a claim’s premises, evidence, and counterexamples.',
    quiz: Object.freeze({
      question: '将认识论视角用于精读时，最核心的习惯是？',
      options: [
        '区分作者主张、支撑证据、隐含前提与适用边界',
        '逐字背诵结论而跳过论证过程',
        '只阅读与自己既有观点完全一致的章节',
      ],
      answerIndex: 0,
      explanation:
        '精读中的认识论检视要求追溯论据来源与推理链条，从而评估结论的可靠程度。',
    }),
  }),
  metacognition: Object.freeze({
    term: 'metacognition',
    phonetic: '/ˌmɛtəkɒɡˈnɪʃən/',
    partOfSpeech: 'noun',
    zhLabel: '元认知',
    roots: [
      ['meta-', 'Greek μετά (beyond/about)', '超越表层的自我监控'],
      ['cognition', 'Latin cognoscere (to know)', '感知、记忆、理解与推理过程'],
    ],
    definition:
      'Awareness and regulation of one’s own thinking and learning processes—monitoring whether you truly understand a passage or merely feel familiar with it.',
    zhDefinition:
      '对自身认知与学习过程的觉察与调控，例如主动检验自己是否真正理解概念而非产生“读过即懂”的熟练错觉。',
    example:
      'Closing the book to summarize a chapter from memory is a high-leverage metacognition check.',
    quiz: Object.freeze({
      question: '以下哪项做法最能体现阅读中的元认知监控？',
      options: [
        '合上书用自己的话复述要点，并标记卡壳之处回查原文',
        '反复用荧光笔把整页文字全部涂亮',
        '一字不停地快速翻完所有章节不做停顿',
      ],
      answerIndex: 0,
      explanation:
        '检索练习能立刻暴露理解盲区，是打破“流畅性错觉”的有效元认知策略。',
    }),
  }),
  heuristic: Object.freeze({
    term: 'heuristic',
    phonetic: '/hjʊəˈrɪstɪk/',
    partOfSpeech: 'noun / adjective',
    zhLabel: '启发式方法',
    roots: [
      ['heuriskein', 'Greek εὑρίσκειν (to discover)', '探索、发现与试错求解'],
      ['-ic', 'Greek -ikos (pertaining to)', '具有……特征的策略或规则'],
    ],
    definition:
      'A practical, experience-based rule of thumb or discovery strategy that yields fast, good-enough solutions when exhaustive analysis is impractical.',
    zhDefinition:
      '面向复杂问题的经验性探索策略：不保证全局最优，但在有限时间与信息下能快速逼近可用解。',
    example:
      'Scanning chapter headings and summary questions first is a reliable heuristic for mapping unfamiliar nonfiction.',
    quiz: Object.freeze({
      question: '启发式策略（heuristic）与严格算法的主要区别是什么？',
      options: [
        '启发式追求高效可行的近似解，不保证在所有输入下绝对最优',
        '启发式只能由计算机执行而不能用于人类阅读',
        '启发式总是比穷举搜索消耗更多时间',
      ],
      answerIndex: 0,
      explanation:
        '启发式用可控的精度折中换取显著的效率提升，适合探索与初筛阶段。',
    }),
  }),
});

const LEXICON_ALIASES = Object.freeze({
  'retrieval-augmented generation': 'rag',
  'retrieval augmented generation': 'rag',
  'object-capability': 'ocap',
  'object capability': 'ocap',
  'object capabilities': 'ocap',
  'micro-kernel': 'microkernel',
  '微内核': 'microkernel',
  '检索增强生成': 'rag',
  '对象能力': 'ocap',
  '认识论': 'epistemology',
  '元认知': 'metacognition',
  '启发式': 'heuristic',
});

const PREFIX_ROOTS = Object.freeze([
  ['micro', 'small / 微小'],
  ['macro', 'large / 宏观'],
  ['meta', 'beyond or self-referential / 超越、元'],
  ['epi', 'upon or over / 在……之上'],
  ['anti', 'against or opposite / 反、对抗'],
  ['inter', 'between or among / 之间、交互'],
  ['trans', 'across or beyond / 跨越、转换'],
  ['sub', 'under or beneath / 下、次级'],
  ['pre', 'before / 预先、之前'],
  ['post', 'after / 之后'],
  ['auto', 'self / 自动、自身'],
  ['poly', 'many / 多'],
  ['mono', 'single / 单一'],
  ['syn', 'together / 共同、综合'],
  ['re', 'again or back / 再次、回'],
  ['un', 'not or reverse / 否定'],
]);

const SUFFIX_ROOTS = Object.freeze([
  ['logy', 'study or discourse of / ……学、理论'],
  ['graphy', 'writing or representation / 书写、描述'],
  ['metry', 'measurement / 测量'],
  ['tion', 'process or state (noun) / 过程或状态'],
  ['sion', 'process or state (noun) / 过程或状态'],
  ['ment', 'result or means (noun) / 结果或手段'],
  ['ness', 'quality or state (noun) / 性质、状态'],
  ['able', 'capable of (adj) / 可……的'],
  ['ible', 'capable of (adj) / 可……的'],
  ['ism', 'doctrine or system / 主义、体系'],
  ['ist', 'practitioner or believer / 从事者、派别'],
  ['ity', 'state or condition / 性质、程度'],
  ['ics', 'field of knowledge / 学科'],
]);

const KNOWLEDGE_BASE = Object.freeze([
  Object.freeze({
    id: 'kb-active-recall',
    title: '主动回忆（Active Recall）与提取练习',
    content:
      '相比被动重读与划线，合上书主动提取核心论点与反例能显著提升长期记忆保持率。建议每读完一个小节，用 3 句话不看原文复述「主张—证据—边界」。',
    kind: 'summary',
    bookTitle: 'Study Companion Notes',
    chapterTitle: '阅读方法论 · 记忆巩固',
    keywords: ['active recall', 'study', '主动回忆', '复习', '记忆', '卡片', '自测', '提取'],
    baseScore: 0.86,
  }),
  Object.freeze({
    id: 'kb-feynman',
    title: '费曼学习法四步检验循环',
    content:
      '1) 选定概念并写出最简定义；2) 假装向初学者讲清楚其因果机制；3) 标出卡壳或不得不照搬术语之处，回到原文补齐；4) 用类比与对比表压缩成可复用的概念卡片。',
    kind: 'note',
    bookTitle: 'Study Companion Notes',
    chapterTitle: '阅读方法论 · 深度理解',
    keywords: ['feynman', 'study', '费曼', '概念', '卡片', '精读', '理解', '复述'],
    baseScore: 0.84,
  }),
  Object.freeze({
    id: 'kb-microkernel',
    title: '微内核插件边界：Host Kernel vs Sandboxed Source',
    content:
      '微内核阅读器将书库、存储、隐私策略与渲染原语留在宿主；第三方 Source 插件在 Agoric SES Compartment 中运行，通过受控 RPC 与 Zod 校验的声明式 UI 协议与宿主交互。',
    kind: 'glossary',
    bookTitle: 'Software Architecture Notes',
    chapterTitle: '微内核与沙箱隔离',
    keywords: ['microkernel', '微内核', 'plugin', '插件', 'sandbox', '沙箱', '架构', 'ses'],
    baseScore: 0.92,
  }),
  Object.freeze({
    id: 'kb-rag',
    title: 'RAG 证据溯源检查清单',
    content:
      '评估检索增强生成（RAG）结果时应核对三点：1) 召回片段是否覆盖精确术语与语义同义表达；2) 生成结论是否严格受限于引用证据；3) 私密书架内容是否被硬隔离不外流。',
    kind: 'highlight',
    bookTitle: 'AI Systems Notes',
    chapterTitle: '检索增强与评估基准',
    keywords: ['rag', '检索', '向量', '引用', '证据', '知识库', 'ai', 'retrieval'],
    baseScore: 0.91,
  }),
  Object.freeze({
    id: 'kb-ocap',
    title: '对象能力（OCap）与 SES Lockdown 原理',
    content:
      'SES lockdown() 冻结 Object.prototype 等 ECMAScript 内置原型以阻断原型链污染，再由 Compartment 仅向插件注入显式白名单能力（endowments），从根源消除隐式全局权限。',
    kind: 'glossary',
    bookTitle: 'Secure JavaScript Notes',
    chapterTitle: '对象能力与隔离层',
    keywords: ['ocap', 'ses', 'compartment', 'lockdown', '安全', '隔离', '权限', 'capability'],
    baseScore: 0.91,
  }),
  Object.freeze({
    id: 'kb-epistemology',
    title: '认识论精读三问（主张 / 证据 / 边界）',
    content:
      '面对高密度非虚构文本，可依次追问：作者的核心主张是什么？支撑它的经验证据或推理前提是什么？在什么反例或前提变化下该结论会失效？',
    kind: 'note',
    bookTitle: 'Critical Reading Notes',
    chapterTitle: '认识论与批判性阅读',
    keywords: ['epistemology', '认识论', '精读', '批判', '前提', '证据', '思考', 'socratic'],
    baseScore: 0.89,
  }),
  Object.freeze({
    id: 'kb-etymology',
    title: '词根词缀拆解法（Morpheme Decomposition）',
    content:
      '遇到陌生学术词时，优先拆解希腊/拉丁前缀（如 micro-/meta-/epi-/inter-）与后缀（如 -logy/-ism/-ity），将抽象术语还原为具象语义构件，并与易混淆近义词建表对比。',
    kind: 'glossary',
    bookTitle: 'Vocabulary & Etymology Notes',
    chapterTitle: '词根词缀与语义网络',
    keywords: ['词根', '词缀', 'etymology', 'morpheme', '单词', '词汇', 'dictionary', 'lookup'],
    baseScore: 0.88,
  }),
  Object.freeze({
    id: 'kb-metacognition',
    title: '元认知监控：打破“熟悉感错觉”',
    content:
      '流畅读懂并不等于掌握。通过自测题（quiz_card）和概念对比表（comparison_table）主动制造“合意困难”，能及时发现盲区并提升迁移能力。',
    kind: 'summary',
    bookTitle: 'Study Companion Notes',
    chapterTitle: '认知科学与学习策略',
    keywords: ['metacognition', '元认知', '自测', '对比', '学习', 'quiz', 'heuristic', '启发式'],
    baseScore: 0.85,
  }),
]);

function truncateText(text, maxLen) {
  const str = typeof text === 'string' ? text.trim() : '';
  if (str.length <= maxLen) return str;
  return str.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

function findLexiconEntry(rawText) {
  if (typeof rawText !== 'string') return null;
  const cleaned = rawText.trim().toLowerCase();
  if (!cleaned) return null;

  if (Object.prototype.hasOwnProperty.call(LEXICON, cleaned)) {
    return LEXICON[cleaned];
  }
  if (Object.prototype.hasOwnProperty.call(LEXICON_ALIASES, cleaned)) {
    return LEXICON[LEXICON_ALIASES[cleaned]];
  }

  for (const alias of Object.keys(LEXICON_ALIASES)) {
    if (cleaned.includes(alias)) {
      return LEXICON[LEXICON_ALIASES[alias]];
    }
  }
  for (const key of Object.keys(LEXICON)) {
    const pattern = new RegExp('\\b' + key + '\\b', 'i');
    if (pattern.test(cleaned)) {
      return LEXICON[key];
    }
  }
  return null;
}

function analyzeMorphemes(word) {
  const lower = word.toLowerCase().replace(/[^a-z-]/g, '');
  const parts = [];
  let matchedPrefix = null;
  let matchedSuffix = null;

  for (let i = 0; i < PREFIX_ROOTS.length; i += 1) {
    const [prefix, meaning] = PREFIX_ROOTS[i];
    if (lower.startsWith(prefix) && lower.length > prefix.length + 2) {
      matchedPrefix = [prefix + '-', meaning];
      break;
    }
  }
  for (let i = 0; i < SUFFIX_ROOTS.length; i += 1) {
    const [suffix, meaning] = SUFFIX_ROOTS[i];
    if (lower.endsWith(suffix) && lower.length > suffix.length + 2) {
      matchedSuffix = ['-' + suffix, meaning];
      break;
    }
  }

  if (matchedPrefix) parts.push(matchedPrefix);
  const stemStart = matchedPrefix ? matchedPrefix[0].length - 1 : 0;
  const stemEnd = matchedSuffix ? lower.length - (matchedSuffix[0].length - 1) : lower.length;
  const stem = lower.slice(stemStart, Math.max(stemStart, stemEnd));
  if (stem && (matchedPrefix || matchedSuffix)) {
    parts.push([stem, '核心词干（结合上下文语境定位本义）']);
  }
  if (matchedSuffix) parts.push(matchedSuffix);
  return parts;
}

function normalizeSurfaceLabel(surface) {
  if (surface === 'reader-selection') return '划词研读';
  if (surface === 'library-panel') return '书库卡片';
  return 'Agent 卡片';
}

function buildKnownConceptCard(entry, req) {
  const surfaceLabel = normalizeSurfaceLabel(req.surface);
  const subtitleParts = [entry.zhLabel, entry.phonetic];
  if (req.bookTitle) subtitleParts.push(truncateText(req.bookTitle, 60));

  const copySummary = [
    `${entry.term} (${entry.zhLabel}) ${entry.phonetic}`,
    entry.zhDefinition,
    `Example: ${entry.example}`,
  ].join('\n');

  const followUpPrompt = truncateText(
    `请结合当前阅读上下文，对比「${entry.term}（${entry.zhLabel}）」与相邻概念的适用边界，并给出一个具体反例。`,
    400,
  );

  return {
    title: `${entry.term} · ${entry.zhLabel}`,
    spec: {
      version: 1,
      root: {
        type: 'card',
        title: `${entry.term} · ${entry.zhLabel}`,
        subtitle: truncateText(subtitleParts.join(' · '), 180),
        badge: '离线概念卡',
        tone: 'accent',
        children: [
          {
            type: 'stack',
            direction: 'horizontal',
            gap: 'sm',
            children: [
              { type: 'badge', label: surfaceLabel, tone: 'neutral' },
              { type: 'badge', label: 'Zero-Network SES', tone: 'success' },
            ],
          },
          {
            type: 'text',
            variant: 'body',
            content: `${entry.zhDefinition}\n\n${entry.definition}`,
          },
          {
            type: 'comparison_table',
            caption: '词根 / 构词与语义拆解',
            headers: ['构件', '词源 / 含义', '研读要点'],
            rows: entry.roots.map((row) => [row[0], row[1], row[2]]),
          },
          {
            type: 'quiz_card',
            question: entry.quiz.question,
            options: entry.quiz.options.slice(),
            answerIndex: entry.quiz.answerIndex,
            explanation: entry.quiz.explanation,
          },
          {
            type: 'action_bar',
            buttons: [
              {
                label: '复制概念要点',
                variant: 'secondary',
                action: { type: 'copy_text', text: copySummary },
              },
              {
                label: '继续追问边界',
                variant: 'primary',
                action: { type: 'send_prompt', prompt: followUpPrompt },
              },
            ],
          },
        ],
      },
    },
  };
}

function buildGenericStudyCard(focusText, req) {
  const snippet = truncateText(focusText || '当前阅读片段', 120);
  const surfaceLabel = normalizeSurfaceLabel(req.surface);
  const morphemes = analyzeMorphemes(snippet.split(/\s+/)[0] || '');
  const contextLine = [req.bookTitle, req.chapterTitle].filter(Boolean).join(' · ');

  const rows = morphemes.length > 0
    ? morphemes.map((part) => [part[0], part[1], '结合原文语境核对词义'])
    : [
        ['核心主张', '作者试图证明的关键判断', '用一句话压缩成可反驳命题'],
        ['支撑证据', '案例、数据或逻辑推导', '检查是否省略隐含前提'],
        ['适用边界', '结论成立或失效的条件', '构造一个反例测试理解深度'],
      ];

  const copySummary = `研读卡片：${snippet}\n思考三步：1) 提炼主张 2) 核对证据 3) 寻找边界与反例`;
  const followUpPrompt = truncateText(
    `请围绕「${snippet}」展开苏格拉底式三问，并给出一张易混淆概念对比表。`,
    400,
  );

  return {
    title: `研读卡片 · ${truncateText(snippet, 48)}`,
    spec: {
      version: 1,
      root: {
        type: 'card',
        title: `研读卡片 · ${truncateText(snippet, 48)}`,
        subtitle: contextLine ? truncateText(contextLine, 180) : '离线结构化研读助手',
        badge: '离线精读卡',
        tone: 'accent',
        children: [
          {
            type: 'stack',
            direction: 'horizontal',
            gap: 'sm',
            children: [
              { type: 'badge', label: surfaceLabel, tone: 'neutral' },
              { type: 'badge', label: '主动回忆', tone: 'success' },
            ],
          },
          {
            type: 'text',
            variant: 'quote',
            content: snippet,
          },
          {
            type: 'comparison_table',
            caption: morphemes.length > 0 ? '离线词根拆解' : '三维度精读框架',
            headers: morphemes.length > 0 ? ['词素', '常见含义', '应用建议'] : ['维度', '关注点', '自检动作'],
            rows,
          },
          {
            type: 'quiz_card',
            question: `检验理解：面对「${truncateText(snippet, 40)}」，哪种复盘方式最有效？`,
            options: [
              '不看原文复述核心命题，并补充一条反例或边界条件',
              '只重复朗读三遍而不做任何归纳',
              '跳过论据只记住标题词汇',
            ],
            answerIndex: 0,
            explanation: '主动回忆与边界测试能立即暴露理解漏洞，形成可迁移的知识结构。',
          },
          {
            type: 'action_bar',
            buttons: [
              {
                label: '复制研读提纲',
                variant: 'secondary',
                action: { type: 'copy_text', text: copySummary },
              },
              {
                label: '发起精读追问',
                variant: 'primary',
                action: { type: 'send_prompt', prompt: followUpPrompt },
              },
            ],
          },
        ],
      },
    },
  };
}

/**
 * Capability: `declarative-ui`
 * Returns a validated `PlipUiSpec` (version 1) tailored to the selected text or query.
 */
async function renderCard(request) {
  const req = request && typeof request === 'object' ? request : {};
  const focusText =
    (typeof req.text === 'string' && req.text.trim())
    || (typeof req.query === 'string' && req.query.trim())
    || '';

  const entry = findLexiconEntry(focusText)
    || findLexiconEntry(typeof req.query === 'string' ? req.query : '');

  if (entry) {
    return buildKnownConceptCard(entry, req);
  }
  return buildGenericStudyCard(focusText, req);
}

/**
 * Capability: `knowledge-source`
 * Searches offline study-method tips & concept flashcards matching `request.query`.
 */
async function searchKnowledge(request) {
  const req = request && typeof request === 'object' ? request : {};
  const query = typeof req.query === 'string' ? req.query.trim() : '';
  if (!query) {
    return { items: [] };
  }

  const rawLimit = typeof req.limit === 'number' && Number.isFinite(req.limit)
    ? Math.floor(req.limit)
    : 5;
  const limit = Math.max(1, Math.min(20, rawLimit));

  const lowerQuery = query.toLowerCase();
  const tokens = lowerQuery
    .split(/[\s,.;:!?/\\()[\]{}"'，。！？；：、]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const bookFilter = typeof req.bookTitle === 'string' ? req.bookTitle.trim().toLowerCase() : '';

  const scored = [];
  for (let i = 0; i < KNOWLEDGE_BASE.length; i += 1) {
    const doc = KNOWLEDGE_BASE[i];
    const haystack = `${doc.title} ${doc.content} ${doc.chapterTitle} ${doc.keywords.join(' ')}`.toLowerCase();
    let hits = 0;

    if (haystack.includes(lowerQuery)) {
      hits += 3;
    }
    for (let k = 0; k < doc.keywords.length; k += 1) {
      const kw = doc.keywords[k].toLowerCase();
      if (lowerQuery.includes(kw) || kw.includes(lowerQuery)) {
        hits += 2;
      }
    }
    for (let t = 0; t < tokens.length; t += 1) {
      if (haystack.includes(tokens[t])) {
        hits += 1;
      }
    }

    if (hits > 0) {
      const bookBoost = bookFilter && doc.bookTitle.toLowerCase().includes(bookFilter) ? 0.05 : 0;
      const score = Math.min(0.95, Number((Math.min(0.88, 0.52 + hits * 0.09) + bookBoost).toFixed(2)));
      scored.push({
        title: doc.title,
        content: doc.content,
        kind: doc.kind,
        bookTitle: doc.bookTitle,
        chapterTitle: doc.chapterTitle,
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  if (scored.length > 0) {
    return { items: scored.slice(0, limit) };
  }

  // Helpful fallback for unmatched queries so offline study tips remain discoverable.
  const fallback = KNOWLEDGE_BASE.slice(0, Math.min(2, limit)).map((doc) => ({
    title: doc.title,
    content: doc.content,
    kind: doc.kind,
    bookTitle: doc.bookTitle,
    chapterTitle: doc.chapterTitle,
    score: 0.35,
  }));
  return { items: fallback };
}

/**
 * Capability: `dictionary-lookup`
 * Looks up sample study terms or returns a clean offline morpheme breakdown fallback.
 */
async function lookupWord(request) {
  const rawTerm = typeof request === 'string'
    ? request
    : request && typeof request === 'object'
      ? (typeof request.term === 'string' ? request.term : typeof request.word === 'string' ? request.word : '')
      : '';
  const term = rawTerm.trim();
  if (!term) {
    return {
      meanings: [
        {
          partOfSpeech: 'note',
          definitions: [
            {
              definition: 'Provide a non-empty term to look up in Study Companion Offline Lexicon.',
            },
          ],
        },
      ],
      attribution: 'Study Companion Offline Lexicon (Example)',
    };
  }

  const entry = findLexiconEntry(term);
  if (entry) {
    const rootNote = entry.roots.map((r) => `${r[0]} (${r[1]})`).join(' + ');
    return {
      phonetic: entry.phonetic,
      meanings: [
        {
          partOfSpeech: entry.partOfSpeech,
          definitions: [
            {
              definition: `${entry.zhLabel}：${entry.zhDefinition}`,
              example: entry.example,
            },
            {
              definition: `${entry.definition} [Etymology: ${rootNote}]`,
            },
          ],
        },
      ],
      attribution: 'Study Companion Offline Lexicon (Example)',
    };
  }

  const morphemes = analyzeMorphemes(term);
  if (morphemes.length > 0) {
    const breakdown = morphemes.map((part) => `${part[0]} (${part[1]})`).join(' + ');
    return {
      meanings: [
        {
          partOfSpeech: 'morphology',
          definitions: [
            {
              definition: `Offline root breakdown for "${term}": ${breakdown}.`,
              example: `Combine the morpheme clues with the surrounding sentence to infer "${term}".`,
            },
          ],
        },
      ],
      attribution: 'Study Companion Offline Lexicon (Example)',
    };
  }

  return {
    meanings: [
      {
        partOfSpeech: 'study-note',
        definitions: [
          {
            definition: `"${term}" is not in the bundled sample lexicon (microkernel, rag, ocap, epistemology, metacognition, heuristic). Use active recall and surrounding context to capture its definition.`,
          },
        ],
      },
    ],
    attribution: 'Study Companion Offline Lexicon (Example)',
  };
}

module.exports = {
  renderCard,
  searchKnowledge,
  lookupWord,
  lookup: lookupWord,
};
