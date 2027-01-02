import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { CountedMessage } from '../../lib/i18n';
import {
  isBuiltinLocale,
  isValidLocaleTag,
  type BuiltinLocale,
} from '../../lib/i18n/languages';
import type { PluginEnabledPredicate, ReaderThemeContribution } from './hostSlots';
import { createPluginContext, type PlipPluginContext } from './pluginContext';
import { isSafePluginSvgMarkup } from './pluginRegistry';
import {
  isResourcePluginManifest,
  isSafeRelativeEntry,
  validatePluginManifest,
  type SourcePluginManifest,
} from './sourceProtocol';

/**
 * Script-free declarative resource `.plipx` pack support (`kind: 'resource'`).
 *
 * Validates and activates zero-JS reader themes (`theme.json`), host interface
 * language packs (`locale.json`), and AI reading prompt templates (`prompts.json`)
 * using strict Zod v4 schemas and CSS/SVG sanitization without importing any plugin module.
 */

export const MAX_RESOURCE_PACK_FILES = 128;
export const MAX_RESOURCE_PACK_UNPACKED_BYTES = 16 * 1024 * 1024;
export const MAX_RESOURCE_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_RESOURCE_ICON_BYTES = 64 * 1024;
export const MAX_RESOURCE_THEMES = 8;
export const MAX_RESOURCE_LOCALE_MESSAGES = 5_000;
export const MAX_RESOURCE_PROMPT_TEMPLATES = 50;

const MAX_CSS_COLOR_LENGTH = 96;
const MAX_ID_LENGTH = 64;
const MAX_LABEL_LENGTH = 120;
const MAX_THEME_LABEL_LENGTH = 80;
const MAX_LOCALE_LABEL_LENGTH = 80;
const MAX_LOCALE_KEY_LENGTH = 512;
const MAX_LOCALE_VALUE_LENGTH = 4_000;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_PROMPT_DESCRIPTION_LENGTH = 400;
const MAX_PROMPT_BODY_LENGTH = 4_000;
const MAX_PROMPT_TAGS = 12;
const MAX_PROMPT_TAG_LENGTH = 40;

const SAFE_RESOURCE_ITEM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ALLOWED_RESOURCE_FILE_EXT_RE = /\.(?:json|svg|png|webp)$/i;
const BUILTIN_LOCALE_LOWER_SET = new Set(['zh-cn', 'zh-tw', 'en', 'ja']);
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// eslint-disable-next-line no-control-regex
const FORBIDDEN_SINGLE_LINE_CTRL_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_MULTILINE_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const FORBIDDEN_PLAIN_TEXT_ACTIVE_RE =
  /<\/?\s*(?:script|iframe|object|embed|foreignobject)\b|javascript:|vbscript:/i;

