/**
 * Best-effort JSON repair and safe tool-argument parsing (inspired by WeKnora's
 * `tools/json_repair.go`).
 *
 * Repairs common LLM JSON formatting glitches (invalid backslash escapes such as
 * `\d` / `\+` / `\.`, trailing commas, stray trailing tokens after the first
 * balanced top-level object/array, and unclosed structures) while explicitly
 * flagging `truncated: true` whenever closing unclosed quotes/brackets/braces
 * was required so callers refuse executing truncated side-effecting tool calls.
 */

export interface JsonRepairDetail {
  repaired: string;
  /** True when the input was empty or required closing unclosed quotes/brackets/braces. */
  truncated: boolean;
  /** True when `repaired` differs from `raw`. */
  changed: boolean;
}

export type SafeParseToolArgsResult =
  | { ok: true; value: Record<string, unknown>; repaired: boolean }
  | { ok: false; truncated: boolean; error: string };

const VALID_SIMPLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const HEX_4_RE = /^[0-9a-fA-F]{4}$/;

type ObjectPhase = 'expect_key_or_end' | 'after_key' | 'expect_value' | 'after_value';

type ContainerFrame =
  | { kind: '{'; phase: ObjectPhase }
  | { kind: '[' };

function stripCodeFences(input: string): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith('```')) return input;
  const openMatch = trimmed.match(/^```[a-zA-Z0-9_-]*\r?\n?/);
  if (!openMatch) return input;
  let inner = trimmed.slice(openMatch[0].length);
  if (inner.endsWith('```')) {
    inner = inner.slice(0, -3);
  }
  return inner.trim();
}

