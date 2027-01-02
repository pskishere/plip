import { z } from 'zod';
import { isSafePublicHttpsUrl } from './safePublicUrl';

export { isSafePublicHttpsUrl };

/**
 * Plip Declarative Reading UI Catalog (`plip-ui`, v1).
 *
 * Pure data + Zod v4 validation layer (zero React/DOM dependency, zero eval)
 * shared by AI Markdown responses and `@plip-host/sdk` feature plugins.
 */

export const PLIP_UI_SPEC_VERSION = 1 as const;
export const MAX_UI_TREE_DEPTH = 5;
export const MAX_UI_NODE_COUNT = 40;

const MAX_SPEC_JSON_CHARS = 512_000;
const MAX_CITATION_REF_INDEX = 200;
const MAX_COPY_TEXT_LENGTH = 8_000;
const MAX_PROMPT_LENGTH = 1_000;
const MAX_URL_LENGTH = 2_048;
const MAX_SHORT_LABEL_LENGTH = 80;
const MAX_TITLE_LENGTH = 240;
const MAX_TEXT_CONTENT_LENGTH = 4_000;
const MAX_QUOTE_LENGTH = 2_000;
const MAX_QUESTION_LENGTH = 600;
const MAX_OPTION_LENGTH = 300;
const MAX_EXPLANATION_LENGTH = 2_000;
const MAX_TABLE_HEADER_LENGTH = 120;
const MAX_TABLE_CELL_LENGTH = 600;
const MAX_TABLE_COLUMNS = 8;
const MAX_TABLE_ROWS = 30;
const MAX_QUIZ_OPTIONS = 6;
const MAX_ACTION_BAR_BUTTONS = 6;

export type PlipUiTone = 'neutral' | 'accent' | 'success' | 'warning';
export type PlipUiButtonVariant = 'primary' | 'secondary' | 'ghost';

export type PlipUiAction =
  | { type: 'jump_citation'; refIndex: number }
  | { type: 'copy_text'; text: string }
  | { type: 'send_prompt'; prompt: string }
  | { type: 'open_url'; url: string };

export interface PlipUiCardNode {
  type: 'card';
  title?: string;
  subtitle?: string;
  badge?: string;
  tone?: PlipUiTone;
  children: PlipUiNode[];
}

export interface PlipUiStackNode {
  type: 'stack';
  direction?: 'vertical' | 'horizontal';
  gap?: 'sm' | 'md';
  children: PlipUiNode[];
}

export interface PlipUiTextNode {
  type: 'text';
  content: string;
  variant?: 'body' | 'muted' | 'heading' | 'quote';
}

export interface PlipUiBadgeNode {
  type: 'badge';
  label: string;
  tone?: PlipUiTone;
}

export interface PlipUiStatNode {
  type: 'stat';
  label: string;
  value: string;
  hint?: string;
}

export interface PlipUiComparisonTableNode {
  type: 'comparison_table';
  caption?: string;
  headers: string[];
  rows: string[][];
}

export interface PlipUiCitationCardNode {
  type: 'citation_card';
  refIndex: number;
  bookTitle?: string;
  chapterTitle?: string;
  quote: string;
  label?: string;
}

export interface PlipUiQuizCardNode {
  type: 'quiz_card';
  question: string;
  options: string[];
  answerIndex: number;
  explanation?: string;
}

export interface PlipUiActionButton {
  label: string;
  variant?: PlipUiButtonVariant;
  action: PlipUiAction;
}

export interface PlipUiActionBarNode {
  type: 'action_bar';
  buttons: PlipUiActionButton[];
}

export type PlipUiNode =
  | PlipUiCardNode
  | PlipUiStackNode
  | PlipUiTextNode
  | PlipUiBadgeNode
  | PlipUiStatNode
  | PlipUiComparisonTableNode
  | PlipUiCitationCardNode
  | PlipUiQuizCardNode
  | PlipUiActionBarNode;

export interface PlipUiSpec {
  version: typeof PLIP_UI_SPEC_VERSION;
  root: PlipUiNode;
}

export type PlipUiParseFailureReason =
  | 'invalid_json'
  | 'schema_error'
  | 'depth_limit'
  | 'node_limit';

export type PlipUiParseResult =
  | { ok: true; spec: PlipUiSpec }
  | { ok: false; reason: PlipUiParseFailureReason; error: string };

