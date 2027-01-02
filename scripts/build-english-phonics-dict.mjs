#!/usr/bin/env node
/**
 * Builds the compressed offline English phonics dictionary module
 * (`src/lib/text/englishPhonicsDictData.ts`) from the CMU Pronouncing Dictionary
 * plus a small curated literary/academic supplement for adult original-book reading.
 *
 * Usage:
 *   node scripts/build-english-phonics-dict.mjs [path/to/cmudict.dict]
 *
 * If no local file path is supplied, fetches the official cmudict.dict from GitHub.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const OUTPUT_PATH = resolve(REPO_ROOT, 'src/lib/text/englishPhonicsDictData.ts');
const CMUDICT_URL = 'https://raw.githubusercontent.com/cmusphinx/cmudict/master/cmudict.dict';

// 69 printable ASCII code characters — avoids \, `, $, ", ', whitespace, |, /
export const PHONICS_DICT_CODES =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#%&*+-';

const PLEN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const COMMON_APOSTROPHE_S_CONTRACTIONS = new Set([
  "it's",
  "that's",
  "there's",
  "here's",
  "what's",
  "who's",
  "where's",
  "when's",
  "how's",
  "why's",
  "let's",
  "he's",
  "she's",
  "one's",
  "everyone's",
  "someone's",
  "nobody's",
  "everything's",
]);

/**
 * Curated literary/academic/borrowed English words absent from cmudict.dict
 * that commonly appear in adult non-fiction, novels, and essays.
 */
const LITERARY_SUPPLEMENT = {
  synecdoche: ['S', 'IH0', 'N', 'EH1', 'K', 'D', 'AH0', 'K', 'IY0'],
  onomatopoeia: ['AA2', 'N', 'AH0', 'M', 'AE2', 'T', 'AH0', 'P', 'IY1', 'AH0'],
  chiaroscuro: ['K', 'IY0', 'AA2', 'R', 'AH0', 'S', 'K', 'Y', 'UH1', 'R', 'OW0'],
  bildungsroman: ['B', 'IH1', 'L', 'D', 'UH0', 'NG', 'Z', 'R', 'OW0', 'M', 'AA2', 'N'],
  doppelganger: ['D', 'AA1', 'P', 'AH0', 'L', 'G', 'AE2', 'NG', 'ER0'],
  solipsism: ['S', 'AA1', 'L', 'IH0', 'P', 'S', 'IH2', 'Z', 'AH0', 'M'],
  exegesis: ['EH2', 'K', 'S', 'AH0', 'JH', 'IY1', 'S', 'IH0', 'S'],
  hermeneutics: ['HH', 'ER2', 'M', 'AH0', 'N', 'UW1', 'T', 'IH0', 'K', 'S'],
  tautology: ['T', 'AO0', 'T', 'AA1', 'L', 'AH0', 'JH', 'IY0'],
  auteur: ['OW0', 'T', 'ER1'],
  victuals: ['V', 'IH1', 'T', 'AH0', 'L', 'Z'],
  fuchsia: ['F', 'Y', 'UW1', 'SH', 'AH0'],
  flaneur: ['F', 'L', 'AA0', 'N', 'ER1'],
  weltanschauung: ['V', 'EH1', 'L', 'T', 'AA2', 'N', 'SH', 'AW2', 'UH0', 'NG'],
  acai: ['AA2', 'S', 'AA0', 'IY1'],
  schadenfreude: ['SH', 'AA1', 'D', 'AH0', 'N', 'F', 'R', 'OY2', 'D', 'AH0'],
  denouement: ['D', 'EY2', 'N', 'UW0', 'M', 'AA1', 'N'],
  oeuvre: ['ER1', 'V', 'R', 'AH0'],
  quinoa: ['K', 'IY1', 'N', 'W', 'AA0'],
  gnocchi: ['N', 'Y', 'OW1', 'K', 'IY0'],
  kafkaesque: ['K', 'AA2', 'F', 'K', 'AH0', 'EH1', 'S', 'K'],
  eigenvalue: ['AY1', 'G', 'AH0', 'N', 'V', 'AE2', 'L', 'Y', 'UW0'],
  eigenvector: ['AY1', 'G', 'AH0', 'N', 'V', 'EH2', 'K', 'T', 'ER0'],
  asymptote: ['AE1', 'S', 'IH0', 'M', 'P', 'T', 'OW2', 'T'],
  epistemology: ['IH0', 'P', 'IH2', 'S', 'T', 'AH0', 'M', 'AA1', 'L', 'AH0', 'JH', 'IY0'],
  teleology: ['T', 'IY2', 'L', 'IY0', 'AA1', 'L', 'AH0', 'JH', 'IY0'],
  stoicism: ['S', 'T', 'OW1', 'IH0', 'S', 'IH2', 'Z', 'AH0', 'M'],
  verisimilitude: ['V', 'EH2', 'R', 'AH0', 'S', 'AH0', 'M', 'IH1', 'L', 'AH0', 'T', 'UW2', 'D'],
};

