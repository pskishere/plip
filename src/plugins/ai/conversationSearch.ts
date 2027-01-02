import { z } from 'zod';
import type { AgentConversationRecord } from '../../core/plugins/hostAiSdk';
import type {
  AgentPluginToolHost,
  AgentToolContribution,
  PlipPluginContext,
} from '../../core/plugins/hostSdkCore';
import type { AgentMessage } from '../../types/book';
import { READING_MEMORY_PLUGIN_ID, tokenizeMemoryText } from './readingMemory';

export const CONVERSATION_SEARCH_TOOL_PROVIDER_ID = 'ai.conversation-search-tools';
export const CONVERSATION_SEARCH_PLUGIN_ID = READING_MEMORY_PLUGIN_ID;
export const CONVERSATION_SEARCH_TOOL_NAME = 'search_past_conversations';
export const DEFAULT_CONVERSATION_SEARCH_LIMIT = 5;
export const MAX_CONVERSATION_SEARCH_LIMIT = 8;
export const MAX_CONVERSATION_SNIPPET_LENGTH = 400;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface SearchPastConversationsOptions {
  readonly currentConversationId?: string;
  readonly privateBookIds?: ReadonlySet<string>;
  readonly isPrivateConversation?: (conv: AgentConversationRecord) => boolean;
  readonly limit?: number;
  readonly now?: number;
}

export interface PastConversationHit {
  readonly conversationId: string;
  readonly conversationTitle: string;
  readonly timestamp: number;
  readonly userSnippet: string;
  readonly assistantSnippet: string;
  readonly score: number;
  readonly matchedTerms: ReadonlyArray<string>;
}

export type LoadAgentConversationsFn = () =>
  | Promise<readonly AgentConversationRecord[]>
  | readonly AgentConversationRecord[];

export interface ConversationSearchToolProviderOptions {
  readonly getCurrentConversationId?: () => string | undefined;
  readonly getPrivateBookIds?: () => ReadonlySet<string>;
  readonly isPrivateConversation?: (conv: AgentConversationRecord) => boolean;
  readonly now?: () => number;
}

export interface ConversationSearchToolProvider {
  readonly id: string;
  readonly pluginId: string;
  readonly load: Parameters<PlipPluginContext['registerAgentTools']>[0];
}

interface ConversationExchange {
  readonly userText: string;
  readonly assistantText: string;
  readonly timestamp: number;
}

interface ExtendedConversationHints {
  readonly isPrivate?: boolean;
  readonly bookId?: string;
}

interface ExtendedMessageHints {
  readonly isPrivate?: boolean;
  readonly bookId?: string;
}