function nonEmptyString(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => value.trim().length > 0, { message: 'Must not be blank' });
}

const toneSchema = z.enum(['neutral', 'accent', 'success', 'warning']);
const buttonVariantSchema = z.enum(['primary', 'secondary', 'ghost']);
const citationRefIndexSchema = z.number().int().min(1).max(MAX_CITATION_REF_INDEX);

const plipUiActionSchema: z.ZodType<PlipUiAction> = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('jump_citation'),
    refIndex: citationRefIndexSchema,
  }),
  z.strictObject({
    type: z.literal('copy_text'),
    text: nonEmptyString(MAX_COPY_TEXT_LENGTH),
  }),
  z.strictObject({
    type: z.literal('send_prompt'),
    prompt: nonEmptyString(MAX_PROMPT_LENGTH),
  }),
  z.strictObject({
    type: z.literal('open_url'),
    url: z
      .string()
      .min(1)
      .max(MAX_URL_LENGTH)
      .refine((value) => isSafePublicHttpsUrl(value), {
        message: 'URL must be a safe public https:// address',
      }),
  }),
]);

const actionButtonSchema = z.strictObject({
  label: nonEmptyString(MAX_SHORT_LABEL_LENGTH),
  variant: buttonVariantSchema.optional(),
  action: plipUiActionSchema,
});

const plipUiNodeSchema: z.ZodType<PlipUiNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('card'),
      title: z.string().max(MAX_TITLE_LENGTH).optional(),
      subtitle: z.string().max(MAX_TITLE_LENGTH).optional(),
      badge: z.string().max(MAX_SHORT_LABEL_LENGTH).optional(),
      tone: toneSchema.optional(),
      children: z.array(plipUiNodeSchema).max(MAX_UI_NODE_COUNT),
    }),
    z.strictObject({
      type: z.literal('stack'),
      direction: z.enum(['vertical', 'horizontal']).optional(),
      gap: z.enum(['sm', 'md']).optional(),
      children: z.array(plipUiNodeSchema).max(MAX_UI_NODE_COUNT),
    }),
    z.strictObject({
      type: z.literal('text'),
      content: nonEmptyString(MAX_TEXT_CONTENT_LENGTH),
      variant: z.enum(['body', 'muted', 'heading', 'quote']).optional(),
    }),
    z.strictObject({
      type: z.literal('badge'),
      label: nonEmptyString(MAX_SHORT_LABEL_LENGTH),
      tone: toneSchema.optional(),
    }),
    z.strictObject({
      type: z.literal('stat'),
      label: nonEmptyString(MAX_TITLE_LENGTH),
      value: nonEmptyString(MAX_TITLE_LENGTH),
      hint: z.string().max(MAX_TITLE_LENGTH).optional(),
    }),
    z.strictObject({
      type: z.literal('comparison_table'),
      caption: z.string().max(MAX_TITLE_LENGTH).optional(),
      headers: z.array(nonEmptyString(MAX_TABLE_HEADER_LENGTH)).min(1).max(MAX_TABLE_COLUMNS),
      rows: z
        .array(z.array(z.string().max(MAX_TABLE_CELL_LENGTH)).max(MAX_TABLE_COLUMNS))
        .max(MAX_TABLE_ROWS),
    }),
    z.strictObject({
      type: z.literal('citation_card'),
      refIndex: citationRefIndexSchema,
      bookTitle: z.string().max(MAX_TITLE_LENGTH).optional(),
      chapterTitle: z.string().max(MAX_TITLE_LENGTH).optional(),
      quote: nonEmptyString(MAX_QUOTE_LENGTH),
      label: z.string().max(MAX_SHORT_LABEL_LENGTH).optional(),
    }),
    z
      .strictObject({
        type: z.literal('quiz_card'),
        question: nonEmptyString(MAX_QUESTION_LENGTH),
        options: z.array(nonEmptyString(MAX_OPTION_LENGTH)).min(2).max(MAX_QUIZ_OPTIONS),
        answerIndex: z.number().int().min(0).max(MAX_QUIZ_OPTIONS - 1),
        explanation: z.string().max(MAX_EXPLANATION_LENGTH).optional(),
      })
      .refine((node) => node.answerIndex < node.options.length, {
        message: 'answerIndex must be within options bounds',
        path: ['answerIndex'],
      }),
    z.strictObject({
      type: z.literal('action_bar'),
      buttons: z.array(actionButtonSchema).min(1).max(MAX_ACTION_BAR_BUTTONS),
    }),
  ]),
);