/**
 * Preferred US citation pronunciations for high-frequency heteronyms whose
 * first CMUdict variant is less common in isolation (mirrors `englishPhonics.ts`).
 */
const PREFERRED_HETERONYM_OVERRIDES = {
  read: ['R', 'IY1', 'D'],
  live: ['L', 'IH1', 'V'],
  lead: ['L', 'IY1', 'D'],
  wind: ['W', 'IH1', 'N', 'D'],
  wound: ['W', 'UW1', 'N', 'D'],
  use: ['Y', 'UW1', 'Z'],
  invalid: ['IH0', 'N', 'V', 'AE1', 'L', 'AH0', 'D'],
  decide: ['D', 'IH0', 'S', 'AY1', 'D'],
};

const SIBILANTS = new Set(['S', 'Z', 'SH', 'ZH', 'CH', 'JH']);
const VOICELESS_OBSTRUENTS = new Set(['P', 'T', 'K', 'F', 'TH']);
const ALVEOLAR_STOPS = new Set(['T', 'D']);

function arraysEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Mirrors the runtime morphological inflection reconstruction in `englishPhonics.ts`.
 * Used here ONLY for lossless pruning: an inflected entry is omitted if and only if
 * this exact function reconstructs the identical ARPAbet phoneme sequence from a
 * retained base word.
 */
function deriveInflected(word, lookup) {
  const candidates = [];

  if (word.endsWith('ies') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'S']);
  }
  if (word.endsWith('es') && word.length > 3) {
    candidates.push([word.slice(0, -2), 'S']);
    candidates.push([word.slice(0, -1), 'S']);
  }
  if (word.endsWith('s') && word.length > 2 && !word.endsWith('ss')) {
    candidates.push([word.slice(0, -1), 'S']);
  }

  if (word.endsWith('ied') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'ED']);
  }
  if (word.endsWith('ed') && word.length > 3) {
    const stem = word.slice(0, -2);
    candidates.push([stem, 'ED']);
    candidates.push([word.slice(0, -1), 'ED']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ED']);
    }
  }

  if (word.endsWith('ing') && word.length > 4) {
    const stem = word.slice(0, -3);
    candidates.push([stem, 'ING']);
    candidates.push([`${stem}e`, 'ING']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ING']);
    }
  }

  if (word.endsWith('ily') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'LY']);
  }
  if (word.endsWith('ly') && word.length > 4) {
    candidates.push([word.slice(0, -2), 'LY']);
  }

  if (word.endsWith('iness') && word.length > 6) {
    candidates.push([`${word.slice(0, -5)}y`, 'NESS']);
  }
  if (word.endsWith('ness') && word.length > 5) {
    candidates.push([word.slice(0, -4), 'NESS']);
  }

  if (word.endsWith('ier') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'ER']);
  }
  if (word.endsWith('er') && word.length > 4) {
    const stem = word.slice(0, -2);
    candidates.push([stem, 'ER']);
    candidates.push([`${stem}e`, 'ER']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ER']);
    }
  }

  if (word.endsWith('iest') && word.length > 5) {
    candidates.push([`${word.slice(0, -4)}y`, 'EST']);
  }
  if (word.endsWith('est') && word.length > 5) {
    const stem = word.slice(0, -3);
    candidates.push([stem, 'EST']);
    candidates.push([`${stem}e`, 'EST']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'EST']);
    }
  }

  if (word.endsWith('ment') && word.length > 6) {
    candidates.push([word.slice(0, -4), 'MENT']);
  }
  if (word.endsWith('ful') && word.length > 5) {
    candidates.push([word.slice(0, -3), 'FUL']);
  }
  if (word.endsWith('less') && word.length > 6) {
    candidates.push([word.slice(0, -4), 'LESS']);
  }

  for (const [base, kind] of candidates) {
    if (!base || base === word) continue;
    const basePhones = lookup(base);
    if (!basePhones || basePhones.length === 0) continue;
    const last = basePhones[basePhones.length - 1];
    let phones = null;
    if (kind === 'S') {
      if (SIBILANTS.has(last)) phones = [...basePhones, 'IH0', 'Z'];
      else if (VOICELESS_OBSTRUENTS.has(last)) phones = [...basePhones, 'S'];
      else phones = [...basePhones, 'Z'];
    } else if (kind === 'ED') {
      if (ALVEOLAR_STOPS.has(last)) phones = [...basePhones, 'IH0', 'D'];
      else if (VOICELESS_OBSTRUENTS.has(last)) phones = [...basePhones, 'T'];
      else phones = [...basePhones, 'D'];
    } else if (kind === 'ING') {
      phones = [...basePhones, 'IH0', 'NG'];
    } else if (kind === 'LY') {
      phones = [...basePhones, 'L', 'IY0'];
    } else if (kind === 'NESS') {
      phones = [...basePhones, 'N', 'AH0', 'S'];
    } else if (kind === 'ER') {
      phones = [...basePhones, 'ER0'];
    } else if (kind === 'EST') {
      phones = [...basePhones, 'AH0', 'S', 'T'];
    } else if (kind === 'MENT') {
      phones = [...basePhones, 'M', 'AH0', 'N', 'T'];
    } else if (kind === 'FUL') {
      phones = [...basePhones, 'F', 'AH0', 'L'];
    } else if (kind === 'LESS') {
      phones = [...basePhones, 'L', 'AH0', 'S'];
    }
    if (phones) return { base, phones };
  }
  return null;
}