const FORBIDDEN_CSS_COLOR_RE =
  // eslint-disable-next-line no-control-regex
  /url\s*\(|expression\s*\(|javascript:|vbscript:|@import|\/\*|[\u0000-\u001f\u007f;{}<>\\"'`]/i;

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const HOST_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_FUNC_RE = /^rgba?\(\s*([^()]+?)\s*\)$/i;
const HSL_FUNC_RE = /^hsla?\(\s*([^()]+?)\s*\)$/i;
const OKLCH_FUNC_RE = /^oklch\(\s*([^()]+?)\s*\)$/i;
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const PERCENT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)%$/;
const ANGLE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

interface ParsedRgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

function parseFiniteNumber(raw: string): number | null {
  if (!NUMBER_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parsePercentFraction(raw: string): number | null {
  if (!PERCENT_RE.test(raw)) return null;
  const n = Number(raw.slice(0, -1));
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return n / 100;
}

function parseAlphaToken(raw: string): number | null {
  if (PERCENT_RE.test(raw)) {
    return parsePercentFraction(raw);
  }
  const n = parseFiniteNumber(raw);
  if (n === null || n < 0 || n > 1) return null;
  return n;
}

function parseHueDegrees(raw: string): number | null {
  const match = ANGLE_RE.exec(raw);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const unit = (match[2] ?? 'deg').toLowerCase();
  let deg: number;
  if (unit === 'deg') deg = num;
  else if (unit === 'rad') deg = (num * 180) / Math.PI;
  else if (unit === 'grad') deg = num * 0.9;
  else if (unit === 'turn') deg = num * 360;
  else return null;
  return ((deg % 360) + 360) % 360;
}

function splitModernColorArgs(body: string): { parts: string[]; alpha?: string } | null {
  const slashParts = body.split('/');
  if (slashParts.length > 2) return null;
  const channels = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  if (slashParts.length === 2) {
    const alpha = slashParts[1]!.trim();
    if (!alpha || /\s/.test(alpha)) return null;
    return { parts: channels, alpha };
  }
  return { parts: channels };
}

function parseHexToRgba(trimmed: string): ParsedRgba | null {
  if (!SAFE_HEX_COLOR_RE.test(trimmed)) return null;
  const hex = trimmed.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0]! + hex[0]!, 16);
    const g = parseInt(hex[1]! + hex[1]!, 16);
    const b = parseInt(hex[2]! + hex[2]!, 16);
    const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
    return { r, g, b, a };
  }
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function parseRgbToRgba(body: string): ParsedRgba | null {
  let channels: string[];
  let alphaToken: string | undefined;

  if (body.includes(',')) {
    if (body.includes('/')) return null;
    const parts = body.split(',').map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    if (parts.some((p) => !p)) return null;
    channels = parts.slice(0, 3);
    alphaToken = parts[3];
  } else {
    const modern = splitModernColorArgs(body);
    if (!modern) return null;
    channels = modern.parts;
    alphaToken = modern.alpha;
  }

  const allPercent = channels.every((c) => PERCENT_RE.test(c));
  const allNumeric = channels.every((c) => NUMBER_RE.test(c));
  if (!allPercent && !allNumeric) return null;

  const rgb: number[] = [];
  for (const ch of channels) {
    if (allPercent) {
      const frac = parsePercentFraction(ch);
      if (frac === null) return null;
      rgb.push(Math.round(frac * 255));
    } else {
      const val = parseFiniteNumber(ch);
      if (val === null || val < 0 || val > 255) return null;
      rgb.push(Math.round(val));
    }
  }

  const a = alphaToken !== undefined ? parseAlphaToken(alphaToken) : 1;
  if (a === null) return null;
  return { r: rgb[0]!, g: rgb[1]!, b: rgb[2]!, a };
}

function hslToRgb(hDeg: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hDeg / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hDeg < 60) [r1, g1, b1] = [c, x, 0];
  else if (hDeg < 120) [r1, g1, b1] = [x, c, 0];
  else if (hDeg < 180) [r1, g1, b1] = [0, c, x];
  else if (hDeg < 240) [r1, g1, b1] = [0, x, c];
  else if (hDeg < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [
    Math.round(Math.min(1, Math.max(0, r1 + m)) * 255),
    Math.round(Math.min(1, Math.max(0, g1 + m)) * 255),
    Math.round(Math.min(1, Math.max(0, b1 + m)) * 255),
  ];
}

function parseHslToRgba(body: string): ParsedRgba | null {
  let channels: string[];
  let alphaToken: string | undefined;

  if (body.includes(',')) {
    if (body.includes('/')) return null;
    const parts = body.split(',').map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    if (parts.some((p) => !p)) return null;
    channels = parts.slice(0, 3);
    alphaToken = parts[3];
  } else {
    const modern = splitModernColorArgs(body);
    if (!modern) return null;
    channels = modern.parts;
    alphaToken = modern.alpha;
  }

  const h = parseHueDegrees(channels[0]!);
  const s = parsePercentFraction(channels[1]!);
  const l = parsePercentFraction(channels[2]!);
  if (h === null || s === null || l === null) return null;
  const a = alphaToken !== undefined ? parseAlphaToken(alphaToken) : 1;
  if (a === null) return null;
  const [r, g, b] = hslToRgb(h, s, l);
  return { r, g, b, a };
}

function linearToSrgbByte(linear: number): number {
  const clamped = Math.min(1, Math.max(0, linear));
  const encoded = clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
}

function oklchToRgb(L: number, C: number, hDeg: number): [number, number, number] {
  const hRad = (hDeg * Math.PI) / 180;
  const okA = C * Math.cos(hRad);
  const okB = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * okA + 0.2158037573 * okB;
  const m_ = L - 0.1055613458 * okA - 0.0638541728 * okB;
  const s_ = L - 0.0894841775 * okA - 1.291485548 * okB;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgbByte(rLin), linearToSrgbByte(gLin), linearToSrgbByte(bLin)];
}

function parseOklchToRgba(body: string): ParsedRgba | null {
  if (body.includes(',')) return null;
  const modern = splitModernColorArgs(body);
  if (!modern) return null;

  const [rawL, rawC, rawH] = modern.parts;
  let L: number | null;
  if (PERCENT_RE.test(rawL!)) {
    L = parsePercentFraction(rawL!);
  } else {
    const n = parseFiniteNumber(rawL!);
    L = n !== null && n >= 0 && n <= 1 ? n : null;
  }
  if (L === null) return null;

  let C: number | null;
  if (PERCENT_RE.test(rawC!)) {
    const frac = parsePercentFraction(rawC!);
    C = frac !== null ? frac * 0.4 : null;
  } else {
    const n = parseFiniteNumber(rawC!);
    C = n !== null && n >= 0 && n <= 0.5 ? n : null;
  }
  if (C === null) return null;

  const h = parseHueDegrees(rawH!);
  if (h === null) return null;

  const a = modern.alpha !== undefined ? parseAlphaToken(modern.alpha) : 1;
  if (a === null) return null;

  const [r, g, b] = oklchToRgb(L, C, h);
  return { r, g, b, a };
}

function parseSafeCssColorToRgba(value: string): ParsedRgba | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CSS_COLOR_LENGTH) return null;
  if (FORBIDDEN_CSS_COLOR_RE.test(trimmed)) return null;

  if (trimmed.startsWith('#')) {
    return parseHexToRgba(trimmed);
  }
  const rgbMatch = RGB_FUNC_RE.exec(trimmed);
  if (rgbMatch) {
    return parseRgbToRgba(rgbMatch[1]!);
  }
  const hslMatch = HSL_FUNC_RE.exec(trimmed);
  if (hslMatch) {
    return parseHslToRgba(hslMatch[1]!);
  }
  const oklchMatch = OKLCH_FUNC_RE.exec(trimmed);
  if (oklchMatch) {
    return parseOklchToRgba(oklchMatch[1]!);
  }
  return null;
}