interface ExtendedConversationToolHostHints {
  readonly isPrivateContext?: boolean;
  readonly currentConversationId?: string;
  readonly conversationId?: string;
  readonly book?: { readonly id?: string; readonly isPrivate?: boolean };
  readonly books?: ReadonlyArray<{ readonly id: string; readonly isPrivate?: boolean }>;
  readonly privateBookIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function cleanSnippetText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function messageReferencesPrivateBook(
  message: AgentMessage,
  privateBookIds: ReadonlySet<string>,
): boolean {
  const extMsg = message as AgentMessage & ExtendedMessageHints;
  if (extMsg.isPrivate === true) return true;
  if (extMsg.bookId && privateBookIds.has(extMsg.bookId)) return true;

  if (Array.isArray(message.citations)) {
    for (const citation of message.citations) {
      if (citation?.bookId && privateBookIds.has(citation.bookId)) {
        return true;
      }
    }
  }
  return false;
}

function conversationReferencesPrivateContent(
  conv: AgentConversationRecord,
  privateBookIds: ReadonlySet<string>,
  isPrivateConversation?: (conv: AgentConversationRecord) => boolean,
): boolean {
  const extConv = conv as AgentConversationRecord & ExtendedConversationHints;
  if (extConv.isPrivate === true) return true;
  if (extConv.bookId && privateBookIds.has(extConv.bookId)) return true;

  if (isPrivateConversation) {
    try {
      if (isPrivateConversation(conv) === true) return true;
    } catch {
      // Fail closed on privacy predicate error.
      return true;
    }
  }

  if (Array.isArray(conv.messages)) {
    for (const message of conv.messages) {
      if (!message) continue;
      if (messageReferencesPrivateBook(message, privateBookIds)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Group consecutive `(user, assistant)` turns inside a conversation into searchable exchanges.
 */
function groupConversationExchanges(
  conv: AgentConversationRecord,
): ConversationExchange[] {
  const messages = Array.isArray(conv.messages) ? conv.messages : [];
  if (messages.length === 0) return [];

  const exchanges: ConversationExchange[] = [];
  let userParts: string[] = [];
  let assistantParts: string[] = [];
  let latestTimestamp = 0;

  const flush = (): void => {
    const userText = cleanSnippetText(userParts.join('\n'));
    const assistantText = cleanSnippetText(assistantParts.join('\n'));
    if (userText || assistantText) {
      exchanges.push({
        userText,
        assistantText,
        timestamp: latestTimestamp || conv.updatedAt || conv.createdAt || 0,
      });
    }
    userParts = [];
    assistantParts = [];
    latestTimestamp = 0;
  };

  for (const msg of messages) {
    if (!msg || typeof msg.content !== 'string') continue;
    const text = cleanSnippetText(msg.content);
    if (!text) continue;
    const ts =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
        ? msg.createdAt
        : 0;

    if (msg.role === 'user') {
      if (assistantParts.length > 0) {
        flush();
      }
      userParts.push(text);
      if (ts > latestTimestamp) latestTimestamp = ts;
    } else if (msg.role === 'assistant') {
      assistantParts.push(text);
      if (ts > latestTimestamp) latestTimestamp = ts;
    }
  }

  flush();
  return exchanges;
}

/**
 * Extract a concise `<= maxChars` snippet centered around the strongest lexical match.
 */
export function extractConversationSnippet(
  text: string,
  query: string,
  matchedTerms: ReadonlyArray<string>,
  maxChars = MAX_CONVERSATION_SNIPPET_LENGTH,
): string {
  const cleaned = cleanSnippetText(text);
  if (!cleaned) return '';
  const limit = Math.max(16, Math.floor(maxChars));
  if (cleaned.length <= limit) return cleaned;

  const lower = cleaned.toLowerCase();
  const queryLower = query.trim().toLowerCase();
  let matchIndex = queryLower.length >= 2 ? lower.indexOf(queryLower) : -1;

  if (matchIndex < 0 && matchedTerms.length > 0) {
    const orderedTerms = [...matchedTerms].sort((a, b) => b.length - a.length);
    for (const term of orderedTerms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx >= 0) {
        matchIndex = idx;
        break;
      }
    }
  }

  if (matchIndex < 0) {
    return `${cleaned.slice(0, limit - 1).trimEnd()}…`;
  }

  const leadContext = Math.floor(limit * 0.3);
  if (matchIndex <= leadContext) {
    return `${cleaned.slice(0, limit - 1).trimEnd()}…`;
  }

  const tailWindow = limit - 1;
  if (cleaned.length - matchIndex <= limit - leadContext) {
    const start = Math.max(0, cleaned.length - tailWindow);
    if (start === 0) {
      return cleaned.slice(0, limit);
    }
    return `…${cleaned.slice(start).trimStart()}`.slice(0, limit);
  }

  const innerWidth = limit - 2;
  const start = Math.max(0, matchIndex - leadContext);
  const end = Math.min(cleaned.length, start + innerWidth);
  const core = cleaned.slice(start, end).trim();
  const snippet = `${start > 0 ? '…' : ''}${core}${end < cleaned.length ? '…' : ''}`;
  return snippet.length <= limit ? snippet : `${snippet.slice(0, limit - 1)}…`;
}

/**
 * Search past reading chat exchanges on demand (MemGPT division of labor:
 * Reading Memory stores distilled facts/preferences, while past conversations
 * remain searchable on demand without bloating every prompt).
 *
 * Strictly excludes `currentConversationId` and ANY conversation or message
 * referencing a private book ID or marked private.
 */
export function searchPastConversations(
  conversations: readonly AgentConversationRecord[],
  query: string,
  options?: SearchPastConversationsOptions,
): PastConversationHit[] {
  if (!Array.isArray(conversations) || conversations.length === 0) return [];

  const rawLimit = options?.limit ?? DEFAULT_CONVERSATION_SEARCH_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_CONVERSATION_SEARCH_LIMIT, Math.max(0, Math.floor(rawLimit)))
    : DEFAULT_CONVERSATION_SEARCH_LIMIT;
  if (limit === 0) return [];

  const { normalized, tokens } = tokenizeMemoryText(query ?? '');
  if (!normalized || tokens.length === 0) return [];

  const currentConversationId = options?.currentConversationId?.trim() || undefined;
  const privateBookIds = options?.privateBookIds ?? new Set<string>();
  const isPrivateConversation = options?.isPrivateConversation;
  const now =
    typeof options?.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();

  const hits: PastConversationHit[] = [];

  for (const conv of conversations) {
    if (!conv || typeof conv.id !== 'string' || !conv.id) continue;
    if (currentConversationId && conv.id === currentConversationId) continue;
    if (conversationReferencesPrivateContent(conv, privateBookIds, isPrivateConversation)) {
      continue;
    }

    const title = typeof conv.title === 'string' && conv.title.trim() ? conv.title.trim() : '未命名对话';
    const titleLower = title.normalize('NFKC').toLowerCase();
    const exchanges = groupConversationExchanges(conv);

    for (const exchange of exchanges) {
      const userLower = exchange.userText.normalize('NFKC').toLowerCase();
      const assistantLower = exchange.assistantText.normalize('NFKC').toLowerCase();

      let lexicalRaw = 0;
      const matchedTerms: string[] = [];

      for (const token of tokens) {
        const tokenWeight = token.length >= 3 ? 1.35 : 1.0;
        let hit = false;
        if (userLower.includes(token)) {
          lexicalRaw += 2.6 * tokenWeight;
          hit = true;
        }
        if (assistantLower.includes(token)) {
          lexicalRaw += 1.8 * tokenWeight;
          hit = true;
        }
        if (titleLower.includes(token)) {
          lexicalRaw += 1.6 * tokenWeight;
          hit = true;
        }
        if (hit) {
          matchedTerms.push(token);
        }
      }

      let phraseBonus = 0;
      if (normalized.length >= 2) {
        if (userLower.includes(normalized)) phraseBonus += 3.2;
        if (assistantLower.includes(normalized)) phraseBonus += 2.4;
        if (titleLower.includes(normalized)) phraseBonus += 2.2;
      }

      const totalLexical = lexicalRaw + phraseBonus;
      if (totalLexical <= 0) continue;

      const coverage = matchedTerms.length / tokens.length;
      const lexicalScore =
        (totalLexical / (totalLexical + 5.0))
        * (0.55 + 0.45 * Math.max(coverage, phraseBonus > 0 ? 0.5 : 0))
        * 0.88;

      const ageDays = Math.max(0, (now - exchange.timestamp) / MS_PER_DAY);
      const recencyBoost = 0.08 * (1 / (1 + ageDays / 30));
      const score = round3(Math.min(0.99, Math.max(0.01, lexicalScore + recencyBoost)));

      hits.push({
        conversationId: conv.id,
        conversationTitle: title,
        timestamp: exchange.timestamp,
        userSnippet: extractConversationSnippet(
          exchange.userText,
          query,
          matchedTerms,
          MAX_CONVERSATION_SNIPPET_LENGTH,
        ),
        assistantSnippet: extractConversationSnippet(
          exchange.assistantText,
          query,
          matchedTerms,
          MAX_CONVERSATION_SNIPPET_LENGTH,
        ),
        score,
        matchedTerms,
      });
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    return a.conversationId.localeCompare(b.conversationId);
  });

  return hits.slice(0, limit);
}

function isConversationToolHostPrivate<TTool>(host: AgentPluginToolHost<TTool>): boolean {
  const ext = host as AgentPluginToolHost<TTool> & ExtendedConversationToolHostHints;
  if (ext.isPrivateContext === true || ext.book?.isPrivate === true) {
    return true;
  }
  if (host.visibleBooks.length > 0 && host.visibleBooks.every((book) => book.isPrivate === true)) {
    return true;
  }
  const activeBook = host.resolveBook(undefined);
  if (activeBook?.isPrivate === true) {
    return true;
  }
  return false;
}

function collectPrivateBookIds<TTool>(
  host: AgentPluginToolHost<TTool>,
  options?: ConversationSearchToolProviderOptions,
): Set<string> {
  const ids = new Set<string>();
  const ext = host as AgentPluginToolHost<TTool> & ExtendedConversationToolHostHints;

  const fromOptions = options?.getPrivateBookIds?.();
  if (fromOptions) {
    for (const id of fromOptions) {
      if (id) ids.add(id);
    }
  }

  if (ext.privateBookIds) {
    for (const id of ext.privateBookIds) {
      if (id) ids.add(id);
    }
  }

  if (Array.isArray(ext.books)) {
    for (const book of ext.books) {
      if (book?.isPrivate === true && book.id) {
        ids.add(book.id);
      }
    }
  }

  for (const book of host.visibleBooks) {
    if (book?.isPrivate === true && book.id) {
      ids.add(book.id);
    }
  }

  return ids;
}

/**
 * Build the `agent.tools` contribution for `search_past_conversations`.
 * Strictly `public-only` and read-only (`riskLevel: 'read'`, `requiresApproval: false`).
 * Defense-in-depth: immediately returns `{ ok: false, blocked: true }` if invoked in a private host context.
 */
export function createConversationSearchAgentToolContributions<TTool>(
  loadConversations: LoadAgentConversationsFn,
  options?: ConversationSearchToolProviderOptions,
): ReadonlyArray<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>> {
  return [
    {
      name: CONVERSATION_SEARCH_TOOL_NAME,
      label: '检索历史对话',
      privacy: 'public-only',
      riskLevel: 'read',
      requiresApproval: false,
      category: 'memory',
      pluginId: CONVERSATION_SEARCH_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ query, limit }) => {
            if (isConversationToolHostPrivate(host)) {
              return JSON.stringify({
                _summary: '私密阅读上下文不允许检索历史对话',
                ok: false,
                blocked: true,
                reason: 'private_context_blocked',
                hits: [],
                message: 'Past conversation search is disabled in private reading context.',
              });
            }

            const trimmedQuery = query.trim();
            if (!trimmedQuery) {
              return JSON.stringify({
                _summary: '检索词为空',
                ok: false,
                blocked: false,
                reason: 'empty_query',
                hits: [],
              });
            }

            let conversations: readonly AgentConversationRecord[];
            try {
              conversations = await loadConversations();
            } catch {
              return JSON.stringify({
                _summary: '读取历史对话失败',
                ok: false,
                blocked: false,
                reason: 'load_failed',
                hits: [],
              });
            }

            const ext = host as AgentPluginToolHost<TTool> & ExtendedConversationToolHostHints;
            const currentConversationId =
              ext.currentConversationId
              ?? ext.conversationId
              ?? options?.getCurrentConversationId?.();
            const privateBookIds = collectPrivateBookIds(host, options);
            const now = options?.now ? options.now() : Date.now();

            const hits = searchPastConversations(conversations, trimmedQuery, {
              currentConversationId,
              privateBookIds,
              isPrivateConversation: options?.isPrivateConversation,
              limit,
              now,
            });

            return JSON.stringify({
              _summary:
                hits.length > 0
                  ? `在历史对话中找到 ${hits.length} 条相关交流`
                  : '未在历史对话中找到相关交流',
              ok: true,
              blocked: false,
              query: trimmedQuery,
              total: hits.length,
              hits: hits.map((hit) => ({
                conversation_id: hit.conversationId,
                conversation_title: hit.conversationTitle,
                timestamp: hit.timestamp,
                user_snippet: hit.userSnippet,
                assistant_snippet: hit.assistantSnippet,
                score: hit.score,
                matched_terms: hit.matchedTerms,
              })),
            });
          },
          {
            name: CONVERSATION_SEARCH_TOOL_NAME,
            description:
              'Search past public reading conversations on demand to recall specific earlier discussions, questions, or answers. Excludes the current thread and all private-book conversations.',
            schema: z.object({
              query: z
                .string()
                .min(1)
                .max(240)
                .describe('Keywords or question to match against past reading conversations'),
              limit: z
                .number()
                .int()
                .min(1)
                .max(MAX_CONVERSATION_SEARCH_LIMIT)
                .optional()
                .describe('Maximum number of matching past exchanges to return (default 5, max 8)'),
            }),
          },
        ),
    },
  ];
}

/**
 * Microkernel `agent.tools` provider wrapper for `search_past_conversations`.
 */
export function createConversationSearchToolProvider(
  loadConversations: LoadAgentConversationsFn,
  options?: ConversationSearchToolProviderOptions,
): ConversationSearchToolProvider {
  return {
    id: CONVERSATION_SEARCH_TOOL_PROVIDER_ID,
    pluginId: CONVERSATION_SEARCH_PLUGIN_ID,
    load: <TTool>() =>
      createConversationSearchAgentToolContributions<TTool>(loadConversations, options),
  };
}