async function loadRawCmuDict(localPath) {
  if (localPath) {
    console.log(`Reading local CMUdict from ${localPath}...`);
    return readFileSync(localPath, 'utf8');
  }
  console.log(`Fetching CMUdict from ${CMUDICT_URL}...`);
  const res = await fetch(CMUDICT_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch cmudict.dict: HTTP ${res.status} ${res.statusText}`);
  }
  return res.text();
}

function parseEntries(raw) {
  const entries = new Map();
  const phonemes = new Set();

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(';;;')) continue;
    const clean = line.split('#')[0].trim();
    if (!clean) continue;
    const parts = clean.split(/\s+/);
    if (parts.length < 2) continue;
    const word = parts[0].toLowerCase();
    // Skip variant pronunciations like word(2)
    if (/\(\d+\)$/.test(word)) continue;
    const phones = parts.slice(1);
    if (phones.length === 0) continue;

    const isPureAlpha = /^[a-z]{2,24}$/.test(word);
    const isCleanContraction =
      /^[a-z]{1,14}'(t|re|ve|ll|d|m)$/.test(word) ||
      COMMON_APOSTROPHE_S_CONTRACTIONS.has(word);

    if (!isPureAlpha && !isCleanContraction) continue;
    if (!entries.has(word)) {
      entries.set(word, phones);
      for (const p of phones) phonemes.add(p);
    }
  }

  // Merge curated literary/academic supplement (never overwrite existing cmudict entries)
  for (const [word, phones] of Object.entries(LITERARY_SUPPLEMENT)) {
    if (!entries.has(word)) {
      entries.set(word, phones);
      for (const p of phones) phonemes.add(p);
    }
  }

  // Apply preferred US citation pronunciations for high-frequency heteronyms
  for (const [word, phones] of Object.entries(PREFERRED_HETERONYM_OVERRIDES)) {
    entries.set(word, phones);
    for (const p of phones) phonemes.add(p);
  }

  return { entries, phonemes };
}

function pruneLosslessInflections(entries) {
  const kept = new Map(entries);
  const pruned = new Set();
  const protectedBases = new Set();

  // Sort longest first so derived forms are considered before shorter stems.
  const wordsDesc = [...entries.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  for (const word of wordsDesc) {
    if (word.includes("'") || protectedBases.has(word)) continue;
    const target = entries.get(word);
    const derived = deriveInflected(word, (base) => (base !== word ? kept.get(base) : null));
    if (derived && arraysEqual(derived.phones, target)) {
      kept.delete(word);
      pruned.add(word);
      protectedBases.add(derived.base);
    }
  }

  // Verify 100% lossless reconstruction for every pruned entry; restore any shadowed edge cases.
  let restored = 0;
  for (const word of pruned) {
    const derived = deriveInflected(word, (base) => kept.get(base) ?? null);
    if (!derived || !arraysEqual(derived.phones, entries.get(word))) {
      kept.set(word, entries.get(word));
      restored += 1;
    }
  }

  return { kept, prunedCount: pruned.size - restored };
}

function encodeDictionary(kept, phonemes) {
  // Frequency-sort phonemes for slightly better gzip entropy coding
  const freq = new Map();
  for (const phones of kept.values()) {
    for (const p of phones) freq.set(p, (freq.get(p) ?? 0) + 1);
  }
  const alphabet = [...phonemes].sort(
    (a, b) => (freq.get(b) ?? 0) - (freq.get(a) ?? 0) || (a < b ? -1 : 1),
  );
  if (alphabet.length > PHONICS_DICT_CODES.length) {
    throw new Error(`Too many phonemes (${alphabet.length}) for code alphabet (${PHONICS_DICT_CODES.length})`);
  }
  const phoneToCode = new Map(alphabet.map((p, idx) => [p, PHONICS_DICT_CODES[idx]]));

  const sorted = [...kept.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  let prevWord = '';
  let prevPhoneStr = '';
  const lines = new Array(sorted.length);

  for (let i = 0; i < sorted.length; i += 1) {
    const [word, phones] = sorted[i];
    let kw = 0;
    const maxW = Math.min(prevWord.length, word.length, 35);
    while (kw < maxW && prevWord.charCodeAt(kw) === word.charCodeAt(kw)) kw += 1;

    let phoneStr = '';
    for (let p = 0; p < phones.length; p += 1) {
      phoneStr += phoneToCode.get(phones[p]);
    }
    let kp = 0;
    const maxP = Math.min(prevPhoneStr.length, phoneStr.length, 35);
    while (kp < maxP && prevPhoneStr.charCodeAt(kp) === phoneStr.charCodeAt(kp)) kp += 1;

    lines[i] = `${kw.toString(36)}${word.slice(kw)}${PLEN_CHARS[kp]}${phoneStr.slice(kp)}`;
    prevWord = word;
    prevPhoneStr = phoneStr;
  }

  return {
    alphabet,
    encoded: lines.join('\n'),
    count: sorted.length,
  };
}

function verifyRoundtrip(encoded, alphabet, expectedMap) {
  const codeToPhone = new Map();
  for (let i = 0; i < alphabet.length; i += 1) {
    codeToPhone.set(PHONICS_DICT_CODES[i], alphabet[i]);
  }
  const decoded = new Map();
  let prevWord = '';
  let prevPhoneStr = '';
  for (const line of encoded.split('\n')) {
    if (!line) continue;
    const kw = parseInt(line[0], 36);
    let j = 1;
    while (j < line.length) {
      const c = line.charCodeAt(j);
      if ((c >= 97 && c <= 122) || c === 39) j += 1;
      else break;
    }
    const word = prevWord.slice(0, kw) + line.slice(1, j);
    const kpCode = line.charCodeAt(j);
    const kp = kpCode >= 65 ? kpCode - 55 : kpCode - 48;
    const phoneStr = prevPhoneStr.slice(0, kp) + line.slice(j + 1);
    decoded.set(word, phoneStr);
    prevWord = word;
    prevPhoneStr = phoneStr;
  }

  if (decoded.size !== expectedMap.size) {
    throw new Error(`Decoded size mismatch: ${decoded.size} !== ${expectedMap.size}`);
  }
  for (const [word, expectedPhones] of expectedMap) {
    const phoneStr = decoded.get(word);
    if (!phoneStr) throw new Error(`Missing decoded word: ${word}`);
    const actualPhones = Array.from(phoneStr, (ch) => codeToPhone.get(ch));
    if (!arraysEqual(actualPhones, expectedPhones)) {
      throw new Error(`Phoneme mismatch for ${word}: ${actualPhones.join(' ')} !== ${expectedPhones.join(' ')}`);
    }
  }
}

async function main() {
  const localPath = process.argv[2];
  const raw = await loadRawCmuDict(localPath);
  const { entries, phonemes } = parseEntries(raw);
  const { kept, prunedCount } = pruneLosslessInflections(entries);
  const { alphabet, encoded, count } = encodeDictionary(kept, phonemes);

  verifyRoundtrip(encoded, alphabet, kept);

  const tsContent = `// AUTO-GENERATED by scripts/build-english-phonics-dict.mjs — DO NOT EDIT MANUALLY.
// Source: CMU Pronouncing Dictionary (BSD-2-Clause, Carnegie Mellon University) + curated literary supplement.
// Stored entries: ${count} (losslessly covers ${entries.size} base + regular inflected words).

export const PHONICS_DICT_ALPHABET: readonly string[] = ${JSON.stringify(alphabet)};

export const PHONICS_DICT_CODES = ${JSON.stringify(PHONICS_DICT_CODES)};

export const PHONICS_DICT_COUNT = ${count};

export const PHONICS_DICT_ENCODED = \`${encoded}\`;
`;

  writeFileSync(OUTPUT_PATH, tsContent, 'utf8');

  const rawBytes = Buffer.byteLength(tsContent, 'utf8');
  const gzBytes = gzipSync(Buffer.from(tsContent, 'utf8'), { level: 9 }).length;

  console.log(`Generated ${OUTPUT_PATH}`);
  console.log(`  Total parsed entries (incl. supplement): ${entries.size}`);
  console.log(`  Losslessly pruned regular inflections:   ${prunedCount}`);
  console.log(`  Stored dictionary entries:               ${count}`);
  console.log(`  Unique ARPAbet symbols:                  ${alphabet.length}`);
  console.log(`  File size (uncompressed):                ${(rawBytes / 1024).toFixed(1)} KB`);
  console.log(`  File size (gzip -9):                     ${(gzBytes / 1024).toFixed(1)} KB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