/**
 * Strictly validates that a CSS color token uses only allowlisted color formats
 * (`#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `oklch()`)
 * and contains zero CSS injection vectors (`url(`, `expression(`, `javascript:`, `;`, `{`, `}`, `@import`, `<`, `>`).
 */
export function isSafeCssColor(value: string): boolean {
  return parseSafeCssColorToRgba(value) !== null;
}

function toHexByte(channel: number): string {
  return Math.min(255, Math.max(0, Math.round(channel)))
    .toString(16)
    .padStart(2, '0');
}

function formatHostAlpha(alpha: number): string {
  const clamped = Math.min(1, Math.max(0, alpha));
  if (clamped <= 0.0005) return '0';
  if (clamped >= 0.9995) return '1';
  return clamped.toFixed(3).replace(/0+$/, '');
}

/**
 * Normalize any validated CSS color (including `#rgba`, `hsl()`, `hsla()`, `oklch()`,
 * and modern CSS Color 4 space syntax) into a canonical hex or `rgba()` token accepted
 * by `hostSlots.registerReaderTheme`.
 */
function toHostThemeColorToken(color: string): string {
  const trimmed = color.trim();
  if (HOST_HEX_COLOR_RE.test(trimmed)) {
    return trimmed;
  }
  const parsed = parseSafeCssColorToRgba(trimmed);
  if (!parsed) {
    throw new Error(`Unsafe CSS color token: ${color}`);
  }
  if (parsed.a >= 0.9995) {
    return `#${toHexByte(parsed.r)}${toHexByte(parsed.g)}${toHexByte(parsed.b)}`;
  }
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${formatHostAlpha(parsed.a)})`;
}

// ============================================================================
// 1. Theme Pack Schema (`theme.json`)
// ============================================================================

function plainSingleLineString(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((val) => val.trim().length > 0, { message: 'Must not be blank' })
    .refine((val) => !FORBIDDEN_SINGLE_LINE_CTRL_RE.test(val), {
      message: 'Must be plain single-line text without control characters',
    })
    .refine((val) => !FORBIDDEN_PLAIN_TEXT_ACTIVE_RE.test(val), {
      message: 'Must be plain text without active markup',
    });
}

function plainMultilineString(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((val) => val.trim().length > 0, { message: 'Must not be blank' })
    .refine((val) => !FORBIDDEN_MULTILINE_CTRL_RE.test(val), {
      message: 'Must not contain control characters',
    })
    .refine((val) => !FORBIDDEN_PLAIN_TEXT_ACTIVE_RE.test(val), {
      message: 'Must be plain text without active markup',
    });
}

const resourceItemIdSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .refine((val) => SAFE_RESOURCE_ITEM_ID_RE.test(val), {
    message: 'Invalid identifier format',
  });

const safeCssColorSchema = z
  .string()
  .min(4)
  .max(MAX_CSS_COLOR_LENGTH)
  .refine((val) => isSafeCssColor(val), {
    message: 'Invalid or unsafe CSS color value',
  });

export interface ResourceThemeDefinition {
  readonly id: string;
  readonly label: string;
  readonly appearance: 'light' | 'dark';
  readonly background: string;
  readonly surface?: string;
  readonly text: string;
  readonly mutedText?: string;
  readonly accent?: string;
  readonly selectionBg?: string;
}

export interface ResourceThemePack {
  readonly themes: ReadonlyArray<ResourceThemeDefinition>;
}

const resourceThemeDefinitionSchema: z.ZodType<ResourceThemeDefinition> = z.strictObject({
  id: resourceItemIdSchema,
  label: plainSingleLineString(MAX_THEME_LABEL_LENGTH),
  appearance: z.enum(['light', 'dark']),
  background: safeCssColorSchema,
  surface: safeCssColorSchema.optional(),
  text: safeCssColorSchema,
  mutedText: safeCssColorSchema.optional(),
  accent: safeCssColorSchema.optional(),
  selectionBg: safeCssColorSchema.optional(),
});

export const resourceThemePackSchema: z.ZodType<ResourceThemePack> = z
  .strictObject({
    themes: z.array(resourceThemeDefinitionSchema).min(1).max(MAX_RESOURCE_THEMES),
  })
  .refine(
    (pack) => new Set(pack.themes.map((item) => item.id)).size === pack.themes.length,
    { message: 'Theme IDs within a pack must be unique', path: ['themes'] },
  );

// ============================================================================
// 2. Language Pack Schema (`locale.json`)
// ============================================================================

export interface ResourceLanguagePack {
  readonly locale: string;
  readonly label: string;
  readonly fallbackLocale?: BuiltinLocale;
  readonly messages: Readonly<Record<string, string | CountedMessage>>;
}

const localeMessageValueSchema = z.union([
  z
    .string()
    .max(MAX_LOCALE_VALUE_LENGTH)
    .refine((val) => !FORBIDDEN_MULTILINE_CTRL_RE.test(val), {
      message: 'Message must not contain control characters',
    }),
  z.tuple([
    z
      .string()
      .min(1)
      .max(MAX_LOCALE_PARAM_LENGTH)
      .refine((val) => /^[A-Za-z0-9_]+$/.test(val), {
        message: 'Plural parameter name must be alphanumeric',
      }),
    z
      .string()
      .max(MAX_LOCALE_VALUE_LENGTH)
      .refine((val) => !FORBIDDEN_MULTILINE_CTRL_RE.test(val), {
        message: 'Singular message must not contain control characters',
      }),
    z
      .string()
      .max(MAX_LOCALE_VALUE_LENGTH)
      .refine((val) => !FORBIDDEN_MULTILINE_CTRL_RE.test(val), {
        message: 'Plural message must not contain control characters',
      }),
  ]),
]);

function hasNoForbiddenOwnKeys(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) return false;
  }
  return true;
}

export const resourceLanguagePackSchema: z.ZodType<ResourceLanguagePack> = z.strictObject({
  locale: z
    .string()
    .min(2)
    .max(32)
    .refine((val) => isValidLocaleTag(val), { message: 'Invalid BCP-47 locale tag' })
    .refine(
      (val) => !isBuiltinLocale(val.trim()) && !BUILTIN_LOCALE_LOWER_SET.has(val.trim().toLowerCase()),
      { message: 'Built-in locales (zh-CN, zh-TW, en, ja) cannot be overridden' },
    ),
  label: plainSingleLineString(MAX_LOCALE_LABEL_LENGTH),
  fallbackLocale: z.enum(['zh-CN', 'zh-TW', 'en', 'ja']).optional(),
  messages: z
    .unknown()
    .refine(hasNoForbiddenOwnKeys, { message: 'Forbidden message key' })
    .pipe(
      z
        .record(
          z
            .string()
            .min(1)
            .max(MAX_LOCALE_KEY_LENGTH)
            .refine((key) => !FORBIDDEN_RECORD_KEYS.has(key), {
              message: 'Forbidden message key',
            }),
          localeMessageValueSchema,
        )
        .refine((record) => Object.keys(record).length <= MAX_RESOURCE_LOCALE_MESSAGES, {
          message: `Language pack exceeds maximum of ${MAX_RESOURCE_LOCALE_MESSAGES} entries`,
        }),
    ),
});

// ============================================================================
// 3. Prompt Template Pack Schema (`prompts.json`)
// ============================================================================

export type PromptTemplateSurface = 'reader' | 'agent' | 'selection';

export interface ResourcePromptTemplate {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly prompt: string;
  readonly surface?: PromptTemplateSurface;
  readonly tags?: ReadonlyArray<string>;
}

export interface ResourcePromptTemplatePack {
  readonly templates: ReadonlyArray<ResourcePromptTemplate>;
}

const resourcePromptTemplateSchema: z.ZodType<ResourcePromptTemplate> = z.strictObject({
  id: resourceItemIdSchema,
  label: plainSingleLineString(MAX_LABEL_LENGTH),
  description: plainMultilineString(MAX_PROMPT_DESCRIPTION_LENGTH).optional(),
  prompt: plainMultilineString(MAX_PROMPT_BODY_LENGTH),
  surface: z.enum(['reader', 'agent', 'selection']).optional(),
  tags: z
    .array(plainSingleLineString(MAX_PROMPT_TAG_LENGTH))
    .max(MAX_PROMPT_TAGS)
    .optional(),
});

export const resourcePromptTemplatePackSchema: z.ZodType<ResourcePromptTemplatePack> = z
  .strictObject({
    templates: z
      .array(resourcePromptTemplateSchema)
      .min(1)
      .max(MAX_RESOURCE_PROMPT_TEMPLATES),
  })
  .refine(
    (pack) => new Set(pack.templates.map((item) => item.id)).size === pack.templates.length,
    { message: 'Prompt template IDs within a pack must be unique', path: ['templates'] },
  );

function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid resource pack schema.';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

function parseJsonOrValue<T>(
  input: string | unknown,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; error: string } {
  let raw: unknown = input;
  if (typeof input === 'string') {
    if (input.length > MAX_RESOURCE_JSON_BYTES) {
      return { ok: false, error: 'Resource JSON exceeds maximum size limit.' };
    }
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid JSON.',
      };
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: formatZodError(parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

export function parseResourceThemePack(
  input: string | unknown,
): { ok: true; data: ResourceThemePack } | { ok: false; error: string } {
  return parseJsonOrValue(input, resourceThemePackSchema);
}

export function parseResourceLanguagePack(
  input: string | unknown,
): { ok: true; data: ResourceLanguagePack } | { ok: false; error: string } {
  return parseJsonOrValue(input, resourceLanguagePackSchema);
}

export function parseResourcePromptTemplatePack(
  input: string | unknown,
): { ok: true; data: ResourcePromptTemplatePack } | { ok: false; error: string } {
  return parseJsonOrValue(input, resourcePromptTemplatePackSchema);
}

// ============================================================================
// 4. Prompt Template Slot Registry (mirrors `hostSlots.ts` pattern)
// ============================================================================

const EMPTY_PROMPT_LIST: ReadonlyArray<never> = Object.freeze([]);

function useStableArray<T>(next: ReadonlyArray<T>): ReadonlyArray<T> {
  const ref = useRef<ReadonlyArray<T>>(EMPTY_PROMPT_LIST);
  if (next.length === 0) {
    ref.current = EMPTY_PROMPT_LIST;
    return EMPTY_PROMPT_LIST;
  }
  const prev = ref.current;
  if (prev.length === next.length && prev.every((item, index) => item === next[index])) {
    return prev;
  }
  ref.current = next;
  return next;
}

function compareOrdered(a: { order: number; id: string }, b: { order: number; id: string }): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface PromptTemplateContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string;
  readonly description?: string;
  readonly prompt: string;
  readonly surface: PromptTemplateSurface;
  readonly tags?: ReadonlyArray<string>;
  readonly order: number;
}

export interface ResolvePromptTemplatesOptions {
  readonly surface?: PromptTemplateSurface;
  readonly isPluginEnabled?: PluginEnabledPredicate;
}

const promptTemplateItems = new Map<string, PromptTemplateContribution>();
const promptTemplateListeners = new Set<() => void>();

function notifyPromptTemplateListeners(): void {
  for (const listener of promptTemplateListeners) listener();
}

export function registerPromptTemplate(contribution: PromptTemplateContribution): () => void {
  if (!contribution.id) throw new Error('PromptTemplate is missing an id');
  if (!contribution.pluginId) {
    throw new Error(`PromptTemplate (${contribution.id}) is missing a pluginId`);
  }
  const stored: PromptTemplateContribution = Object.freeze({
    ...contribution,
    ...(contribution.tags ? { tags: Object.freeze([...contribution.tags]) } : {}),
  });
  promptTemplateItems.set(stored.id, stored);
  notifyPromptTemplateListeners();
  return () => {
    if (promptTemplateItems.get(stored.id) === stored) {
      promptTemplateItems.delete(stored.id);
      notifyPromptTemplateListeners();
    }
  };
}

export function resolvePromptTemplates(
  optionsOrPredicate?: ResolvePromptTemplatesOptions | PluginEnabledPredicate | PromptTemplateSurface,
  isPluginEnabledArg?: PluginEnabledPredicate,
): ReadonlyArray<PromptTemplateContribution> {
  let surface: PromptTemplateSurface | undefined;
  let isPluginEnabled: PluginEnabledPredicate | undefined = isPluginEnabledArg;

  if (typeof optionsOrPredicate === 'function') {
    isPluginEnabled = optionsOrPredicate;
  } else if (typeof optionsOrPredicate === 'string') {
    surface = optionsOrPredicate;
  } else if (optionsOrPredicate && typeof optionsOrPredicate === 'object') {
    surface = optionsOrPredicate.surface;
    isPluginEnabled = optionsOrPredicate.isPluginEnabled ?? isPluginEnabledArg;
  }

  return [...promptTemplateItems.values()]
    .filter((item) => {
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if (surface && item.surface !== surface) return false;
      return true;
    })
    .sort(compareOrdered);
}

export function usePromptTemplates(
  optionsOrPredicate?: ResolvePromptTemplatesOptions | PluginEnabledPredicate | PromptTemplateSurface,
  isPluginEnabledArg?: PluginEnabledPredicate,
): ReadonlyArray<PromptTemplateContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((v) => v + 1);
    promptTemplateListeners.add(listener);
    return () => {
      promptTemplateListeners.delete(listener);
    };
  }, []);
  return useStableArray(resolvePromptTemplates(optionsOrPredicate, isPluginEnabledArg));
}

// ============================================================================
// 5. Pack File Hygiene Validator & Activator
// ============================================================================

function isReservedResourcePackPath(relPath: string): boolean {
  return relPath.split('/').some((seg) => {
    const lower = seg.toLowerCase();
    return lower === '.plip-trust.json' || lower === '.prev' || lower.startsWith('.plip-');
  });
}

/**
 * Strict archive allowlist for `kind: 'resource'` `.plipx` packs:
 * ONLY `manifest.json`, `.json` files, and static image icons (`.svg`, `.png`, `.webp`)
 * are permitted. Any JS/TS/WASM/HTML/CSS/shell/native binary is forbidden.
 */
export function isAllowedResourcePackFilePath(relPath: string): boolean {
  return isSafeRelativeEntry(relPath)
    && !isReservedResourcePackPath(relPath)
    && ALLOWED_RESOURCE_FILE_EXT_RE.test(relPath);
}

function byteLengthOf(content: string | Uint8Array): number {
  return typeof content === 'string' ? utf8Encoder.encode(content).byteLength : content.byteLength;
}

function decodeTextStrict(content: string | Uint8Array): string | null {
  if (typeof content === 'string') return content;
  try {
    return utf8Decoder.decode(content);
  } catch {
    return null;
  }
}

export type ResourcePackValidationResult =
  | {
      readonly ok: true;
      readonly manifest: SourcePluginManifest;
      readonly themes: ReadonlyArray<ResourceThemeDefinition>;
      readonly locale?: ResourceLanguagePack;
      readonly prompts: ReadonlyArray<ResourcePromptTemplate>;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly path?: string;
      readonly details?: string;
    };

export function validateResourcePackFiles(
  files: Readonly<Record<string, string | Uint8Array>>,
): ResourcePackValidationResult {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    return { ok: false, error: 'invalid_resource_pack', details: 'Files map must be an object' };
  }

  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_RESOURCE_PACK_FILES) {
    return {
      ok: false,
      error: 'invalid_plugin_archive_entries',
      details: `Expected 1..${MAX_RESOURCE_PACK_FILES} files`,
    };
  }

  const seenLower = new Set<string>();
  let totalBytes = 0;

  for (const [relPath, content] of entries) {
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      return {
        ok: false,
        error: 'invalid_resource_file',
        path: relPath,
        details: 'File content must be string or Uint8Array',
      };
    }
    if (!isSafeRelativeEntry(relPath) || isReservedResourcePackPath(relPath)) {
      return { ok: false, error: 'invalid_plugin_path', path: relPath };
    }
    const lowerPath = relPath.toLowerCase();
    if (seenLower.has(lowerPath)) {
      return { ok: false, error: 'duplicate_plugin_path', path: relPath };
    }
    seenLower.add(lowerPath);

    if (!isAllowedResourcePackFilePath(relPath)) {
      return {
        ok: false,
        error: 'resource_pack_forbidden_file',
        path: relPath,
        details: `Executable or unsupported file "${relPath}" is forbidden in a resource pack`,
      };
    }

    totalBytes += byteLengthOf(content);
    if (totalBytes > MAX_RESOURCE_PACK_UNPACKED_BYTES) {
      return { ok: false, error: 'plugin_archive_too_large', path: relPath };
    }
  }

  const manifestRawContent = Object.hasOwn(files, 'manifest.json') ? files['manifest.json'] : undefined;
  if (manifestRawContent === undefined) {
    return { ok: false, error: 'missing_plugin_manifest', path: 'manifest.json' };
  }
  const manifestText = decodeTextStrict(manifestRawContent);
  if (manifestText === null || byteLengthOf(manifestRawContent) > 256 * 1024) {
    return { ok: false, error: 'invalid_plugin_manifest', path: 'manifest.json' };
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestText);
  } catch (err) {
    return {
      ok: false,
      error: 'invalid_plugin_manifest',
      path: 'manifest.json',
      details: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }

  const validatedManifest = validatePluginManifest(manifestJson);
  if (!validatedManifest.ok) {
    return { ok: false, error: validatedManifest.error, path: 'manifest.json' };
  }
  const manifest = validatedManifest.manifest;
  if (manifest.kind !== 'resource' || !isResourcePluginManifest(manifest)) {
    return {
      ok: false,
      error: 'not_resource_pack',
      path: 'manifest.json',
      details: 'Manifest kind must be "resource"',
    };
  }

  // Validate declared icon & every SVG file in the archive for script/XSS payloads.
  if (manifest.icon !== undefined) {
    if (!Object.hasOwn(files, manifest.icon)) {
      return { ok: false, error: 'missing_plugin_icon', path: manifest.icon };
    }
    const iconContent = files[manifest.icon]!;
    const iconSize = byteLengthOf(iconContent);
    if (iconSize === 0 || iconSize > MAX_RESOURCE_ICON_BYTES) {
      return { ok: false, error: 'invalid_icon', path: manifest.icon };
    }
    if (manifest.icon.toLowerCase().endsWith('.svg')) {
      const svgText = decodeTextStrict(iconContent);
      if (svgText === null || !isSafePluginSvgMarkup(svgText)) {
        return {
          ok: false,
          error: 'invalid_icon',
          path: manifest.icon,
          details: 'SVG icon contains forbidden active markup',
        };
      }
    }
  }

  for (const [relPath, content] of entries) {
    if (!relPath.toLowerCase().endsWith('.svg')) continue;
    if (relPath === manifest.icon) continue;
    const svgSize = byteLengthOf(content);
    const svgText = decodeTextStrict(content);
    if (svgSize === 0 || svgSize > MAX_RESOURCE_ICON_BYTES || svgText === null || !isSafePluginSvgMarkup(svgText)) {
      return {
        ok: false,
        error: 'invalid_icon',
        path: relPath,
        details: 'SVG file contains forbidden active markup',
      };
    }
  }

  const parsedResourcePaths = new Set<string>(['manifest.json']);
  let themes: ReadonlyArray<ResourceThemeDefinition> = [];
  let locale: ResourceLanguagePack | undefined;
  let prompts: ReadonlyArray<ResourcePromptTemplate> = [];

  if (manifest.resources?.theme) {
    const themePath = manifest.resources.theme;
    if (!Object.hasOwn(files, themePath)) {
      return { ok: false, error: 'missing_resource_file', path: themePath };
    }
    const themeContent = files[themePath]!;
    if (byteLengthOf(themeContent) > MAX_RESOURCE_JSON_BYTES) {
      return { ok: false, error: 'invalid_theme_pack', path: themePath };
    }
    const themeText = decodeTextStrict(themeContent);
    if (themeText === null) {
      return { ok: false, error: 'invalid_theme_pack', path: themePath };
    }
    const parsed = parseResourceThemePack(themeText);
    if (!parsed.ok) {
      return { ok: false, error: 'invalid_theme_pack', path: themePath, details: parsed.error };
    }
    themes = parsed.data.themes;
    parsedResourcePaths.add(themePath);
  }

  if (manifest.resources?.locale) {
    const localePath = manifest.resources.locale;
    if (!Object.hasOwn(files, localePath)) {
      return { ok: false, error: 'missing_resource_file', path: localePath };
    }
    const localeContent = files[localePath]!;
    if (byteLengthOf(localeContent) > MAX_RESOURCE_JSON_BYTES) {
      return { ok: false, error: 'invalid_locale_pack', path: localePath };
    }
    const localeText = decodeTextStrict(localeContent);
    if (localeText === null) {
      return { ok: false, error: 'invalid_locale_pack', path: localePath };
    }
    const parsed = parseResourceLanguagePack(localeText);
    if (!parsed.ok) {
      return { ok: false, error: 'invalid_locale_pack', path: localePath, details: parsed.error };
    }
    locale = parsed.data;
    parsedResourcePaths.add(localePath);
  }

  if (manifest.resources?.prompts) {
    const promptsPath = manifest.resources.prompts;
    if (!Object.hasOwn(files, promptsPath)) {
      return { ok: false, error: 'missing_resource_file', path: promptsPath };
    }
    const promptsContent = files[promptsPath]!;
    if (byteLengthOf(promptsContent) > MAX_RESOURCE_JSON_BYTES) {
      return { ok: false, error: 'invalid_prompts_pack', path: promptsPath };
    }
    const promptsText = decodeTextStrict(promptsContent);
    if (promptsText === null) {
      return { ok: false, error: 'invalid_prompts_pack', path: promptsPath };
    }
    const parsed = parseResourcePromptTemplatePack(promptsText);
    if (!parsed.ok) {
      return { ok: false, error: 'invalid_prompts_pack', path: promptsPath, details: parsed.error };
    }
    prompts = parsed.data.templates;
    parsedResourcePaths.add(promptsPath);
  }

  // Ensure any auxiliary `.json` files in the archive are also valid UTF-8 JSON.
  for (const [relPath, content] of entries) {
    if (!relPath.toLowerCase().endsWith('.json') || parsedResourcePaths.has(relPath)) {
      continue;
    }
    if (byteLengthOf(content) > MAX_RESOURCE_JSON_BYTES) {
      return { ok: false, error: 'invalid_resource_json', path: relPath };
    }
    const text = decodeTextStrict(content);
    if (text === null) {
      return { ok: false, error: 'invalid_resource_json', path: relPath };
    }
    try {
      JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        error: 'invalid_resource_json',
        path: relPath,
        details: err instanceof Error ? err.message : 'Invalid JSON',
      };
    }
  }

  return {
    ok: true,
    manifest,
    themes,
    ...(locale ? { locale } : {}),
    prompts,
  };
}

export interface ActivateResourcePackOptions {
  readonly ctx?: PlipPluginContext;
  readonly orderOffset?: number;
}

export interface ActivatedResourceLocale {
  readonly locale: string;
  readonly label: string;
  readonly fallbackLocale: BuiltinLocale;
  readonly messageCount: number;
}

export interface ActivatedResourcePack {
  readonly pluginId: string;
  readonly manifest: SourcePluginManifest;
  readonly themes: ReadonlyArray<ReaderThemeContribution>;
  readonly locales: ReadonlyArray<ActivatedResourceLocale>;
  readonly prompts: ReadonlyArray<PromptTemplateContribution>;
  readonly dispose: () => void;
}

function scopeContributionId(pluginId: string, itemId: string): string {
  return itemId.startsWith(`${pluginId}:`) ? itemId : `${pluginId}:${itemId}`;
}

export function activateResourcePack(
  files: Readonly<Record<string, string | Uint8Array>>,
  options?: ActivateResourcePackOptions,
): ActivatedResourcePack {
  const validated = validateResourcePackFiles(files);
  if (!validated.ok) {
    throw new Error(
      validated.details ? `${validated.error}: ${validated.details}` : validated.error,
    );
  }

  const { manifest } = validated;
  const pluginId = manifest.id;
  const ownsContext = !options?.ctx;
  if (options?.ctx && options.ctx.pluginId !== pluginId) {
    throw new Error(
      `PluginContext pluginId "${options.ctx.pluginId}" does not match resource pack "${pluginId}"`,
    );
  }

  const ctx = options?.ctx
    ?? createPluginContext(pluginId, {
      grant: {
        allowPrivate: false,
        capabilities: new Set(manifest.capabilities),
      },
    });

  const localDisposers: Array<() => void> = [];
  const disposeAll = () => {
    if (ownsContext) {
      ctx.dispose();
      localDisposers.length = 0;
      return;
    }
    while (localDisposers.length > 0) {
      const fn = localDisposers.pop();
      if (!fn) continue;
      try {
        fn();
      } catch (error) {
        console.error(`[ResourcePack:${pluginId}] dispose error:`, error);
      }
    }
  };

  const capabilities = new Set(manifest.capabilities);
  const baseOrder = options?.orderOffset ?? 100;
  const registeredThemes: ReaderThemeContribution[] = [];
  const registeredLocales: ActivatedResourceLocale[] = [];
  const registeredPrompts: PromptTemplateContribution[] = [];

  try {
    if (capabilities.has('reader-theme') && validated.themes.length > 0) {
      validated.themes.forEach((theme, index) => {
        const contributionId = scopeContributionId(pluginId, theme.id);
        const tokens = Object.freeze({
          paper: toHostThemeColorToken(theme.background),
          ink: toHostThemeColorToken(theme.text),
          bg: toHostThemeColorToken(theme.background),
          ...(theme.surface ? { surface: toHostThemeColorToken(theme.surface) } : {}),
          ...(theme.mutedText ? { inkMuted: toHostThemeColorToken(theme.mutedText) } : {}),
          ...(theme.selectionBg ? { quoteBg: toHostThemeColorToken(theme.selectionBg) } : {}),
        });
        const contribution: ReaderThemeContribution = Object.freeze({
          id: contributionId,
          pluginId,
          label: theme.label.trim(),
          base: theme.appearance === 'dark' ? 'dark' : 'light',
          order: baseOrder + index,
          tokens,
        });
        localDisposers.push(
          ctx.registerReaderTheme({
            id: contribution.id,
            label: contribution.label,
            base: contribution.base,
            order: contribution.order,
            tokens: contribution.tokens,
          }),
        );
        registeredThemes.push(contribution);
      });
    }

    if (capabilities.has('language-pack') && validated.locale) {
      const localePack = validated.locale;
      const fallbackLocale: BuiltinLocale = localePack.fallbackLocale ?? 'en';
      const frozenMessages = Object.freeze({ ...localePack.messages });
      localDisposers.push(
        ctx.registerLanguagePack({
          locale: localePack.locale.trim(),
          label: localePack.label.trim(),
          fallbackLocale,
          load: () => frozenMessages,
        }),
      );
      registeredLocales.push(
        Object.freeze({
          locale: localePack.locale.trim(),
          label: localePack.label.trim(),
          fallbackLocale,
          messageCount: Object.keys(frozenMessages).length,
        }),
      );
    }

    if (capabilities.has('prompt-templates') && validated.prompts.length > 0) {
      validated.prompts.forEach((template, index) => {
        const contribution: PromptTemplateContribution = Object.freeze({
          id: scopeContributionId(pluginId, template.id),
          pluginId,
          label: template.label.trim(),
          ...(template.description ? { description: template.description.trim() } : {}),
          prompt: template.prompt,
          surface: template.surface ?? 'reader',
          ...(template.tags && template.tags.length > 0
            ? { tags: Object.freeze(template.tags.map((tag) => tag.trim())) }
            : {}),
          order: baseOrder + index,
        });
        const unregisterPrompt = registerPromptTemplate(contribution);
        localDisposers.push(ctx.onDispose(unregisterPrompt));
        registeredPrompts.push(contribution);
      });
    }
  } catch (error) {
    disposeAll();
    throw error;
  }

  return Object.freeze({
    pluginId,
    manifest,
    themes: Object.freeze(registeredThemes),
    locales: Object.freeze(registeredLocales),
    prompts: Object.freeze(registeredPrompts),
    dispose: disposeAll,
  });
}
