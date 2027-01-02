export interface GlossaryTerm {
  source: string;
  target: string;
}

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const OPENING_PUNCT = /^[(\[{“‘"'（《「『【〈〔]$/;
const CLOSING_OR_TERMINAL_PUNCT = /^[.,!?;:)\]}”’"'。，！？；：、）》」』】〉〕]$/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Glossary protection for engines that cannot take prompt instructions
 * (Bergamot / Hunyuan). Source terms are swapped for opaque tokens before
 * translation and restored as the glossary target afterwards.
 */
export function protectGlossaryTerms(
  texts: string[],
  glossary: GlossaryTerm[] | undefined,
): { texts: string[]; restore: (translated: string[]) => string[] } {
  const entries = (glossary ?? [])
    .map(entry => ({ source: entry.source.trim(), target: entry.target.trim() }))
    .filter(entry => entry.source && entry.target)
    .sort((a, b) => b.source.length - a.source.length)
    .slice(0, 200);
  if (entries.length === 0) return { texts, restore: translated => translated };
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const used = new Set<number>();
  const protectedTexts = texts.map(text => {
    let out = text;
    entries.forEach((entry, id) => {
      const ascii = /^[\w\s'-]+$/u.test(entry.source);
      const pattern = new RegExp(ascii ? `\\b${escape(entry.source)}\\b` : escape(entry.source), 'gu');
      out = out.replace(pattern, (match, offset: number, whole: string) => {
        used.add(id);
        const before = offset > 0 ? whole[offset - 1] : '';
        const after = offset + match.length < whole.length ? whole[offset + match.length] : '';
        const padLeft = before && WORD_CHAR.test(before) ? ' ' : '';
        const padRight = after && WORD_CHAR.test(after) ? ' ' : '';
        return `${padLeft}PLIPX${id}X${padRight}`;
      });
    });
    return out.replace(/ {2,}/g, ' ').trim();
  });
  if (used.size === 0) return { texts, restore: translated => translated };
  const restore = (translated: string[]) => translated.map(text =>
    text.replace(/([ \t]*)P\s?L\s?I\s?P\s?X\s?(\d+)\s?X([ \t]*)/giu, (match, lead: string, id: string, trail: string, offset: number, whole: string) => {
      const entry = entries[Number(id)];
      if (!entry) return match;
      const target = entry.target;
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const nextChar = offset + match.length < whole.length ? whole[offset + match.length] : '';
      const targetStartsCjk = CJK_CHAR.test(target[0] ?? '');
      const targetEndsCjk = CJK_CHAR.test(target[target.length - 1] ?? '');

      let prefix = '';
      if (lead && prevChar && !OPENING_PUNCT.test(prevChar)) {
        const dropForCjk = (targetStartsCjk || CJK_CHAR.test(prevChar))
          && (CJK_CHAR.test(prevChar) || CLOSING_OR_TERMINAL_PUNCT.test(prevChar));
        if (!dropForCjk) prefix = ' ';
      }

      let suffix = '';
      if (trail && nextChar && !CLOSING_OR_TERMINAL_PUNCT.test(nextChar)) {
        const dropForCjk = targetEndsCjk && CJK_CHAR.test(nextChar);
        if (!dropForCjk) suffix = ' ';
      }

      return `${prefix}${target}${suffix}`;
    }).trim());
  return { texts: protectedTexts, restore };
}

