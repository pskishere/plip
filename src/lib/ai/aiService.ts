import { formatBookAuthor } from '../i18n/libraryLabels';
import { translate } from '../i18n';
import type { AiChatMessage, AiSettings, BookMeta, ChapterData } from '../../types/book';
import { streamLangChainLcelRagChain } from './langchainStack';
import { createLangChainRetriever } from './ragService';

function extractPlainText(chapter: ChapterData): string {
  return chapter.blocks
    .filter((b): b is Extract<typeof b, { text: string }> => 'text' in b)
    .map((b) => b.text)
    .join('\n');
}

/**
 * Streams an AI response powered by a real LangChain LCEL RAG Chain
 * (PlipSqliteRetriever -> ChatPromptTemplate -> ChatOpenAI -> StringOutputParser).
 */
export async function streamApiAiCompletion(params: {
  settings: AiSettings;
  book: BookMeta;
  currentChapter: ChapterData;
  history: AiChatMessage[];
  userPrompt: string;
  quote?: string;
  signal?: AbortSignal;
  onToken: (delta: string) => void;
}): Promise<string> {
  const { settings, book, currentChapter, history, userPrompt, quote, signal, onToken } = params;

  const chapterExcerpt = extractPlainText(currentChapter).slice(0, 3200);
  const recentTurns = history
    .slice(-4)
    .map((m) => `${m.role === 'user' ? translate("用户") : translate("助手")}：${m.content.slice(0, 260)}`)
    .join('\n');

  const systemGuidance = [
    translate("你是基于 LangChain.js 集成在「Plip」中的资深 AI 伴读助手。"),
    translate("当前阅读书籍：《{title}》（作者：{author}），当前章节：{title3}。", { title: book.title, author: formatBookAuthor(book.author), title3: currentChapter.title }),
    translate("请使用简洁、优雅、有深度的中文回答，结构清晰，善用要点列表，并紧密结合检索到的原著切片与当前章节上下文。"),
    recentTurns ? translate("\n【近期对话上下文】\n{recentTurns}", { recentTurns }) : '',
  ]
    .filter(Boolean)
    .join('\n');

  const fullQuestion = quote
    ? translate("【我在书中选中了这段原文】\n“{quote}”\n\n【我的问题】\n{userPrompt}", { quote, userPrompt })
    : userPrompt;

  const retriever = await createLangChainRetriever({
    bookIds: [book.id],
    topK: 4,
    aiSettings: settings,
    signal,
  });

  return streamLangChainLcelRagChain({
    aiSettings: settings,
    retriever,
    systemGuidance,
    question: fullQuestion,
    extraContext: chapterExcerpt,
    signal,
    onToken,
  });
}