const plipUiSpecSchema: z.ZodType<PlipUiSpec> = z.strictObject({
  version: z.literal(PLIP_UI_SPEC_VERSION),
  root: plipUiNodeSchema,
});

function inspectTreeLimits(
  root: unknown,
): { ok: true } | { ok: false; reason: 'depth_limit' | 'node_limit'; error: string } {
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { ok: true };
  }

  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 1 }];
  let nodeCount = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_UI_TREE_DEPTH) {
      return {
        ok: false,
        reason: 'depth_limit',
        error: `UI tree exceeds maximum depth of ${MAX_UI_TREE_DEPTH}.`,
      };
    }

    nodeCount += 1;
    if (nodeCount > MAX_UI_NODE_COUNT) {
      return {
        ok: false,
        reason: 'node_limit',
        error: `UI tree exceeds maximum node count of ${MAX_UI_NODE_COUNT}.`,
      };
    }

    if (current.node && typeof current.node === 'object' && !Array.isArray(current.node)) {
      const children = (current.node as { children?: unknown }).children;
      if (Array.isArray(children) && children.length > 0) {
        if (current.depth >= MAX_UI_TREE_DEPTH) {
          return {
            ok: false,
            reason: 'depth_limit',
            error: `UI tree exceeds maximum depth of ${MAX_UI_TREE_DEPTH}.`,
          };
        }
        if (children.length > MAX_UI_NODE_COUNT) {
          return {
            ok: false,
            reason: 'node_limit',
            error: `UI tree exceeds maximum node count of ${MAX_UI_NODE_COUNT}.`,
          };
        }
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push({ node: children[i], depth: current.depth + 1 });
        }
      }
    }
  }

  return { ok: true };
}

function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid declarative UI spec.';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

/**
 * Parses and strictly validates a Plip declarative UI specification from either
 * a JSON string or an already-parsed unknown value.
 */
export function parsePlipUiSpec(input: string | unknown): PlipUiParseResult {
  let raw: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: false, reason: 'invalid_json', error: 'Empty UI spec JSON.' };
    }
    if (trimmed.length > MAX_SPEC_JSON_CHARS) {
      return {
        ok: false,
        reason: 'node_limit',
        error: `UI spec exceeds maximum JSON length (${MAX_SPEC_JSON_CHARS} chars).`,
      };
    }
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid_json',
        error: err instanceof Error ? err.message : 'Invalid JSON.',
      };
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'schema_error',
      error: 'UI spec must be a JSON object.',
    };
  }

  const candidate = raw as { version?: unknown; root?: unknown };
  if (candidate.version !== PLIP_UI_SPEC_VERSION) {
    return {
      ok: false,
      reason: 'schema_error',
      error: `Unsupported UI spec version: expected ${PLIP_UI_SPEC_VERSION}.`,
    };
  }

  const limitResult = inspectTreeLimits(candidate.root);
  if (!limitResult.ok) {
    return limitResult;
  }

  const parsed = plipUiSpecSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'schema_error',
      error: formatZodError(parsed.error),
    };
  }

  return { ok: true, spec: parsed.data };
}

const MAX_DECLARATIVE_CARD_TITLE_LEN = 120;

function sanitizeCardTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_DECLARATIVE_CARD_TITLE_LEN) return cleaned;
  return Array.from(cleaned).slice(0, MAX_DECLARATIVE_CARD_TITLE_LEN).join('').trim() || undefined;
}

/**
 * Host-boundary validator for sandboxed `'declarative-ui'` plugin responses.
 * Strictly validates `raw.spec` through `parsePlipUiSpec` (Zod v4 schema + depth/node
 * limits + public HTTPS URL checks) and throws `'invalid_response'` on any violation.
 */
export function normalizeDeclarativeCardResult(raw: unknown): {
  title?: string;
  spec: PlipUiSpec;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_response');
  }
  const obj = raw as Record<string, unknown>;
  const parsed = parsePlipUiSpec(obj.spec);
  if (!parsed.ok) {
    throw new Error('invalid_response');
  }
  const title = sanitizeCardTitle(obj.title);
  return {
    ...(title ? { title } : {}),
    spec: parsed.spec,
  };
}