function removeTrailingCommas(text: string, stripTrailingAtEof: boolean): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      // Look ahead past whitespace (and duplicate commas) to see if followed by `}` / `]` / EOF.
      let j = i + 1;
      while (j < text.length && (/\s/.test(text[j]) || text[j] === ',')) {
        j += 1;
      }
      const next = j < text.length ? text[j] : '';
      if (next === '}' || next === ']' || (stripTrailingAtEof && next === '')) {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function repairTruncatedTrailingToken(text: string): string {
  const trimmedEnd = text.trimEnd();
  if (trimmedEnd.length === 0) return trimmedEnd;

  // Complete truncated primitive keywords (`true`, `false`, `null`) at EOF.
  const keywordMatch = trimmedEnd.match(/([:\[,]\s*)([a-zA-Z]+)$/);
  if (keywordMatch) {
    const prefix = trimmedEnd.slice(0, trimmedEnd.length - keywordMatch[2].length);
    const word = keywordMatch[2].toLowerCase();
    if ('true'.startsWith(word)) return `${prefix}true`;
    if ('false'.startsWith(word)) return `${prefix}false`;
    if ('null'.startsWith(word)) return `${prefix}null`;
  }

  // Repair truncated numeric literals such as `-`, `12.`, `1e`, `1e+`, `1e-`.
  const negOnlyMatch = trimmedEnd.match(/([:\[,]\s*)-$/);
  if (negOnlyMatch) {
    return `${trimmedEnd.slice(0, -1)}0`;
  }
  const trailingDotMatch = trimmedEnd.match(/([:\[,]\s*-?\d+)\.$/);
  if (trailingDotMatch) {
    return `${trimmedEnd}0`;
  }
  const trailingExpMatch = trimmedEnd.match(/([:\[,]\s*-?\d+(?:\.\d+)?[eE][+-]?)$/);
  if (trailingExpMatch) {
    return `${trimmedEnd}0`;
  }

  return trimmedEnd;
}

/**
 * Inspects and repairs malformed JSON strings while reporting whether the payload
 * required closing unclosed structures (`truncated: true`).
 */
export function repairJsonDetail(raw: string): JsonRepairDetail {
  if (typeof raw !== 'string') {
    return { repaired: '', truncated: true, changed: true };
  }

  // Fast path: already valid JSON needs no modification.
  try {
    JSON.parse(raw);
    return { repaired: raw, truncated: false, changed: false };
  } catch {
    // Continue to repair pipeline.
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { repaired: '', truncated: true, changed: false };
  }

  const unwrapped = stripCodeFences(raw);
  const source = unwrapped.trimStart();

  // Only engage structural scanning when the payload begins with a JSON container or string.
  const firstChar = source[0];
  if (firstChar !== '{' && firstChar !== '[' && firstChar !== '"') {
    return { repaired: raw, truncated: false, changed: false };
  }

  const out: string[] = [];
  const stack: ContainerFrame[] = [];
  let inString = false;
  let truncated = false;
  let topLevelClosed = false;
  let stringOpenedAsTopLevel = false;

  const markParentObjectAfterValue = () => {
    const top = stack[stack.length - 1];
    if (top && top.kind === '{' && top.phase === 'expect_value') {
      top.phase = 'after_value';
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (ch === '"') {
        inString = false;
        out.push('"');
        const top = stack[stack.length - 1];
        if (top && top.kind === '{') {
          if (top.phase === 'expect_key_or_end') {
            top.phase = 'after_key';
          } else if (top.phase === 'expect_value') {
            top.phase = 'after_value';
          }
        } else if (stringOpenedAsTopLevel && stack.length === 0) {
          topLevelClosed = true;
          break;
        }
        continue;
      }

      if (ch === '\\') {
        const next = source[i + 1];
        if (next === undefined) {
          // Dangling lone backslash at EOF inside an unclosed string.
          out.push('\\\\');
          continue;
        }
        if (VALID_SIMPLE_ESCAPES.has(next)) {
          out.push('\\', next);
          i += 1;
          continue;
        }
        if (next === 'u') {
          const hex = source.slice(i + 2, i + 6);
          if (HEX_4_RE.test(hex)) {
            out.push('\\u', hex);
            i += 5;
            continue;
          }
          // Invalid `\u` escape (e.g. `\users` or truncated `\u00`) -> escape the backslash.
          out.push('\\\\', 'u');
          i += 1;
          continue;
        }
        // Invalid JSON escape (e.g. `\+`, `\d`, `\.`, `\s`, `\'`) -> escape the backslash.
        out.push('\\\\', next);
        i += 1;
        continue;
      }

      // Escape raw unescaped control characters inside JSON strings.
      const code = ch.charCodeAt(0);
      if (ch === '\n') {
        out.push('\\n');
      } else if (ch === '\r') {
        out.push('\\r');
      } else if (ch === '\t') {
        out.push('\\t');
      } else if (code < 0x20) {
        out.push(`\\u${code.toString(16).padStart(4, '0')}`);
      } else {
        out.push(ch);
      }
      continue;
    }

    // Outside of a JSON string:
    if (ch === '"') {
      if (stack.length === 0 && out.length === 0) {
        stringOpenedAsTopLevel = true;
      }
      inString = true;
      out.push('"');
      continue;
    }

    if (ch === '{') {
      markParentObjectAfterValue();
      stack.push({ kind: '{', phase: 'expect_key_or_end' });
      out.push('{');
      continue;
    }

    if (ch === '[') {
      markParentObjectAfterValue();
      stack.push({ kind: '[' });
      out.push('[');
      continue;
    }

    if (ch === '}' || ch === ']') {
      const expectedOpen = ch === '}' ? '{' : '[';
      if (stack.length === 0) {
        // Ignore stray closing delimiter when no container is open.
        continue;
      }
      const top = stack[stack.length - 1];
      if (top.kind === expectedOpen) {
        stack.pop();
        out.push(ch);
        if (stack.length === 0) {
          topLevelClosed = true;
          break;
        }
      } else {
        // Mismatched closer: close any inner unclosed containers up to the matching opener.
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].kind === expectedOpen) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx !== -1) {
          truncated = true;
          while (stack.length - 1 > matchIdx) {
            const unclosed = stack.pop()!;
            out.push(unclosed.kind === '{' ? '}' : ']');
          }
          stack.pop();
          out.push(ch);
          if (stack.length === 0) {
            topLevelClosed = true;
            break;
          }
        }
      }
      continue;
    }

    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top && top.kind === '{' && top.phase === 'after_key') {
        top.phase = 'expect_value';
      }
      out.push(':');
      continue;
    }

    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.kind === '{') {
        top.phase = 'expect_key_or_end';
      }
      out.push(',');
      continue;
    }

    if (!/\s/.test(ch)) {
      markParentObjectAfterValue();
    }
    out.push(ch);
  }

  let closedStringAtEof = false;
  if (inString) {
    truncated = true;
    closedStringAtEof = true;
    out.push('"');
    const top = stack[stack.length - 1];
    if (top && top.kind === '{') {
      if (top.phase === 'expect_key_or_end') {
        top.phase = 'after_key';
      } else if (top.phase === 'expect_value') {
        top.phase = 'after_value';
      }
    }
  }

  const needsClosing = stack.length > 0;
  if (needsClosing) {
    truncated = true;
  }

  let repaired = removeTrailingCommas(out.join(''), needsClosing);

  if (needsClosing) {
    if (!closedStringAtEof) {
      repaired = repairTruncatedTrailingToken(repaired);
    } else {
      repaired = repaired.trimEnd();
    }

    const innermost = stack[stack.length - 1];
    if (innermost.kind === '{') {
      if (innermost.phase === 'after_key') {
        repaired += ': null';
      } else if (innermost.phase === 'expect_value') {
        repaired += ' null';
      }
    }

    while (stack.length > 0) {
      const frame = stack.pop()!;
      repaired += frame.kind === '{' ? '}' : ']';
    }
  } else if (!topLevelClosed && !closedStringAtEof) {
    repaired = repaired.trimEnd();
  }

  return {
    repaired,
    truncated,
    changed: repaired !== raw,
  };
}

/**
 * Safely parses JSON tool-call arguments with non-destructive repair.
 *
 * Explicitly REFUSES truncated payloads (`truncated: true`) so side-effecting
 * tool calls are never executed with silently dropped or fabricated arguments.
 */
export function safeParseToolArgs(raw: string): SafeParseToolArgsResult {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      truncated: false,
      error: 'Tool arguments must be a JSON string',
    };
  }

  if (raw.trim().length === 0) {
    return {
      ok: false,
      truncated: true,
      error: 'Tool arguments are empty or truncated',
    };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        ok: true,
        value: parsed as Record<string, unknown>,
        repaired: false,
      };
    }
    return {
      ok: false,
      truncated: false,
      error: 'Tool arguments must decode to a JSON object',
    };
  } catch {
    // Attempt non-destructive JSON repair.
  }

  const detail = repairJsonDetail(raw);
  if (detail.truncated) {
    return {
      ok: false,
      truncated: true,
      error: 'Tool arguments appear truncated mid-stream and were rejected for safety',
    };
  }

  try {
    const parsed: unknown = JSON.parse(detail.repaired);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        ok: true,
        value: parsed as Record<string, unknown>,
        repaired: detail.changed,
      };
    }
    return {
      ok: false,
      truncated: false,
      error: 'Repaired tool arguments must decode to a JSON object',
    };
  } catch (err) {
    return {
      ok: false,
      truncated: false,
      error: `Failed to parse tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
