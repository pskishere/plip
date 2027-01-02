#!/usr/bin/env node
/**
 * Zero-dependency reproducible screenshot capture script for Plip Web App.
 *
 * Launches `vite preview` on an ephemeral localhost port, drives headless Chrome
 * over CDP (native Node 22 WebSocket + fetch), seeds clean demo data into
 * IndexedDB & localStorage, captures Retina PNGs, resizes via Pillow Lanczos,
 * and encodes crisp WebP / PNG assets for the website, PWA manifest, and README.
 */

import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const CHROME_BIN =
  process.env.PLIP_CHROME_BIN ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CWEBP_BIN = process.env.PLIP_CWEBP_BIN || '/opt/homebrew/bin/cwebp';
const REAL_COVERS_PATH =
  process.env.PLIP_REAL_COVERS_PATH ||
  '/Users/k/.gemini/antigravity/brain/f3f76104-12cf-4d38-80f3-b418052b12c3/scratch/classic-covers-compact.json';

// ---------------------------------------------------------------------------
// Helpers: ephemeral port, FNV-1a hashes matching Plip core, SVG cover art
// ---------------------------------------------------------------------------

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function chapterSource(chapter) {
  return chapter.blocks.flatMap((block, index) =>
    'text' in block && block.type !== 'code' && block.text.trim()
      ? [{ index, text: block.text }]
      : [],
  );
}

/** Exact match for `src/lib/ai/wholeBookTranslationCore.ts` -> `chapterSignature`. */
function chapterSignature(source) {
  const serialized = JSON.stringify(source);
  let hash = 2166136261;
  for (let index = 0; index < serialized.length; index += 1) {
    hash = Math.imul(hash ^ serialized.charCodeAt(index), 16777619);
  }
  return `${serialized.length}:${hash >>> 0}`;
}

/** Exact match for `src/lib/text/studySpans.ts` -> `hashStudyText`. */
function hashStudyText(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates museum-grade cloth-bound Penguin/editorial style SVG book covers
 * (300 x 415, exact 3:4.15 aspect ratio matching BookCover.tsx).
 * Typography is carefully inset inside the double hairline border and kept clear
 * of bottom-left finished pills.
 */
function buildEditorialCoverSvg({
  id,
  bgTop,
  bgBottom,
  accent,
  cream,
  subtle,
  seriesLabel,
  titleLines,
  titleFontSize: customFontSize,
  subtitle,
  subtitleBelow = false,
  author,
  emblemSvg,
}) {
  const longestLen = Math.max(...titleLines.map((l) => l.length));
  const autoFontSize =
    longestLen >= 12 ? 20.5 : longestLen >= 10 ? 22.5 : titleLines.length === 1 ? 26 : 24.5;
  const titleFontSize = customFontSize ?? autoFontSize;
  const titleLineGap = titleLines.length >= 3 ? 25 : 29;
  const letterSpacing = longestLen >= 11 ? 0.8 : 1.3;

  let titleStartY;
  if (titleLines.length === 1) {
    titleStartY = subtitle ? (subtitleBelow ? 102 : 114) : 112;
  } else if (titleLines.length === 2) {
    titleStartY = subtitle ? (subtitleBelow ? 94 : 106) : 100;
  } else {
    titleStartY = 90;
  }

  const titleNodes = titleLines
    .map(
      (line, idx) =>
        `<text x="155" y="${titleStartY + idx * titleLineGap}" text-anchor="middle" fill="${cream}" font-family="Georgia, 'Times New Roman', Baskerville, serif" font-size="${titleFontSize}" font-weight="700" letter-spacing="${letterSpacing}">${escapeXml(line)}</text>`,
    )
    .join('\n    ');

  const subtitleY = subtitleBelow
    ? titleStartY + (titleLines.length - 1) * titleLineGap + 20
    : titleStartY - (titleFontSize >= 26 ? 30 : 25);

  const subtitleNode = subtitle
    ? `<text x="155" y="${subtitleY}" text-anchor="middle" fill="${accent}" font-family="Georgia, 'Times New Roman', serif" font-size="8.2" font-weight="600" letter-spacing="2.1">${escapeXml(subtitle)}</text>`
    : '';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 415" width="300" height="415">
  <defs>
    <linearGradient id="bg-${id}" x1="0" y1="0" x2="0.85" y2="1">
      <stop offset="0%" stop-color="${bgTop}"/>
      <stop offset="100%" stop-color="${bgBottom}"/>
    </linearGradient>
    <linearGradient id="spine-${id}" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.34"/>
      <stop offset="45%" stop-color="#000000" stop-opacity="0.06"/>
      <stop offset="72%" stop-color="#ffffff" stop-opacity="0.10"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="glow-${id}" cx="0.52" cy="0.54" r="0.52">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="weave-${id}" width="6" height="6" patternUnits="userSpaceOnUse">
      <path d="M0 3 H6 M3 0 V6" stroke="${cream}" stroke-opacity="0.035" stroke-width="0.6"/>
    </pattern>
  </defs>

  <!-- Cloth-bound cover base -->
  <rect width="300" height="415" fill="url(#bg-${id})"/>
  <rect width="300" height="415" fill="url(#weave-${id})"/>
  <rect width="300" height="415" fill="url(#glow-${id})"/>

  <!-- Book spine shadow & hinge groove -->
  <rect x="0" y="0" width="22" height="415" fill="url(#spine-${id})"/>
  <line x1="15" y1="0" x2="15" y2="415" stroke="#000000" stroke-opacity="0.22" stroke-width="1"/>
  <line x1="16.5" y1="0" x2="16.5" y2="415" stroke="#ffffff" stroke-opacity="0.10" stroke-width="0.7"/>

  <!-- Double hairline editorial border -->
  <rect x="28" y="20" width="252" height="375" rx="2" fill="none" stroke="${accent}" stroke-opacity="0.52" stroke-width="1.1"/>
  <rect x="33" y="25" width="242" height="365" rx="1" fill="none" stroke="${accent}" stroke-opacity="0.24" stroke-width="0.7"/>

  <!-- Corner ornaments -->
  <g stroke="${accent}" stroke-opacity="0.65" stroke-width="1" fill="none">
    <path d="M28 32 H40 M40 20 V32"/>
    <path d="M280 32 H268 M268 20 V32"/>
    <path d="M28 383 H40 M40 395 V383"/>
    <path d="M280 383 H268 M268 395 V383"/>
  </g>

  <!-- Top series mark -->
  <text x="155" y="47" text-anchor="middle" fill="${accent}" fill-opacity="0.82" font-family="-apple-system, 'Helvetica Neue', sans-serif" font-size="7.6" font-weight="600" letter-spacing="3.0">${escapeXml(seriesLabel)}</text>
  <line x1="112" y1="56" x2="198" y2="56" stroke="${accent}" stroke-opacity="0.38" stroke-width="0.75"/>

  <!-- Title block -->
  ${subtitleNode}
  ${titleNodes}

  <!-- Divider diamond rule -->
  <g opacity="0.75">
    <line x1="94" y1="154" x2="143" y2="154" stroke="${accent}" stroke-width="0.75"/>
    <polygon points="155,150 159,154 155,158 151,154" fill="${accent}"/>
    <line x1="167" y1="154" x2="216" y2="154" stroke="${accent}" stroke-width="0.75"/>
  </g>

  <!-- Centerpiece fine-art emblem -->
  <g transform="translate(155, 228)">
    <circle r="56" fill="${subtle}" fill-opacity="0.36" stroke="${accent}" stroke-opacity="0.45" stroke-width="1"/>
    <circle r="49" fill="none" stroke="${accent}" stroke-opacity="0.22" stroke-width="0.7" stroke-dasharray="2.5 3.5"/>
    ${emblemSvg}
  </g>

  <!-- Author band (positioned cleanly above bottom badge safe area on both desktop & mobile) -->
  <line x1="68" y1="305" x2="242" y2="305" stroke="${accent}" stroke-opacity="0.35" stroke-width="0.75"/>
  <text x="155" y="326" text-anchor="middle" fill="${cream}" fill-opacity="0.92" font-family="Georgia, 'Times New Roman', serif" font-size="11.6" font-weight="400" letter-spacing="2.2">${escapeXml(author)}</text>
</svg>`;

  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function loadRealClassicCovers() {
  if (!existsSync(REAL_COVERS_PATH)) {
    console.warn(`Real classic covers JSON not found at ${REAL_COVERS_PATH}; falling back to SVG covers.`);
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(REAL_COVERS_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch (err) {
    console.warn(`Failed to read real classic covers JSON (${err?.message || err}); falling back to SVG covers.`);
  }
  return null;
}

export function buildDemoDataset(locale = 'zh-CN') {
  const isEn = locale === 'en';
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const HOUR = 60 * 60 * 1000;

  // 1. Classic Book Covers: prefer the 5 real classic illustrated covers extracted from the iOS EPUBs,
  // falling back to museum-grade cloth-bound SVG covers only if the JSON file is absent.
  const realCovers = loadRealClassicCovers();
  const fallbackCovers = {
    pride: buildEditorialCoverSvg({
      id: 'pride',
      bgTop: '#2a4239',
      bgBottom: '#1a2b24',
      accent: '#e2c992',
      cream: '#f7f1e3',
      subtle: '#14221c',
      seriesLabel: 'CLASSICS EDITION',
      titleLines: ['PRIDE AND', 'PREJUDICE'],
      author: 'JANE AUSTEN',
      emblemSvg: `
        <g stroke="#e2c992" fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <path d="M-26 30 C-36 10 -34 -18 -14 -34" stroke-width="1.3"/>
          <path d="M26 30 C36 10 34 -18 14 -34" stroke-width="1.3"/>
          <path d="M-28 16 Q-40 12 -36 2 Q-26 6 -28 16 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M-29 -2 Q-42 -8 -35 -18 Q-24 -12 -29 -2 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M-22 -20 Q-31 -30 -21 -35 Q-14 -26 -22 -20 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M28 16 Q40 12 36 2 Q26 6 28 16 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M29 -2 Q42 -8 35 -18 Q24 -12 29 -2 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M22 -20 Q31 -30 21 -35 Q14 -26 22 -20 Z" fill="#e2c992" fill-opacity="0.35" stroke-width="0.9"/>
          <path d="M16 -24 C4 -18 -10 -4 -18 22 C-4 14 12 -2 20 -20 Z" fill="#f7f1e3" fill-opacity="0.16" stroke="#f7f1e3" stroke-width="1.2"/>
          <path d="M-22 28 L18 -22" stroke="#f7f1e3" stroke-width="1.25"/>
          <circle cx="0" cy="-37" r="3" fill="#e2c992"/>
          <path d="M-12 34 Q0 28 12 34" stroke-width="1.1"/>
        </g>
      `,
    }),
    frankenstein: buildEditorialCoverSvg({
      id: 'frank',
      bgTop: '#202c40',
      bgBottom: '#121926',
      accent: '#cfa87e',
      cream: '#eef2f7',
      subtle: '#0d131d',
      seriesLabel: 'GOTHIC CLASSICS',
      titleLines: ['FRANKENSTEIN'],
      titleFontSize: 20,
      subtitle: 'THE MODERN PROMETHEUS',
      subtitleBelow: true,
      author: 'MARY SHELLEY',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <path d="M-40 24 L-16 -8 L-2 11 L15 -16 L40 24 Z" fill="#eef2f7" fill-opacity="0.09" stroke="#d5dfec" stroke-opacity="0.7" stroke-width="1.2"/>
          <path d="M-16 -8 L-9 4 L-2 11" stroke="#d5dfec" stroke-opacity="0.45" stroke-width="0.9"/>
          <path d="M15 -16 L8 2 L22 6" stroke="#d5dfec" stroke-opacity="0.45" stroke-width="0.9"/>
          <path d="M4 -39 L-8 -15 L3 -15 L-7 6" stroke="#cfa87e" stroke-width="2.1"/>
          <circle cx="4" cy="-39" r="2.8" fill="#cfa87e"/>
          <path d="M-30 -20 A 35 35 0 0 1 30 -20" stroke="#cfa87e" stroke-opacity="0.55" stroke-width="0.9" stroke-dasharray="2 3"/>
          <line x1="-34" y1="32" x2="34" y2="32" stroke="#cfa87e" stroke-opacity="0.6" stroke-width="0.9"/>
        </g>
      `,
    }),
    sherlock: buildEditorialCoverSvg({
      id: 'sherlock',
      bgTop: '#562329',
      bgBottom: '#331317',
      accent: '#e5c687',
      cream: '#f8f0e2',
      subtle: '#240c10',
      seriesLabel: 'DETECTIVE ARCHIVE',
      subtitle: 'THE ADVENTURES OF',
      titleLines: ['SHERLOCK', 'HOLMES'],
      titleFontSize: 23.5,
      author: 'ARTHUR CONAN DOYLE',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <circle cx="-6" cy="-6" r="25" fill="#e5c687" fill-opacity="0.09" stroke="#e5c687" stroke-width="2.2"/>
          <circle cx="-6" cy="-6" r="19" stroke="#f8f0e2" stroke-opacity="0.5" stroke-width="0.85"/>
          <path d="M12 12 L32 32" stroke="#e5c687" stroke-width="4.2"/>
          <path d="M12 12 L32 32" stroke="#331317" stroke-width="1.1"/>
          <line x1="-6" y1="-20" x2="-6" y2="8" stroke="#f8f0e2" stroke-opacity="0.45" stroke-width="0.8"/>
          <line x1="-20" y1="-6" x2="8" y2="-6" stroke="#f8f0e2" stroke-opacity="0.45" stroke-width="0.8"/>
          <path d="M-15 -14 A 13 13 0 0 1 -2 -19" stroke="#f8f0e2" stroke-opacity="0.85" stroke-width="1.3"/>
          <circle cx="-6" cy="-6" r="3" fill="#e5c687"/>
        </g>
      `,
    }),
    alice: buildEditorialCoverSvg({
      id: 'alice',
      bgTop: '#224766',
      bgBottom: '#152d42',
      accent: '#ecd18e',
      cream: '#f8f3e8',
      subtle: '#0e2030',
      seriesLabel: 'WONDERLAND EDITION',
      titleLines: ["ALICE'S", 'ADVENTURES'],
      titleFontSize: 21.5,
      subtitle: 'IN WONDERLAND',
      subtitleBelow: true,
      author: 'LEWIS CARROLL',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <circle cx="0" cy="-9" r="15" fill="#ecd18e" fill-opacity="0.14" stroke="#ecd18e" stroke-width="1.8"/>
          <path d="M-8 3 L-14 30 L14 30 L8 3" fill="#ecd18e" fill-opacity="0.14" stroke="#ecd18e" stroke-width="1.8"/>
          <circle cx="0" cy="-32" r="4.5" stroke="#ecd18e" stroke-width="1.3"/>
          <line x1="0" y1="-9" x2="0" y2="-19" stroke="#f8f3e8" stroke-width="1.5"/>
          <line x1="0" y1="-9" x2="8" y2="-5" stroke="#f8f3e8" stroke-width="1.3"/>
          <circle cx="0" cy="-9" r="2.2" fill="#f8f3e8"/>
          <polygon points="-32,-10 -28,-6 -32,-2 -36,-6" fill="#ecd18e" fill-opacity="0.75"/>
          <polygon points="32,-10 36,-6 32,-2 28,-6" fill="#ecd18e" fill-opacity="0.75"/>
          <circle cx="-26" cy="18" r="2.2" fill="#f8f3e8" fill-opacity="0.65"/>
          <circle cx="26" cy="18" r="2.2" fill="#f8f3e8" fill-opacity="0.65"/>
        </g>
      `,
    }),
    littleWomen: buildEditorialCoverSvg({
      id: 'little-women',
      bgTop: '#7d412f',
      bgBottom: '#51281c',
      accent: '#ecc89b',
      cream: '#faf2e6',
      subtle: '#3a1b12',
      seriesLabel: 'HERITAGE CLASSICS',
      titleLines: ['LITTLE', 'WOMEN'],
      author: 'LOUISA MAY ALCOTT',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <path d="M0 -32 C12 -20 12 -8 0 0 C-12 -8 -12 -20 0 -32 Z" fill="#ecc89b" fill-opacity="0.22" stroke="#ecc89b" stroke-width="1.4"/>
          <path d="M0 32 C12 20 12 8 0 0 C-12 8 -12 20 0 32 Z" fill="#ecc89b" fill-opacity="0.22" stroke="#ecc89b" stroke-width="1.4"/>
          <path d="M-32 0 C-20 -12 -8 -12 0 0 C-8 12 -20 12 -32 0 Z" fill="#ecc89b" fill-opacity="0.22" stroke="#ecc89b" stroke-width="1.4"/>
          <path d="M32 0 C20 -12 8 -12 0 0 C8 12 20 12 32 0 Z" fill="#ecc89b" fill-opacity="0.22" stroke="#ecc89b" stroke-width="1.4"/>
          <circle cx="0" cy="0" r="6.5" fill="#51281c" stroke="#faf2e6" stroke-width="1.4"/>
          <circle cx="0" cy="0" r="2.5" fill="#ecc89b"/>
          <circle cx="-21" cy="-21" r="2.1" fill="#ecc89b" fill-opacity="0.7"/>
          <circle cx="21" cy="-21" r="2.1" fill="#ecc89b" fill-opacity="0.7"/>
          <circle cx="-21" cy="21" r="2.1" fill="#ecc89b" fill-opacity="0.7"/>
          <circle cx="21" cy="21" r="2.1" fill="#ecc89b" fill-opacity="0.7"/>
        </g>
      `,
    }),
    gatsby: buildEditorialCoverSvg({
      id: 'gatsby',
      bgTop: '#16454a',
      bgBottom: '#0d2b2e',
      accent: '#e8cb80',
      cream: '#f9f3e4',
      subtle: '#091f22',
      seriesLabel: 'JAZZ AGE CLASSICS',
      subtitle: 'THE GREAT',
      titleLines: ['GATSBY'],
      titleFontSize: 28,
      author: 'F. SCOTT FITZGERALD',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Art Deco sunburst fan & green pier beacon -->
          <path d="M-36 18 A 36 36 0 0 1 36 18" stroke="#e8cb80" stroke-width="1.3"/>
          <path d="M-24 18 A 24 24 0 0 1 24 18" stroke="#e8cb80" stroke-opacity="0.65" stroke-width="1"/>
          <line x1="0" y1="18" x2="0" y2="-32" stroke="#e8cb80" stroke-width="1.2"/>
          <line x1="0" y1="18" x2="-22" y2="-24" stroke="#e8cb80" stroke-opacity="0.75" stroke-width="1"/>
          <line x1="0" y1="18" x2="22" y2="-24" stroke="#e8cb80" stroke-opacity="0.75" stroke-width="1"/>
          <line x1="0" y1="18" x2="-34" y2="-4" stroke="#e8cb80" stroke-opacity="0.55" stroke-width="0.9"/>
          <line x1="0" y1="18" x2="34" y2="-4" stroke="#e8cb80" stroke-opacity="0.55" stroke-width="0.9"/>
          <line x1="-40" y1="18" x2="40" y2="18" stroke="#f9f3e4" stroke-opacity="0.65" stroke-width="1.1"/>
          <circle cx="0" cy="-32" r="3.5" fill="#7be3b3"/>
          <path d="M-24 28 H24 M-14 34 H14" stroke="#e8cb80" stroke-opacity="0.5" stroke-width="0.9"/>
        </g>
      `,
    }),
    mobydick: buildEditorialCoverSvg({
      id: 'moby',
      bgTop: '#1d3247',
      bgBottom: '#101d2b',
      accent: '#d9c39c',
      cream: '#f3f1ea',
      subtle: '#0a141e',
      seriesLabel: 'MARITIME CLASSICS',
      titleLines: ['MOBY-DICK'],
      titleFontSize: 23,
      subtitle: 'OR, THE WHALE',
      subtitleBelow: true,
      author: 'HERMAN MELVILLE',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Whale fluke & stylized ocean swells -->
          <path d="M0 12 C-2 -6 -16 -22 -34 -24 C-22 -10 -14 0 -10 12" fill="#f3f1ea" fill-opacity="0.16" stroke="#f3f1ea" stroke-width="1.4"/>
          <path d="M0 12 C2 -6 16 -22 34 -24 C22 -10 14 0 10 12" fill="#f3f1ea" fill-opacity="0.16" stroke="#f3f1ea" stroke-width="1.4"/>
          <path d="M-38 14 Q-24 6 -12 14 T12 14 T38 14" stroke="#d9c39c" stroke-width="1.4"/>
          <path d="M-30 24 Q-16 18 -4 24 T20 24 T34 22" stroke="#d9c39c" stroke-opacity="0.65" stroke-width="1.1"/>
          <circle cx="0" cy="-34" r="2.2" fill="#d9c39c"/>
          <path d="M0 -30 L0 -14" stroke="#d9c39c" stroke-opacity="0.5" stroke-width="0.9" stroke-dasharray="2 2"/>
        </g>
      `,
    }),
    janeEyre: buildEditorialCoverSvg({
      id: 'jane-eyre',
      bgTop: '#4a2c44',
      bgBottom: '#2d1929',
      accent: '#e5bfb0',
      cream: '#faf0ec',
      subtle: '#21111e',
      seriesLabel: 'VICTORIAN CLASSICS',
      titleLines: ['JANE EYRE'],
      titleFontSize: 25,
      author: 'CHARLOTTE BRONTË',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Gothic lancet arch & candle flame -->
          <path d="M-24 30 V-4 C-24 -22 -10 -34 0 -38 C10 -34 24 -22 24 -4 V30 Z" fill="#e5bfb0" fill-opacity="0.1" stroke="#e5bfb0" stroke-width="1.4"/>
          <path d="M-16 30 V-2 C-16 -16 -6 -25 0 -28 C6 -25 16 -16 16 -2 V30" stroke="#e5bfb0" stroke-opacity="0.45" stroke-width="0.9"/>
          <path d="M0 -14 C6 -5 6 4 0 10 C-6 4 -6 -5 0 -14 Z" fill="#faf0ec" fill-opacity="0.75" stroke="#e5bfb0" stroke-width="1"/>
          <line x1="0" y1="12" x2="0" y2="28" stroke="#e5bfb0" stroke-width="1.3"/>
          <line x1="-28" y1="30" x2="28" y2="30" stroke="#e5bfb0" stroke-width="1.2"/>
        </g>
      `,
    }),
    odyssey: buildEditorialCoverSvg({
      id: 'odyssey',
      bgTop: '#24466b',
      bgBottom: '#162d47',
      accent: '#e4be7e',
      cream: '#f9f2e4',
      subtle: '#0e2033',
      seriesLabel: 'ANCIENT EPICS',
      subtitle: 'HOMER',
      titleLines: ['THE ODYSSEY'],
      titleFontSize: 21.5,
      author: 'HOMER',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Aegean trireme sail & compass star -->
          <path d="M-32 14 Q0 28 32 14 L24 22 H-24 Z" fill="#e4be7e" fill-opacity="0.22" stroke="#e4be7e" stroke-width="1.4"/>
          <line x1="0" y1="16" x2="0" y2="-30" stroke="#f9f2e4" stroke-width="1.4"/>
          <path d="M-24 -18 Q0 -26 24 -18 Q16 -2 22 10 Q0 4 -22 10 Q-16 -2 -24 -18 Z" fill="#f9f2e4" fill-opacity="0.14" stroke="#f9f2e4" stroke-width="1.2"/>
          <path d="M-34 30 Q-18 24 0 30 T34 30" stroke="#e4be7e" stroke-opacity="0.65" stroke-width="1.1"/>
        </g>
      `,
    }),
    wuthering: buildEditorialCoverSvg({
      id: 'wuthering',
      bgTop: '#353c45',
      bgBottom: '#21262c',
      accent: '#cbb59b',
      cream: '#f2eee8',
      subtle: '#171b20',
      seriesLabel: 'MOORLAND CLASSICS',
      titleLines: ['WUTHERING', 'HEIGHTS'],
      titleFontSize: 21.5,
      author: 'EMILY BRONTË',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Wind-swept moorland tree & crescent moon -->
          <path d="M-36 26 Q-12 16 8 22 T38 20" stroke="#cbb59b" stroke-width="1.3"/>
          <path d="M-6 20 C-4 2 2 -10 14 -18" stroke="#f2eee8" stroke-width="1.6"/>
          <path d="M0 4 C10 -2 22 -4 30 -10" stroke="#f2eee8" stroke-width="1.2"/>
          <path d="M-2 8 C-14 0 -22 -4 -28 -2" stroke="#f2eee8" stroke-width="1.1"/>
          <path d="M-20 -26 A 12 12 0 1 0 -8 -14 A 9 9 0 1 1 -20 -26 Z" fill="#cbb59b" fill-opacity="0.8"/>
        </g>
      `,
    }),
    dorian: buildEditorialCoverSvg({
      id: 'dorian',
      bgTop: '#39284f',
      bgBottom: '#231733',
      accent: '#e3c47d',
      cream: '#f7f1e6',
      subtle: '#191024',
      seriesLabel: 'FIN DE SIÈCLE',
      subtitle: 'THE PICTURE OF',
      titleLines: ['DORIAN', 'GRAY'],
      titleFontSize: 24,
      author: 'OSCAR WILDE',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Ornate oval portrait mirror -->
          <ellipse cx="0" cy="-2" rx="22" ry="30" fill="#e3c47d" fill-opacity="0.1" stroke="#e3c47d" stroke-width="2"/>
          <ellipse cx="0" cy="-2" rx="16" ry="24" stroke="#f7f1e6" stroke-opacity="0.5" stroke-width="0.9"/>
          <line x1="-9" y1="-14" x2="7" y2="10" stroke="#f7f1e6" stroke-opacity="0.45" stroke-width="1"/>
          <line x1="-4" y1="-17" x2="10" y2="4" stroke="#f7f1e6" stroke-opacity="0.3" stroke-width="0.8"/>
          <circle cx="0" cy="-35" r="3" fill="#e3c47d"/>
          <circle cx="0" cy="31" r="3" fill="#e3c47d"/>
        </g>
      `,
    }),
    monteCristo: buildEditorialCoverSvg({
      id: 'monte',
      bgTop: '#632828',
      bgBottom: '#3e1717',
      accent: '#e4c385',
      cream: '#faf1e4',
      subtle: '#2c0f0f',
      seriesLabel: 'ADVENTURE CLASSICS',
      subtitle: 'THE COUNT OF',
      titleLines: ['MONTE', 'CRISTO'],
      titleFontSize: 24,
      author: 'ALEXANDRE DUMAS',
      emblemSvg: `
        <g fill="none" stroke-linecap="round" stroke-linejoin="round" transform="scale(0.92)">
          <!-- Crossed fencing rapiers & crown star -->
          <line x1="-26" y1="26" x2="26" y2="-26" stroke="#faf1e4" stroke-width="1.5"/>
          <line x1="26" y1="26" x2="-26" y2="-26" stroke="#faf1e4" stroke-width="1.5"/>
          <path d="M-24 14 L-14 24 M24 14 L14 24" stroke="#e4c385" stroke-width="2"/>
          <circle cx="-27" cy="27" r="3" fill="#e4c385"/>
          <circle cx="27" cy="27" r="3" fill="#e4c385"/>
          <polygon points="0,-34 4,-24 14,-24 6,-18 9,-8 0,-14 -9,-8 -6,-18 -14,-24 -4,-24" fill="#e4c385" fill-opacity="0.28" stroke="#e4c385" stroke-width="1"/>
        </g>
      `,
    }),
  };

  const covers = {
    ...fallbackCovers,
    ...(realCovers
      ? {
          pride: realCovers.pride || fallbackCovers.pride,
          frankenstein: realCovers.frankenstein || fallbackCovers.frankenstein,
          sherlock: realCovers.sherlock || fallbackCovers.sherlock,
          alice: realCovers.alice || fallbackCovers.alice,
          littleWomen: realCovers.littleWomen || fallbackCovers.littleWomen,
        }
      : {}),
  };

  // 2. Chapters (authentic public-domain texts)
  const prideCh0Blocks = [
    { type: 'heading', level: 1, text: 'Chapter I' },
    {
      type: 'paragraph',
      text: 'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.',
    },
    {
      type: 'paragraph',
      text: 'However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.',
    },
    {
      type: 'paragraph',
      text: '“My dear Mr. Bennet,” said his lady to him one day, “have you heard that Netherfield Park is let at last?”',
    },
    {
      type: 'paragraph',
      text: 'Mr. Bennet replied that he had not.',
    },
    {
      type: 'paragraph',
      text: '“But it is,” returned she; “for Mrs. Long has just been here, and she told me all about it.”',
    },
    {
      type: 'paragraph',
      text: 'Mr. Bennet made no answer.',
    },
    {
      type: 'paragraph',
      text: '“Do you not want to know who has taken it?” cried his wife impatiently.',
    },
    {
      type: 'paragraph',
      text: '“You want to tell me, and I have no objection to hearing it.”',
    },
    {
      type: 'paragraph',
      text: 'This was invitation enough.',
    },
    {
      type: 'paragraph',
      text: '“Why, my dear, you must know, Mrs. Long says that Netherfield is taken by a young man of large fortune from the north of England; that he came down on Monday in a chaise and four to see the place, and was so much delighted with it, that he agreed with Mr. Morris immediately; that he is to take possession before Michaelmas, and some of his servants are to be in the house by the end of next week.”',
    },
  ];

  const prideChapters = [
    {
      id: 'demo-pride:0',
      bookId: 'demo-pride',
      index: 0,
      title: 'Chapter I',
      level: 0,
      charCount: prideCh0Blocks.reduce((s, b) => s + b.text.length, 0),
      blocks: prideCh0Blocks,
    },
    {
      id: 'demo-pride:1',
      bookId: 'demo-pride',
      index: 1,
      title: 'Chapter II',
      level: 0,
      charCount: 310,
      blocks: [
        { type: 'heading', level: 1, text: 'Chapter II' },
        {
          type: 'paragraph',
          text: 'Mr. Bennet was among the earliest of those who waited on Mr. Bingley. He had always intended to visit him, though to the last always assuring his wife that he should not go; and till the evening after the visit was paid she had no knowledge of it.',
        },
      ],
    },
    {
      id: 'demo-pride:2',
      bookId: 'demo-pride',
      index: 2,
      title: 'Chapter III',
      level: 0,
      charCount: 280,
      blocks: [
        { type: 'heading', level: 1, text: 'Chapter III' },
        {
          type: 'paragraph',
          text: 'Not all that Mrs. Bennet, however, with the assistance of her five daughters, could ask on the subject, was sufficient to draw from her husband any satisfactory description of Mr. Bingley.',
        },
      ],
    },
    {
      id: 'demo-pride:3',
      bookId: 'demo-pride',
      index: 3,
      title: 'Chapter IV',
      level: 0,
      charCount: 240,
      blocks: [
        { type: 'heading', level: 1, text: 'Chapter IV' },
        {
          type: 'paragraph',
          text: 'When Jane and Elizabeth were alone, the former, who had been cautious in her praise of Mr. Bingley before, expressed to her sister just how very much she admired him.',
        },
      ],
    },
    {
      id: 'demo-pride:4',
      bookId: 'demo-pride',
      index: 4,
      title: 'Chapter V',
      level: 0,
      charCount: 220,
      blocks: [
        { type: 'heading', level: 1, text: 'Chapter V' },
        {
          type: 'paragraph',
          text: 'Within a short walk of Longbourn lived a family with whom the Bennets were particularly intimate. Sir William Lucas had been formerly in trade in Meryton.',
        },
      ],
    },
  ];

  const sherlockCh0Blocks = [
    { type: 'heading', level: 1, text: 'I. A Scandal in Bohemia' },
    {
      type: 'paragraph',
      text: '“Quite so,” he answered, lighting a cigarette, and throwing himself down into an armchair. “You see, but you do not observe. The distinction is clear. For example, you have frequently seen the steps which lead up from the hall to this room.”',
    },
  ];

  const frankCh2Blocks = [
    { type: 'heading', level: 1, text: 'Chapter IV' },
    {
      type: 'paragraph',
      text: 'Learn from me, if not by my precepts, at least by my example, how dangerous is the acquirement of knowledge, and how much happier that man is who believes his native town to be the world, than he who aspires to become greater than his nature will allow.',
    },
  ];

  function makeSingleChapter(bookId, title, paragraph) {
    return {
      id: `${bookId}:0`,
      bookId,
      index: 0,
      title,
      level: 0,
      charCount: title.length + paragraph.length,
      blocks: [
        { type: 'heading', level: 1, text: title },
        { type: 'paragraph', text: paragraph },
      ],
    };
  }

  const otherChapters = [
    {
      id: 'demo-frankenstein:0',
      bookId: 'demo-frankenstein',
      index: 0,
      title: 'Letter I',
      level: 0,
      charCount: 160,
      blocks: [
        { type: 'heading', level: 1, text: 'Letter I' },
        { type: 'paragraph', text: 'You will rejoice to hear that no disaster has accompanied the commencement of an enterprise which you have regarded with such evil forebodings.' },
      ],
    },
    {
      id: 'demo-frankenstein:1',
      bookId: 'demo-frankenstein',
      index: 1,
      title: 'Chapter I',
      level: 0,
      charCount: 140,
      blocks: [
        { type: 'heading', level: 1, text: 'Chapter I' },
        { type: 'paragraph', text: 'I am by birth a Genevese, and my family is one of the most distinguished of that republic.' },
      ],
    },
    {
      id: 'demo-frankenstein:2',
      bookId: 'demo-frankenstein',
      index: 2,
      title: 'Chapter IV',
      level: 0,
      charCount: frankCh2Blocks.reduce((s, b) => s + b.text.length, 0),
      blocks: frankCh2Blocks,
    },
    {
      id: 'demo-sherlock:0',
      bookId: 'demo-sherlock',
      index: 0,
      title: 'I. A Scandal in Bohemia',
      level: 0,
      charCount: sherlockCh0Blocks.reduce((s, b) => s + b.text.length, 0),
      blocks: sherlockCh0Blocks,
    },
    makeSingleChapter(
      'demo-alice',
      'Chapter I. Down the Rabbit-Hole',
      'Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do.',
    ),
    makeSingleChapter(
      'demo-little-women',
      'Chapter One · Playing Pilgrims',
      '“Christmas won’t be Christmas without any presents,” grumbled Jo, lying on the rug.',
    ),
  ];

  // 3. Five classic books metadata (ordered by lastReadAt descending)
  const defaultGroup = isEn ? 'Default' : '默认书架';
  const books = [
    {
      id: 'demo-pride',
      title: 'Pride and Prejudice',
      author: 'Jane Austen',
      description: 'A sparkling comedy of manners following Elizabeth Bennet and Mr. Darcy through Regency England.',
      language: 'en',
      format: 'epub',
      fileName: 'Pride and Prejudice.epub',
      fileSize: 642800,
      coverDataUrl: covers.pride,
      coverTheme: 'emerald',
      totalChapters: prideChapters.length,
      totalChars: 684200,
      toc: prideChapters.map((c) => ({ index: c.index, title: c.title, level: c.level, charCount: c.charCount })),
      group: defaultGroup,
      addedAt: now - 14 * DAY,
      lastReadAt: now - 12 * 60 * 1000,
      progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, pageIndex: 0, percent: 24 },
      readingSeconds: 1620,
      finished: false,
    },
    {
      id: 'demo-frankenstein',
      title: 'Frankenstein',
      author: 'Mary Shelley',
      description: 'The Gothic tale of Victor Frankenstein and the creature born of unchecked scientific ambition.',
      language: 'en',
      format: 'epub',
      fileName: 'Frankenstein.epub',
      fileSize: 486200,
      coverDataUrl: covers.frankenstein,
      coverTheme: 'slate',
      totalChapters: 3,
      totalChars: 438100,
      toc: [
        { index: 0, title: 'Letter I', level: 0, charCount: 160 },
        { index: 1, title: 'Chapter I', level: 0, charCount: 140 },
        { index: 2, title: 'Chapter IV', level: 0, charCount: 260 },
      ],
      group: defaultGroup,
      addedAt: now - 12 * DAY,
      lastReadAt: now - 3 * HOUR,
      progress: { chapterIndex: 2, blockIndex: 1, scrollRatio: 0.35, percent: 42 },
      readingSeconds: 2940,
      finished: false,
    },
    {
      id: 'demo-sherlock',
      title: 'The Adventures of Sherlock Holmes',
      author: 'Arthur Conan Doyle',
      description: 'Twelve classic detective mysteries chronicled by Dr. John Watson from 221B Baker Street.',
      language: 'en',
      format: 'epub',
      fileName: 'The Adventures of Sherlock Holmes.epub',
      fileSize: 598400,
      coverDataUrl: covers.sherlock,
      coverTheme: 'rose',
      totalChapters: 1,
      totalChars: 562400,
      toc: [{ index: 0, title: 'I. A Scandal in Bohemia', level: 0, charCount: 260 }],
      group: defaultGroup,
      addedAt: now - 11 * DAY,
      lastReadAt: now - 18 * HOUR,
      progress: { chapterIndex: 0, blockIndex: 1, scrollRatio: 0.5, percent: 68 },
      readingSeconds: 4320,
      finished: false,
    },
    {
      id: 'demo-alice',
      title: "Alice's Adventures in Wonderland",
      author: 'Lewis Carroll',
      description: 'Alice tumbles down a rabbit hole into a fantastical world of riddles and impossible logic.',
      language: 'en',
      format: 'epub',
      fileName: 'Alices Adventures in Wonderland.epub',
      fileSize: 312900,
      coverDataUrl: covers.alice,
      coverTheme: 'blue',
      totalChapters: 1,
      totalChars: 152800,
      toc: [{ index: 0, title: 'Chapter I. Down the Rabbit-Hole', level: 0, charCount: 220 }],
      group: defaultGroup,
      addedAt: now - 10 * DAY,
      lastReadAt: now - 2 * DAY,
      progress: { chapterIndex: 0, blockIndex: 1, scrollRatio: 1, percent: 100 },
      readingSeconds: 3600,
      finished: true,
    },
    {
      id: 'demo-little-women',
      title: 'Little Women',
      author: 'Louisa May Alcott',
      description: 'The coming-of-age story of Meg, Jo, Beth, and Amy March in nineteenth-century New England.',
      language: 'en',
      format: 'epub',
      fileName: 'Little Women.epub',
      fileSize: 734500,
      coverDataUrl: covers.littleWomen,
      coverTheme: 'amber',
      totalChapters: 1,
      totalChars: 985000,
      toc: [{ index: 0, title: 'Chapter One · Playing Pilgrims', level: 0, charCount: 110 }],
      group: defaultGroup,
      addedAt: now - 9 * DAY,
      lastReadAt: now - 3 * DAY,
      progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 12 },
      readingSeconds: 900,
      finished: false,
    },
  ];

  // 4. Highlights & Thoughts (exact substring offsets!)
  function makeAnnotation({ id, bookId, chapterIndex, chapterTitle, blockIndex, blockText, quote, style, color, thoughts, updatedAt }) {
    const startOffset = blockText.indexOf(quote);
    if (startOffset < 0) {
      throw new Error(`Quote not found in block ${blockIndex} of ${bookId}: ${quote}`);
    }
    return {
      id,
      bookId,
      chapterIndex,
      chapterTitle,
      blockIndex,
      startOffset,
      endOffset: startOffset + quote.length,
      quote,
      style,
      color,
      thoughts,
      createdAt: updatedAt,
      updatedAt,
    };
  }

  const annotations = [
    makeAnnotation({
      id: 'anno-pride-1',
      bookId: 'demo-pride',
      chapterIndex: 0,
      chapterTitle: 'Chapter I',
      blockIndex: 1,
      blockText: prideCh0Blocks[1].text,
      quote: 'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.',
      style: 'highlight',
      color: 'blue',
      updatedAt: now - 25 * 60 * 1000,
      thoughts: [
        {
          id: 'th-pride-1',
          content: isEn
            ? "A razor-sharp ironic opening: framing marriage as a universal law immediately exposes the local gentry's matchmaking anxieties."
            : '开篇反讽极其精妙：看似在陈述一条“举世公认的真理”，实则是在调侃乡绅家庭急于为女儿择婿的世俗心理。',
          createdAt: now - 25 * 60 * 1000,
          updatedAt: now - 25 * 60 * 1000,
          isAi: false,
        },
      ],
    }),
    makeAnnotation({
      id: 'anno-pride-2',
      bookId: 'demo-pride',
      chapterIndex: 0,
      chapterTitle: 'Chapter I',
      blockIndex: 2,
      blockText: prideCh0Blocks[2].text,
      quote: 'this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.',
      style: 'wavy',
      color: 'amber',
      updatedAt: now - 2 * HOUR,
      thoughts: [
        {
          id: 'th-pride-2',
          content: isEn
            ? "Austen uses free indirect discourse to cast a wealthy bachelor as 'rightful property', turning romance into Regency economics."
            : '奥斯汀借自由间接引语将“合法财产（rightful property）”这一法律词汇挪用至婚姻市场，一针见血地勾勒出十九世纪乡绅阶层的婚恋经济学。',
          createdAt: now - 2 * HOUR,
          updatedAt: now - 2 * HOUR,
          isAi: true,
        },
      ],
    }),
    makeAnnotation({
      id: 'anno-sherlock-1',
      bookId: 'demo-sherlock',
      chapterIndex: 0,
      chapterTitle: 'I. A Scandal in Bohemia',
      blockIndex: 1,
      blockText: sherlockCh0Blocks[1].text,
      quote: 'You see, but you do not observe. The distinction is clear.',
      style: 'highlight',
      color: 'green',
      updatedAt: now - 18 * HOUR,
      thoughts: [
        {
          id: 'th-sherlock-1',
          content: isEn
            ? 'Holmes draws the line between passive seeing and active observation — attention itself filters signal from noise.'
            : '“看见”与“观察”的分水岭，正是福尔摩斯演绎法的起点：注意力本身就是筛选有效信息的能力。',
          createdAt: now - 18 * HOUR,
          updatedAt: now - 18 * HOUR,
          isAi: false,
        },
      ],
    }),
    makeAnnotation({
      id: 'anno-frank-1',
      bookId: 'demo-frankenstein',
      chapterIndex: 2,
      chapterTitle: 'Chapter IV',
      blockIndex: 1,
      blockText: frankCh2Blocks[1].text,
      quote: 'Learn from me, if not by my precepts, at least by my example, how dangerous is the acquirement of knowledge',
      style: 'underline',
      color: 'purple',
      updatedAt: now - 2 * DAY,
      thoughts: [
        {
          id: 'th-frank-1',
          content: isEn
            ? 'Promethean ambition without ethical boundaries: the creator becomes captive to his own creation.'
            : '普罗米修斯式的野心与敬畏：当科学探索失去伦理边界，创造者便会反被自己的造物所困。',
          createdAt: now - 2 * DAY,
          updatedAt: now - 2 * DAY,
          isAi: false,
        },
      ],
    }),
  ];

  // 5. Bilingual Translation & Study Annotations for Pride and Prejudice Chapter 0
  const prideCh0 = prideChapters[0];
  const prideCh0Source = chapterSource(prideCh0);
  const prideCh0Sig = chapterSignature(prideCh0Source);
  const pridePrefixLen = Array.from('demo-pride').length;
  const translationLanguage = isEn ? 'fr' : 'zh-CN';

  const prideCh0Translation = {
    signature: prideCh0Sig,
    engine: 'llm',
    promptVersion: 2,
    updatedAt: now - 15 * 60 * 1000,
    paragraphs: isEn
      ? {
          0: 'Chapitre I',
          1: 'C’est une vérité universellement reconnue qu’un célibataire pourvu d’une belle fortune doit avoir envie de se marier.',
          2: 'Si peu que l’on connaisse les sentiments ou les vues d’un tel homme lorsqu’il arrive dans un nouveau voisinage, cette vérité est si bien ancrée dans l’esprit des familles environnantes qu’il est aussitôt considéré comme la propriété légitime de l’une ou l’autre de leurs filles.',
          3: '« Mon cher M. Bennet, lui dit un jour sa femme, avez-vous entendu dire que Netherfield Park est enfin loué ? »',
          4: 'M. Bennet répondit que non.',
          5: '« Eh bien si, reprit-elle ; car Mme Long vient de passer et m’a tout raconté. »',
          6: 'M. Bennet ne répondit rien.',
          7: '« Ne voulez-vous donc pas savoir qui l’a loué ? » s’écria sa femme avec impatience.',
          8: '« Vous avez envie de me le dire, et je ne vois aucun inconvénient à vous écouter. »',
          9: 'C’était une invitation suffisante.',
          10: '« Eh bien, mon cher, sachez que Mme Long dit que Netherfield a été loué par un jeune homme d’une grande fortune venu du nord de l’Angleterre ; qu’il est arrivé lundi en voiture à quatre chevaux pour visiter le domaine, qu’il en a été si ravi qu’il a aussitôt conclu l’affaire avec M. Morris ; qu’il doit en prendre possession avant la Saint-Michel et que quelques-uns de ses domestiques arriveront dès la fin de la semaine prochaine. »',
        }
      : {
          0: '第一章',
          1: '凡是有钱的单身汉，总想娶位太太，这已经成了一条举世公认的真理。',
          2: '这样的单身汉每逢新搬到一个地方，四邻八舍虽然完全不了解他的性情见解，却早已把这条真理铭记在心，认定他理所当然是自家某个女儿的囊中之物。',
          3: '“我亲爱的班纳特先生，”有一天他太太对他说，“你听说没有，尼日斐庄园终于租出去了？”',
          4: '班纳特先生回答说他没有听说。',
          5: '“可确确实实租出去了，”她接着说，“因为朗太太刚才来过，把这件事从头到尾都告诉我了。”',
          6: '班纳特先生没有答话。',
          7: '“难道你不想知道是谁租下了它吗？”他太太不耐烦地嚷道。',
          8: '“是你想告诉我，我可不反对听一听。”',
          9: '这句话就足以打开她的话匣子了。',
          10: '“哎呀，亲爱的，你一定要听听。朗太太说，租下尼日斐庄园的是英格兰北部一位家财万贯的年轻绅士；他星期一坐着四匹马拉的马车来看房子，看了之后欢喜极了，当场就同莫里斯先生谈妥了；他打算在米迦勒节前搬进来，下周末就会先派几个仆人来打点。”',
        },
  };

  function emptyStudyParagraph(text) {
    return {
      textHash: hashStudyText(text),
      difficultWords: [],
      keywords: [],
      grammar: [],
      features: { words: true, keywords: true, grammar: true },
    };
  }

  const prideCh0Study = isEn
    ? {
        signature: prideCh0Sig,
        version: 2,
        explanationLanguage: 'English',
        updatedAt: now - 15 * 60 * 1000,
        paragraphs: {
          0: emptyStudyParagraph(prideCh0Blocks[0].text),
          1: {
            textHash: hashStudyText(prideCh0Blocks[1].text),
            difficultWords: [
              {
                term: 'acknowledged',
                translation: 'widely accepted',
                phonetic: '/əkˈnɒlɪdʒd/',
                partOfSpeech: 'adj.',
                meaning: 'recognized or accepted as true by general consensus',
                note: '"universally acknowledged" establishes a mock-solemn ironic tone',
              },
              {
                term: 'in possession of',
                translation: 'owning',
                partOfSpeech: 'phr.',
                meaning: 'holding or owning wealth, property, or status',
              },
              {
                term: 'in want of',
                translation: 'in need of',
                partOfSpeech: 'phr.',
                meaning: 'lacking or seeking; a classic Regency English idiom',
              },
            ],
            keywords: [
              {
                term: 'good fortune',
                translation: 'ample wealth',
                explanation: 'Substantial inherited income — the centerpiece of Regency marriage prospects.',
              },
            ],
            grammar: [
              {
                sentence: prideCh0Blocks[1].text,
                pattern: 'Dummy "It" + appositive "that"-clause',
                structure: 'It is a truth + participial phrase + that-clause',
                explanation: 'Uses a formal aphoristic frame ("It is a truth...") to deliver social satire with deadpan authority.',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          2: {
            textHash: hashStudyText(prideCh0Blocks[2].text),
            difficultWords: [
              {
                term: 'neighbourhood',
                translation: 'local community',
                phonetic: '/ˈneɪbəhʊd/',
                partOfSpeech: 'n.',
                meaning: 'the surrounding parish and social circle of landed gentry',
              },
              {
                term: 'rightful property',
                translation: 'entitled claim',
                partOfSpeech: 'n. phr.',
                meaning: 'legal ownership metaphorically applied to eligible bachelors',
              },
            ],
            keywords: [
              {
                term: 'surrounding families',
                translation: 'nearby gentry',
                explanation: 'Highlights the tight-knit rural society watching every eligible newcomer.',
              },
            ],
            grammar: [
              {
                sentence: prideCh0Blocks[2].text,
                pattern: 'Concessive "However..." + "so...that" result clause',
                structure: 'However + adv. + past participle + subject + verb, main clause so...that...',
                explanation: 'Contrasts total ignorance of the man’s character with the families’ absolute certainty about his matrimonial destiny.',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          3: {
            textHash: hashStudyText(prideCh0Blocks[3].text),
            difficultWords: [
              {
                term: 'let',
                translation: 'rented out',
                phonetic: '/let/',
                partOfSpeech: 'v.',
                meaning: '(British English) leased or rented out to a tenant',
              },
            ],
            keywords: [
              {
                term: 'Netherfield Park',
                translation: 'country estate',
                explanation: 'The grand estate leased by Mr. Bingley, setting the novel’s plot in motion.',
              },
            ],
            grammar: [],
            features: { words: true, keywords: true, grammar: true },
          },
          4: emptyStudyParagraph(prideCh0Blocks[4].text),
          5: emptyStudyParagraph(prideCh0Blocks[5].text),
          6: emptyStudyParagraph(prideCh0Blocks[6].text),
          7: {
            textHash: hashStudyText(prideCh0Blocks[7].text),
            difficultWords: [
              {
                term: 'impatiently',
                translation: 'eagerly',
                phonetic: '/ɪmˈpeɪʃntli/',
                partOfSpeech: 'adv.',
                meaning: 'with restless eagerness or mild irritation',
              },
            ],
            keywords: [],
            grammar: [],
            features: { words: true, keywords: true, grammar: true },
          },
          8: {
            textHash: hashStudyText(prideCh0Blocks[8].text),
            difficultWords: [
              {
                term: 'objection',
                translation: 'opposition',
                phonetic: '/əbˈdʒekʃn/',
                partOfSpeech: 'n.',
                meaning: 'a reason to oppose; "have no objection to + -ing" means being willing to allow something',
              },
            ],
            keywords: [],
            grammar: [
              {
                sentence: prideCh0Blocks[8].text,
                pattern: 'have no objection to + gerund',
                structure: 'Subject + have no objection to + gerund phrase',
                explanation: 'A dry, polite understatement signaling Mr. Bennet’s amused willingness to let his wife continue.',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          9: emptyStudyParagraph(prideCh0Blocks[9].text),
          10: emptyStudyParagraph(prideCh0Blocks[10].text),
        },
      }
    : {
        signature: prideCh0Sig,
        version: 2,
        explanationLanguage: '简体中文',
        updatedAt: now - 15 * 60 * 1000,
        paragraphs: {
          0: emptyStudyParagraph(prideCh0Blocks[0].text),
          1: {
            textHash: hashStudyText(prideCh0Blocks[1].text),
            difficultWords: [
              {
                term: 'acknowledged',
                translation: '公认的',
                phonetic: '/əkˈnɒlɪdʒd/',
                partOfSpeech: 'adj.',
                meaning: '被普遍承认或公认的',
                note: 'universally acknowledged 为反讽式庄重措辞',
              },
              {
                term: 'in possession of',
                translation: '拥有',
                partOfSpeech: 'phr.',
                meaning: '占有、拥有（财产、品质等）',
              },
              {
                term: 'in want of',
                translation: '急需、想求得',
                partOfSpeech: 'phr.',
                meaning: '需要、渴望得到（古典英语高频搭配）',
              },
            ],
            keywords: [
              {
                term: 'good fortune',
                translation: '丰厚家产',
                explanation: '十九世纪英国乡绅婚姻考量中的核心经济条件。',
              },
            ],
            grammar: [
              {
                sentence: prideCh0Blocks[1].text,
                pattern: '形式主语 It + that 同位语从句',
                structure: 'It is a truth + 过去分词短语 + that 同位语从句',
                explanation: 'It 作形式主语，that 引导同位语从句解释 truth 的具体内容，营造箴言般的反讽语调。',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          2: {
            textHash: hashStudyText(prideCh0Blocks[2].text),
            difficultWords: [
              {
                term: 'neighbourhood',
                translation: '邻里社区',
                phonetic: '/ˈneɪbəhʊd/',
                partOfSpeech: 'n.',
                meaning: '邻近地区；当地乡绅社交圈',
              },
              {
                term: 'rightful property',
                translation: '理所当然的归属',
                partOfSpeech: 'n. phr.',
                meaning: '合法财产；此处借法律术语讽刺婚恋功利观',
              },
            ],
            keywords: [
              {
                term: 'surrounding families',
                translation: '周边乡绅家庭',
                explanation: '交代小说所处的封闭乡村社交场域与舆论压力。',
              },
            ],
            grammar: [
              {
                sentence: prideCh0Blocks[2].text,
                pattern: 'However 让步状语从句 + so…that 结果从句',
                structure: 'However + 副词 + 过去分词 + 主语 + 动词, 主句 so…that 结果从句',
                explanation: '前半句让步说明“对其性情一无所知”，后半句以 so…that 递进揭示众人早有定见，反差鲜明。',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          3: {
            textHash: hashStudyText(prideCh0Blocks[3].text),
            difficultWords: [
              {
                term: 'let',
                translation: '出租',
                phonetic: '/let/',
                partOfSpeech: 'v.',
                meaning: '（英式英语）把房屋或庄园租出去',
              },
            ],
            keywords: [
              {
                term: 'Netherfield Park',
                translation: '尼日斐庄园',
                explanation: '宾利先生租下的庄园，也是全书情节展开的关键舞台。',
              },
            ],
            grammar: [],
            features: { words: true, keywords: true, grammar: true },
          },
          4: emptyStudyParagraph(prideCh0Blocks[4].text),
          5: emptyStudyParagraph(prideCh0Blocks[5].text),
          6: emptyStudyParagraph(prideCh0Blocks[6].text),
          7: {
            textHash: hashStudyText(prideCh0Blocks[7].text),
            difficultWords: [
              {
                term: 'impatiently',
                translation: '不耐烦地',
                phonetic: '/ɪmˈpeɪʃntli/',
                partOfSpeech: 'adv.',
                meaning: '焦躁地、迫不及待地',
              },
            ],
            keywords: [],
            grammar: [],
            features: { words: true, keywords: true, grammar: true },
          },
          8: {
            textHash: hashStudyText(prideCh0Blocks[8].text),
            difficultWords: [
              {
                term: 'objection',
                translation: '异议、反对',
                phonetic: '/əbˈdʒekʃn/',
                partOfSpeech: 'n.',
                meaning: '反对的理由；have no objection to doing 表示“不介意做某事”',
              },
            ],
            keywords: [],
            grammar: [
              {
                sentence: prideCh0Blocks[8].text,
                pattern: 'have no objection to + 动名词',
                structure: '主语 + have no objection to + 动名词短语',
                explanation: '介词 to 后接动名词 hearing，委婉幽默地表达“我愿意听你说”。',
              },
            ],
            features: { words: true, keywords: true, grammar: true },
          },
          9: emptyStudyParagraph(prideCh0Blocks[9].text),
          10: emptyStudyParagraph(prideCh0Blocks[10].text),
        },
      };

  // 6. AI Settings (prevents ai_unconfigured banners)
  const aiSettings = {
    chatProvider: 'openai-api',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-demo-plip-key',
    model: 'gpt-5-mini',
    savedChatProviders: {
      'openai-api': {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-demo-plip-key',
        model: 'gpt-5-mini',
      },
    },
    embeddingEnabled: false,
    embeddingPreset: 'none',
    embeddingBaseUrl: '',
    embeddingApiKey: '',
    embeddingModel: '',
  };

  // 7. AI Assistant Conversation (`localStorage['plip.reader.agent-conversations.v1']`)
  const agentConversations = [
    {
      id: 'conv-pride-irony',
      title: isEn ? 'Irony in Pride & Prejudice Ch. 1' : '《傲慢与偏见》开篇反讽赏析',
      createdAt: now - 18 * 60 * 1000,
      updatedAt: now - 16 * 60 * 1000,
      messages: [
        {
          id: 'msg-u1',
          role: 'user',
          content: isEn
            ? 'How does Jane Austen establish the contrast between Mr. and Mrs. Bennet through dialogue in Chapter I?'
            : '简·奥斯汀在《傲慢与偏见》第一章是如何用对话建立班纳特夫妇的人物反差的？',
          createdAt: now - 18 * 60 * 1000,
        },
        {
          id: 'msg-a1',
          role: 'assistant',
          content: isEn
            ? [
                'Austen builds the contrast in just a few brisk exchanges [1]:',
                '',
                '- **Mrs. Bennet (eager & restless):** Opens with news of Netherfield Park and immediately presses her husband ("Do you not want to know who has taken it?"), revealing her fixation on marrying off their daughters [2].',
                '- **Mr. Bennet (dry & teasing):** Answers with deadpan brevity and silence, then gently mocks her urgency ("You want to tell me, and I have no objection to hearing it.") [2].',
              ].join('\n')
            : [
                '奥斯汀借几轮紧凑对话，寥寥数语便立住了班纳特夫妇的性格反差 [1]：',
                '',
                '- **班纳特太太（热切急躁）**：开场抛出庄园出租的消息，见丈夫沉默便急切追问 “Do you not want to know who has taken it?”，显露对体面婚事的强烈执念 [2]。',
                '- **班纳特先生（冷静戏谑）**：以简短否认与沉默克制回应，再用 “You want to tell me, and I have no objection to hearing it.” 轻巧调侃妻子的倾诉欲 [2]。',
              ].join('\n'),
          steps: isEn
            ? [
                {
                  id: 'step-1',
                  toolName: 'search_books',
                  toolLabel: 'Search library',
                  argsSummary: '"Pride and Prejudice" Bennet dialogue',
                  resultSummary: 'Matched 2 passages in Pride and Prejudice · Chapter I',
                  status: 'done',
                  durationMs: 380,
                },
                {
                  id: 'step-2',
                  toolName: 'read_chapter_excerpt',
                  toolLabel: 'Read chapter excerpt',
                  argsSummary: 'Chapter I · blocks 1–9',
                  resultSummary: 'Loaded the opening aphorism and the Bennets’ dialogue',
                  status: 'done',
                  durationMs: 240,
                },
              ]
            : [
                {
                  id: 'step-1',
                  toolName: 'search_books',
                  toolLabel: '检索书库原著',
                  argsSummary: 'Pride and Prejudice · Chapter I · Bennet',
                  resultSummary: '命中《Pride and Prejudice》Chapter I 等 2 处原文段落',
                  status: 'done',
                  durationMs: 380,
                },
                {
                  id: 'step-2',
                  toolName: 'read_chapter_excerpt',
                  toolLabel: '读取章节原文',
                  argsSummary: 'Pride and Prejudice · Chapter I (blocks 1–9)',
                  resultSummary: '已读取开篇名句与班纳特夫妇对话原文',
                  status: 'done',
                  durationMs: 240,
                },
              ],
          actionsTaken: isEn ? ['Retrieved 2 source passages'] : ['已检索 2 处原著段落'],
          citations: [
            {
              chunkId: 'demo-pride:0:1',
              bookId: 'demo-pride',
              bookTitle: 'Pride and Prejudice',
              chapterIndex: 0,
              chapterTitle: 'Chapter I',
              blockStart: 1,
              blockEnd: 2,
              content: prideCh0Blocks[1].text + ' ' + prideCh0Blocks[2].text,
              snippet: 'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. However little known the feelings or views of such a man may be…',
              score: 0.94,
              bm25Score: 0.92,
              vectorScore: 0.95,
              matchMode: 'hybrid',
              matchedTerms: ['truth', 'fortune', 'neighbourhood'],
              source: {
                blockIndex: 1,
                startOffset: 0,
                quote: prideCh0Blocks[1].text,
              },
            },
            {
              chunkId: 'demo-pride:0:7',
              bookId: 'demo-pride',
              bookTitle: 'Pride and Prejudice',
              chapterIndex: 0,
              chapterTitle: 'Chapter I',
              blockStart: 7,
              blockEnd: 9,
              content: `${prideCh0Blocks[7].text} ${prideCh0Blocks[8].text} ${prideCh0Blocks[9].text}`,
              snippet: '“Do you not want to know who has taken it?” cried his wife impatiently. “You want to tell me, and I have no objection to hearing it.” This was invitation enough.',
              score: 0.91,
              bm25Score: 0.89,
              vectorScore: 0.92,
              matchMode: 'hybrid',
              matchedTerms: ['Mr. Bennet', 'impatiently', 'objection'],
              source: {
                blockIndex: 7,
                startOffset: 0,
                quote: prideCh0Blocks[7].text,
              },
            },
          ],
          createdAt: now - 16 * 60 * 1000,
        },
      ],
    },
  ];

  // 9. Installed External Plugin record for `plip.zlib` (matches packages/plugins/plip.zlib-1.0.3.plipx)
  const zlibPluginRecord = {
    id: 'plip.zlib',
    enabled: true,
    installedAt: now - 4 * DAY,
    entryCode: 'export default {};',
    iconDataUrl:
      'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjEuNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJtMjEgMjEtNS4xOTctNS4xOTdtMCAwQTcuNSA3LjUgMCAxIDAgNS4xOTYgNS4xOTZhNy41IDcuNSAwIDAgMCAxMC42MDcgMTAuNjA3WiIvPjwvc3ZnPg==',
    manifest: {
      id: 'plip.zlib',
      name: 'zlib Source',
      version: '1.0.3',
      minAppVersion: '1.0.2',
      platforms: ['desktop', 'android', 'ios', 'web'],
      capabilities: ['book-search', 'book-download'],
      domains: [
        'z-lib.by',
        'z-library.ec',
        'z-library.website',
        'z-lib.gd',
        'z-lib.gl',
        'z-library.qa',
        'zlib.bz',
        'z-library.sk',
        'z-lib.sk',
        '1lib.sk',
      ],
      assetDomains: ['*.cdn-zlib.sk'],
      auth: {
        type: 'form',
        fields: [
          { name: 'email', type: 'email', label: 'email' },
          { name: 'password', type: 'password', label: 'password' },
        ],
      },
      locales: {
        'zh-CN': {
          name: 'zlib 书源',
          navLabel: 'zlib',
          description: '搜索并导入 Z-Library 电子书',
          email: '邮箱',
          password: '密码',
        },
        'zh-TW': {
          name: 'zlib 書源',
          navLabel: 'zlib',
          description: '搜尋並匯入 Z-Library 電子書',
          email: '電子郵件',
          password: '密碼',
        },
        en: {
          name: 'zlib Source',
          navLabel: 'zlib',
          description: 'Search and import ebooks from Z-Library',
          email: 'Email',
          password: 'Password',
        },
        ja: {
          name: 'zlib ソース',
          navLabel: 'zlib',
          description: 'Z-Library の電子書籍を検索してインポートします',
          email: 'メールアドレス',
          password: 'パスワード',
        },
      },
      entry: 'index.js',
      icon: 'icon.svg',
    },
  };

  return {
    now,
    locale,
    translationLanguage,
    books,
    chapters: [...prideChapters, ...otherChapters],
    annotations,
    aiSettings,
    agentConversations,
    zlibPluginRecord,
    kvKeys: {
      translationPrefs: `book_translation_v1:${pridePrefixLen}:demo-pride:preferences`,
      translationCh0: `book_translation_v1:${pridePrefixLen}:demo-pride:${translationLanguage}:0`,
      studyPrefs: `book_study_v1:${pridePrefixLen}:demo-pride:preferences`,
      studyCh0: `book_study_v1:${pridePrefixLen}:demo-pride:source:${locale}:0`,
    },
    prideCh0Translation,
    prideCh0Study,
  };
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency CDP client over Node 22 native WebSocket
// ---------------------------------------------------------------------------

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', resolveOpen, { once: true });
      this.ws.addEventListener('error', (err) => rejectOpen(new Error(`CDP WS error: ${err?.message || err}`)), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(eventName, fn) {
    if (!this.listeners.has(eventName)) this.listeners.set(eventName, new Set());
    this.listeners.get(eventName).add(fn);
    return () => this.listeners.get(eventName)?.delete(fn);
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateJs, timeoutMs = 15000, pollMs = 100) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval(`Boolean((() => { ${predicateJs} })())`);
      if (val) return;
      await sleep(pollMs);
    }
    throw new Error(`Timed out waiting for condition: ${predicateJs.slice(0, 140)}`);
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

// ---------------------------------------------------------------------------
// Image post-processing: exact Lanczos resize via Pillow + WebP via cwebp
// ---------------------------------------------------------------------------

function processScreenshot({ pngBuffer, outPath, targetWidth, targetHeight, format }) {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'plip-img-'));
  try {
    const rawPng = join(tmpDir, 'raw.png');
    const resizedPng = join(tmpDir, 'resized.png');
    writeFileSync(rawPng, pngBuffer);

    execFileSync(
      'python3',
      [
        '-c',
        `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGB')
tw, th = int(sys.argv[3]), int(sys.argv[4])
if im.size != (tw, th):
    im = im.resize((tw, th), Image.Resampling.LANCZOS)
im.save(sys.argv[2], format='PNG', optimize=True)
        `.trim(),
        rawPng,
        resizedPng,
        String(targetWidth),
        String(targetHeight),
      ],
      { stdio: 'inherit' },
    );

    if (format === 'webp') {
      execFileSync(CWEBP_BIN, ['-quiet', '-q', '88', '-m', '6', resizedPng, '-o', outPath], {
        stdio: 'inherit',
      });
    } else {
      copyFileSync(resizedPng, outPath);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Browser seeding helpers
// ---------------------------------------------------------------------------

async function seedAppStorage(cdp, dataset, options) {
  const {
    locale = 'zh-CN',
    readerSettings,
    translationPrefs,
    studyPrefs,
    installZlib = false,
  } = options;

  const payload = {
    now: dataset.now,
    locale,
    books: dataset.books,
    chapters: dataset.chapters,
    annotations: dataset.annotations,
    aiSettings: dataset.aiSettings,
    agentConversations: dataset.agentConversations,
    zlibPluginRecord: installZlib ? dataset.zlibPluginRecord : null,
    kvEntries: [
      { key: 'reader_settings', value: readerSettings },
      { key: 'ai_settings', value: dataset.aiSettings },
      { key: 'default_translation_preferences_v1', value: { language: dataset.translationLanguage, autoShow: false, engine: 'llm' } },
      { key: dataset.kvKeys.translationPrefs, value: translationPrefs },
      { key: dataset.kvKeys.translationCh0, value: dataset.prideCh0Translation },
      { key: dataset.kvKeys.studyPrefs, value: studyPrefs },
      { key: dataset.kvKeys.studyCh0, value: dataset.prideCh0Study },
    ],
  };

  await cdp.eval(`(async (data) => {
    // 1. localStorage
    localStorage.clear();
    localStorage.setItem('plip.pwa.install-dismissed-at', String(data.now));
    localStorage.setItem('plip.interface-language', data.locale);
    localStorage.setItem('plip.builtin-plugins.v1', JSON.stringify({ notes: true, ai: true }));
    localStorage.setItem('plip.plugin.sources.v1', '[]');
    // Prevent auto-reinstalling bundled web source plugins when showcasing clean core nav
    localStorage.setItem('plip.default-web-plugins.seeded.v1', JSON.stringify(['plip.zlib']));
    localStorage.setItem('plip.reader.agent-conversations.v1', JSON.stringify(data.agentConversations));
    localStorage.setItem('plip-webdav-draft-v1', JSON.stringify({
      url: 'https://dav.example.com/plip/',
      remotePath: '/Plip',
      username: 'reader@example.com',
      bypassProxy: false,
    }));

    // 2. IndexedDB plip-db (v4)
    function openPlipDb() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('plip-db', 4);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('chapters')) {
            const s = db.createObjectStore('chapters', { keyPath: 'id' });
            s.createIndex('bookId', 'bookId', { unique: false });
          }
          if (!db.objectStoreNames.contains('collections')) db.createObjectStore('collections', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('annotations')) {
            const s = db.createObjectStore('annotations', { keyPath: 'id' });
            s.createIndex('bookId', 'bookId', { unique: false });
          }
          if (!db.objectStoreNames.contains('bookmarks')) {
            const s = db.createObjectStore('bookmarks', { keyPath: 'id' });
            s.createIndex('bookId', 'bookId', { unique: false });
          }
          if (!db.objectStoreNames.contains('ai_chats')) db.createObjectStore('ai_chats', { keyPath: 'bookId' });
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('original_pdfs')) db.createObjectStore('original_pdfs');
          if (!db.objectStoreNames.contains('original_files')) db.createObjectStore('original_files', { keyPath: 'bookId' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    const db = await openPlipDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['books', 'chapters', 'annotations', 'bookmarks', 'collections', 'kv'], 'readwrite');
      for (const name of ['books', 'chapters', 'annotations', 'bookmarks', 'collections', 'kv']) {
        tx.objectStore(name).clear();
      }
      for (const book of data.books) tx.objectStore('books').put(book);
      for (const ch of data.chapters) tx.objectStore('chapters').put(ch);
      for (const anno of data.annotations) tx.objectStore('annotations').put(anno);
      for (const kv of data.kvEntries) tx.objectStore('kv').put(kv);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();

    // 3. IndexedDB plip_web_plugins_v1 (v1)
    function openPluginDb() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('plip_web_plugins_v1', 1);
        req.onupgradeneeded = () => {
          const pdb = req.result;
          if (!pdb.objectStoreNames.contains('plugins')) pdb.createObjectStore('plugins', { keyPath: 'id' });
          if (!pdb.objectStoreNames.contains('kv')) pdb.createObjectStore('kv');
          if (!pdb.objectStoreNames.contains('credentials')) pdb.createObjectStore('credentials', { keyPath: 'pluginId' });
          if (!pdb.objectStoreNames.contains('secrets')) pdb.createObjectStore('secrets');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    const pdb = await openPluginDb();
    await new Promise((resolve, reject) => {
      const tx = pdb.transaction(['plugins', 'kv', 'credentials', 'secrets'], 'readwrite');
      for (const name of ['plugins', 'kv', 'credentials', 'secrets']) {
        tx.objectStore(name).clear();
      }
      if (data.zlibPluginRecord) {
        tx.objectStore('plugins').put(data.zlibPluginRecord);
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    pdb.close();
  })(${JSON.stringify(payload)})`);
}

async function setViewport(cdp, { width, height, deviceScaleFactor = 2, mobile = false }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
  await cdp.send(
    'Emulation.setTouchEmulationEnabled',
    mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
  );
}

async function navigateFresh(cdp, url) {
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(120);
  const loaded = new Promise((resolveLoad) => {
    const off = cdp.on('Page.loadEventFired', () => {
      off();
      resolveLoad();
    });
  });
  await cdp.send('Page.navigate', { url });
  await loaded;
  await cdp.eval(`document.fonts ? document.fonts.ready : Promise.resolve()`);
  await sleep(350);
}

async function waitImagesDecoded(cdp) {
  await cdp.eval(`(async () => {
    const imgs = Array.from(document.querySelectorAll('img'));
    await Promise.all(imgs.map((img) => {
      if (img.complete && img.naturalWidth > 0) return Promise.resolve();
      return new Promise((r) => {
        img.addEventListener('load', r, { once: true });
        img.addEventListener('error', r, { once: true });
        setTimeout(r, 2000);
      });
    }));
  })()`);
}

async function openPrideAndPrejudice(cdp) {
  await cdp.eval(`(() => {
    const card = document.querySelector('button[aria-label*="Pride and Prejudice"], [role="button"][aria-label*="Pride and Prejudice"]');
    if (!card) throw new Error('Could not find Pride and Prejudice card on bookshelf');
    card.click();
  })()`);
}

async function applyMacOverlayChrome(cdp, mode) {
  await cdp.eval(`((mode) => {
    document.getElementById('plip-mac-overlay-lights')?.remove();
    document.getElementById('plip-mac-overlay-spacer')?.remove();
    document.getElementById('plip-mac-overlay-style')?.remove();

    const style = document.createElement('style');
    style.id = 'plip-mac-overlay-style';
    if (mode === 'reader') {
      style.textContent = [
        'header.plip-reader-chrome > div { padding-left: 80px !important; }',
        'header.plip-reader-chrome .plip-nav-back { margin-left: 0 !important; }',
      ].join('\\n');
    } else {
      style.textContent = '';
    }
    document.head.appendChild(style);

    if (mode === 'workspace') {
      const rail = document.querySelector('aside.plip-workspace-rail');
      const brand = rail?.querySelector('.plip-rail-brand');
      if (rail && brand) {
        const spacer = document.createElement('div');
        spacer.id = 'plip-mac-overlay-spacer';
        spacer.style.height = '28px';
        spacer.style.flexShrink = '0';
        rail.insertBefore(spacer, brand);
      }
    }

    const lights = document.createElement('div');
    lights.id = 'plip-mac-overlay-lights';
    lights.setAttribute('aria-hidden', 'true');
    lights.style.cssText = [
      'position: fixed',
      'left: 14px',
      'top: ' + (mode === 'reader' ? '16px' : '14px'),
      'z-index: 9999',
      'display: flex',
      'align-items: center',
      'gap: 8px',
      'pointer-events: none',
    ].join(';');

    for (const color of ['#ff5f57', '#febc2e', '#28c840']) {
      const dot = document.createElement('span');
      dot.style.cssText = [
        'width: 12px',
        'height: 12px',
        'border-radius: 9999px',
        'display: block',
        'background: ' + color,
        'box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.14)',
      ].join(';');
      lights.appendChild(dot);
    }

    document.body.appendChild(lights);
  })(${JSON.stringify(mode)})`);
  await sleep(120);
}

async function assertNoChineseLeakage(cdp, shotLabel) {
  const matches = await cdp.eval(`(() => {
    const txt = document.body.innerText || '';
    return Array.from(new Set(txt.match(/[\\u4e00-\\u9fff]+/g) || []));
  })()`);
  if (Array.isArray(matches) && matches.length > 0) {
    throw new Error(`Chinese text leaked into English shot ${shotLabel}: ${matches.join(', ')}`);
  }
}

async function capturePng(cdp) {
  await sleep(250);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
  });
  return Buffer.from(data, 'base64');
}

// ---------------------------------------------------------------------------
// Main orchestration
// ---------------------------------------------------------------------------

async function startVitePreview(port) {
  const proc = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 20_000;
  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`vite preview exited early (${proc.exitCode}): ${stderrBuf}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return { proc, url };
    } catch {
      // Wait for server startup
    }
    await sleep(150);
  }
  proc.kill('SIGTERM');
  throw new Error(`Timed out waiting for vite preview on ${url}`);
}

async function startChromeHeadless(userDataDir) {
  const proc = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu-sandbox',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    let stderr = '';
    const timer = setTimeout(() => {
      rejectWs(new Error(`Chrome CDP startup timed out. stderr:\n${stderr}`));
    }, 20_000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolveWs(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectWs(new Error(`Chrome exited early (${code}). stderr:\n${stderr}`));
    });
  });

  const httpBase = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const targetsRes = await fetch(`${httpBase}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Could not find Chrome page target websocket URL');
  }
  return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl };
}

async function captureLocaleDesktopSet(
  cdp,
  baseUrl,
  locale,
  { baseReaderSettings, disabledStudyPrefs, activeStudyPrefs },
) {
  const isEn = locale === 'en';
  const suffix = isEn ? '-en' : '';
  const tag = isEn ? 'en' : 'zh-CN';
  const dataset = buildDemoDataset(locale);
  const trLang = dataset.translationLanguage;

  // 1. Desktop Bookshelf (1600 x 1000 — exact 16:10) + PWA wide copy (zh-CN) or README PNG (en)
  console.log(`  [${tag} 1/7] Capturing desktop bookshelf (1600x1000${isEn ? ' + 2240x1400 README PNG' : ' + PWA wide'})...`);
  await seedAppStorage(cdp, dataset, {
    locale,
    readerSettings: baseReaderSettings,
    translationPrefs: { language: trLang, visible: false, showSavedTranslations: false },
    studyPrefs: disabledStudyPrefs,
    installZlib: false,
  });
  await setViewport(cdp, { width: 1120, height: 700, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/shelf`);
  await cdp.waitFor(
    isEn
      ? `return (document.body.innerText || '').includes('Library') && document.querySelectorAll('.plip-book-cover').length >= 5;`
      : `return document.querySelectorAll('.plip-book-cover').length >= 5;`,
  );
  await waitImagesDecoded(cdp);
  await applyMacOverlayChrome(cdp, 'workspace');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-library-en.webp');
  await sleep(200);

  const libraryDesktopPng = await capturePng(cdp);
  const libraryWebpPath = join(ROOT, `server/plip-library${suffix}.webp`);
  processScreenshot({
    pngBuffer: libraryDesktopPng,
    outPath: libraryWebpPath,
    targetWidth: 1600,
    targetHeight: 1000,
    format: 'webp',
  });
  if (!isEn) {
    copyFileSync(libraryWebpPath, join(ROOT, 'public/pwa-screenshot-wide.webp'));
  } else {
    processScreenshot({
      pngBuffer: libraryDesktopPng,
      outPath: join(ROOT, 'docs/screenshots/library.png'),
      targetWidth: 2240,
      targetHeight: 1400,
      format: 'png',
    });
  }

  // 2. Clean Literary Reading View (1280 x 800 — exact 16:10, white paper)
  console.log(`  [${tag} 2/7] Capturing clean reading view (1280x800, white paper)...`);
  await seedAppStorage(cdp, dataset, {
    locale,
    readerSettings: {
      ...baseReaderSettings,
      readingMode: 'scroll',
      fontSize: 19,
      lineHeight: 1.9,
      paragraphSpacing: 1.0,
      pageWidth: 'medium',
    },
    translationPrefs: { language: trLang, visible: false, showSavedTranslations: false },
    studyPrefs: disabledStudyPrefs,
    installZlib: false,
  });
  await setViewport(cdp, { width: 1040, height: 650, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/shelf`);
  await cdp.waitFor(`return Boolean(document.querySelector('button[aria-label*="Pride and Prejudice"], [role="button"][aria-label*="Pride and Prejudice"]'));`);
  await openPrideAndPrejudice(cdp);
  await cdp.waitFor(`return (document.body.innerText || '').includes('truth universally acknowledged');`);
  await applyMacOverlayChrome(cdp, 'reader');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-reading-en.webp');
  await sleep(300);

  const readingPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: readingPng,
    outPath: join(ROOT, `server/plip-reading${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });

  // 3. Bilingual Translation + Study Mode Reading View (1280 x 800 — exact 16:10, white paper)
  console.log(`  [${tag} 3/7] Capturing bilingual translation + study mode (1280x800, white paper)...`);
  await seedAppStorage(cdp, dataset, {
    locale,
    readerSettings: {
      ...baseReaderSettings,
      readingMode: 'scroll',
      fontSize: 16.5,
      lineHeight: 1.82,
      paragraphSpacing: 0.78,
      pageWidth: 'medium',
      translationTextColor: 'muted',
    },
    translationPrefs: { language: trLang, visible: false, showSavedTranslations: true },
    studyPrefs: activeStudyPrefs,
    installZlib: false,
  });
  await setViewport(cdp, { width: 1120, height: 700, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/shelf`);
  await cdp.waitFor(`return Boolean(document.querySelector('button[aria-label*="Pride and Prejudice"], [role="button"][aria-label*="Pride and Prejudice"]'));`);
  await openPrideAndPrejudice(cdp);
  await cdp.waitFor(
    isEn
      ? `
        const txt = document.body.innerText || '';
        return txt.includes('vérité universellement reconnue') && document.querySelectorAll('.plip-study-gloss').length >= 3;
      `
      : `
        const txt = document.body.innerText || '';
        return txt.includes('举世公认的真理') && document.querySelectorAll('.plip-study-gloss').length >= 3;
      `,
  );
  await applyMacOverlayChrome(cdp, 'reader');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-translation-en.webp');
  await sleep(350);

  const translationPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: translationPng,
    outPath: join(ROOT, `server/plip-translation${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });

  // 4. Notes Center (1280 x 800 — exact 16:10)
  console.log(`  [${tag} 4/7] Capturing Notes Center (1280x800)...`);
  await setViewport(cdp, { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/notes`);
  await cdp.waitFor(`return document.querySelectorAll('article').length >= 4;`);
  await waitImagesDecoded(cdp);
  await applyMacOverlayChrome(cdp, 'workspace');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-notes-en.webp');
  await sleep(200);

  const notesPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: notesPng,
    outPath: join(ROOT, `server/plip-notes${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });

  // 5. AI Assistant with tool timeline, [1]/[2] citations & expanded source cards (1280 x 800 — exact 16:10)
  console.log(`  [${tag} 5/7] Capturing AI Assistant (1280x800)...`);
  await setViewport(cdp, { width: 1360, height: 850, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/agent`);
  if (isEn) {
    await cdp.waitFor(`return Array.from(document.querySelectorAll('button[aria-controls]')).some((b) => /source|passages|citations/i.test(b.textContent || ''));`);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button[aria-controls]')).find((b) => /source|passages|citations/i.test(b.textContent || ''));
      if (!btn) throw new Error('Could not find English Source Passages button');
      if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    })()`);
    await cdp.waitFor(`return /go to passage|jump to passage|save as note/i.test(document.body.innerText || '');`);
    await cdp.eval(`(() => {
      const scrollers = Array.from(document.querySelectorAll('[class*="overflow-y-auto"]'));
      for (const el of scrollers) {
        if (el.innerText && /source|passages|citations/i.test(el.innerText)) {
          el.scrollTop = 0;
        }
      }
    })()`);
  } else {
    await cdp.waitFor(`return (document.body.innerText || '').includes('原著依据');`);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('原著依据'));
      if (!btn) throw new Error('Could not find 原著依据 button');
      if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    })()`);
    await cdp.waitFor(`return (document.body.innerText || '').includes('直达原文');`);
    await cdp.eval(`(() => {
      const scrollers = Array.from(document.querySelectorAll('[class*="overflow-y-auto"]'));
      for (const el of scrollers) {
        if (el.innerText && el.innerText.includes('原著依据')) {
          el.scrollTop = 0;
        }
      }
    })()`);
  }
  await applyMacOverlayChrome(cdp, 'workspace');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-ai-en.webp');
  await sleep(250);

  const aiPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: aiPng,
    outPath: join(ROOT, `server/plip-ai${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });

  // 6. Settings & Sync (#/profile/settings, 1280 x 800 — exact 16:10)
  console.log(`  [${tag} 6/7] Capturing Settings & Sync (1280x800)...`);
  await setViewport(cdp, { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/profile/settings`);
  await cdp.waitFor(
    isEn
      ? `
        const txt = document.body.innerText || '';
        return txt.includes('Cloud Sync') && txt.includes('Local Backup');
      `
      : `
        const txt = document.body.innerText || '';
        return txt.includes('云同步') && txt.includes('本地备份');
      `,
  );
  await sleep(250);
  const syncScrollInfo = await cdp.eval(`(() => {
    const scroller = document.querySelector('.plip-settings-index .plip-content-scroll');
    const cloudPanel = document.querySelector('#profile-cloud-title')?.closest('section');
    if (scroller && cloudPanel) {
      const scrollerRect = scroller.getBoundingClientRect();
      const cloudRect = cloudPanel.getBoundingClientRect();
      const target = Math.max(0, cloudRect.top - scrollerRect.top - 10);
      scroller.scrollTop = target;
      return { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
    }
    return null;
  })()`);
  console.log(`     [${tag}] Settings scroll telemetry:`, JSON.stringify(syncScrollInfo));
  await applyMacOverlayChrome(cdp, 'workspace');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-sync-en.webp');
  await sleep(200);

  const syncPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: syncPng,
    outPath: join(ROOT, `server/plip-sync${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });

  // 7. Plugins Management (#/profile/settings/plugins, 1280 x 800 — exact 16:10)
  console.log(`  [${tag} 7/7] Capturing Plugins Management (1280x800)...`);
  await seedAppStorage(cdp, dataset, {
    locale,
    readerSettings: baseReaderSettings,
    translationPrefs: { language: trLang, visible: false, showSavedTranslations: false },
    studyPrefs: disabledStudyPrefs,
    installZlib: true,
  });
  await setViewport(cdp, { width: 1200, height: 750, deviceScaleFactor: 2, mobile: false });
  await navigateFresh(cdp, `${baseUrl}#/profile/settings/plugins`);
  await cdp.waitFor(
    isEn
      ? `
        const txt = document.body.innerText || '';
        return txt.includes('Built-in') && txt.includes('Installed');
      `
      : `
        const txt = document.body.innerText || '';
        return txt.includes('内置插件') && txt.includes('已安装');
      `,
  );
  await cdp.eval(
    isEn
      ? `(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Installed'));
          if (!btn) throw new Error('Could not find Installed tab button');
          btn.click();
        })()`
      : `(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('已安装'));
          if (!btn) throw new Error('Could not find 已安装 tab button');
          btn.click();
        })()`,
  );
  await cdp.waitFor(
    isEn
      ? `return (document.body.innerText || '').includes('zlib Source');`
      : `return (document.body.innerText || '').includes('zlib 书源');`,
  );
  await applyMacOverlayChrome(cdp, 'workspace');
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-plugins-en.webp');
  await sleep(200);

  const pluginsPng = await capturePng(cdp);
  processScreenshot({
    pngBuffer: pluginsPng,
    outPath: join(ROOT, `server/plip-plugins${suffix}.webp`),
    targetWidth: 1280,
    targetHeight: 800,
    format: 'webp',
  });
}

async function applyIosStatusBarChrome(cdp) {
  await cdp.eval(`(() => {
    document.getElementById('plip-ios-status-bar')?.remove();
    document.getElementById('plip-ios-status-style')?.remove();

    const style = document.createElement('style');
    style.id = 'plip-ios-status-style';
    style.textContent = ':root { --plip-top-inset: 54px !important; --plip-safe-bottom: 22px !important; }';
    document.head.appendChild(style);

    const bar = document.createElement('div');
    bar.id = 'plip-ios-status-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = [
      'position: fixed',
      'top: 0',
      'left: 0',
      'right: 0',
      'height: 50px',
      'z-index: 9999',
      'display: flex',
      'align-items: center',
      'justify-content: space-between',
      'padding: 6px 26px 0 32px',
      'pointer-events: none',
      'color: #0b0d12',
      'font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
      'font-size: 15px',
      'font-weight: 600',
      'letter-spacing: -0.02em',
    ].join(';');
    bar.innerHTML = [
      '<span>9:41</span>',
      '<span style="display:inline-flex;align-items:center;gap:6px">',
      '  <svg width="17" height="12" viewBox="0 0 17 12" fill="currentColor"><rect x="0" y="8" width="3" height="4" rx="1"/><rect x="4.5" y="5.5" width="3" height="6.5" rx="1"/><rect x="9" y="3" width="3" height="9" rx="1"/><rect x="13.5" y="0.5" width="3" height="11.5" rx="1"/></svg>',
      '  <svg width="16" height="12" viewBox="0 0 16 12" fill="none"><path d="M1.2 4.2a9.8 9.8 0 0 1 13.6 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M3.8 6.9a6.1 6.1 0 0 1 8.4 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="10.2" r="1.4" fill="currentColor"/></svg>',
      '  <svg width="26" height="13" viewBox="0 0 26 13" fill="none"><rect x="0.75" y="0.75" width="22" height="11.5" rx="3.4" stroke="rgba(11,13,18,0.36)" stroke-width="1.1"/><rect x="2.2" y="2.2" width="19.1" height="8.6" rx="2.1" fill="#34c759"/><path d="M24.2 4.4v4.2a1.6 1.6 0 0 0 0-4.2Z" fill="rgba(11,13,18,0.36)"/></svg>',
      '</span>',
    ].join('');
    document.body.appendChild(bar);
  })()`);
  await sleep(160);
}

async function captureLocaleMobileBookshelf(cdp, baseUrl, locale, { baseReaderSettings, disabledStudyPrefs }) {
  const isEn = locale === 'en';
  const suffix = isEn ? '-en' : '';
  const tag = isEn ? 'en' : 'zh-CN';
  const dataset = buildDemoDataset(locale);
  const trLang = dataset.translationLanguage;

  console.log(`  [${tag} mobile] Capturing mobile bookshelf (780x1696${isEn ? '' : ' + PWA narrow'})...`);
  await seedAppStorage(cdp, dataset, {
    locale,
    readerSettings: baseReaderSettings,
    translationPrefs: { language: trLang, visible: false, showSavedTranslations: false },
    studyPrefs: disabledStudyPrefs,
    installZlib: false,
  });
  await setViewport(cdp, { width: 390, height: 848, deviceScaleFactor: 2, mobile: true });
  await navigateFresh(cdp, `${baseUrl}#/shelf`);
  await cdp.waitFor(
    isEn
      ? `return (document.body.innerText || '').includes('Library') && document.querySelectorAll('.plip-book-cover').length >= 5;`
      : `return document.querySelectorAll('.plip-book-cover').length >= 5;`,
  );
  await waitImagesDecoded(cdp);
  await applyIosStatusBarChrome(cdp);
  if (isEn) await assertNoChineseLeakage(cdp, 'plip-library-mobile-en.webp');
  await sleep(220);

  const mobilePng = await capturePng(cdp);
  const outPath = join(ROOT, `server/plip-library-mobile${suffix}.webp`);
  processScreenshot({
    pngBuffer: mobilePng,
    outPath,
    targetWidth: 780,
    targetHeight: 1696,
    format: 'webp',
  });
  if (!isEn) {
    copyFileSync(outPath, join(ROOT, 'public/pwa-screenshot-narrow.webp'));
  }
}

async function main() {
  const port = await findFreePort();
  const chromeProfileDir = mkdtempSync(join(tmpdir(), 'plip-chrome-'));
  let viteProc = null;
  let chromeProc = null;
  let cdp = null;

  const consoleErrors = [];

  const baseReaderSettings = {
    appAppearance: 'light',
    accent: 'rose',
    theme: 'light',
    shellPalette: 'slate',
    shellAura: 'accent',
    shellLayout: 'inset',
    readingMode: 'paged',
    pageFlipStyle: 'curl',
    fontFamily: 'serif',
    fontSize: 19,
    lineHeight: 1.9,
    letterSpacing: 0.02,
    paragraphSpacing: 1.0,
    pageWidth: 'medium',
    textIndent: true,
    justify: true,
    showInlineThoughts: false,
    tapAnywhereNext: false,
    brightness: 1.0,
    followSystemBrightness: true,
    warmFilter: false,
    paperTexture: true,
    volumePageTurn: false,
    keepScreenOn: false,
    hideStatusBar: false,
    zhConvert: 'original',
    translationTextColor: 'muted',
  };

  const disabledStudyPrefs = {
    displayMode: 'inline',
    source: {
      enabled: false,
      pinyin: false,
      pinyinDensity: 'rare',
      wordTranslations: true,
      difficultWords: true,
      keywords: true,
      grammar: true,
      sentenceAudio: true,
    },
    translation: {
      enabled: false,
      pinyin: false,
      pinyinDensity: 'rare',
      wordTranslations: false,
      difficultWords: false,
      keywords: false,
      grammar: false,
      sentenceAudio: false,
    },
  };

  const activeStudyPrefs = {
    displayMode: 'inline',
    source: {
      enabled: true,
      pinyin: false,
      pinyinDensity: 'rare',
      wordTranslations: true,
      difficultWords: true,
      keywords: true,
      grammar: true,
      sentenceAudio: true,
    },
    translation: {
      enabled: false,
      pinyin: false,
      pinyinDensity: 'rare',
      wordTranslations: false,
      difficultWords: false,
      keywords: false,
      grammar: false,
      sentenceAudio: false,
    },
  };

  try {
    console.log(`[1/5] Starting vite preview on 127.0.0.1:${port}...`);
    const preview = await startVitePreview(port);
    viteProc = preview.proc;
    const baseUrl = preview.url;

    console.log('[2/5] Starting headless Chrome CDP...');
    const chrome = await startChromeHeadless(chromeProfileDir);
    chromeProc = chrome.proc;

    cdp = new CdpSession(chrome.pageWsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });

    await navigateFresh(cdp, baseUrl);

    console.log('[3/5] Capturing zh-CN desktop set...');
    await captureLocaleDesktopSet(cdp, baseUrl, 'zh-CN', {
      baseReaderSettings,
      disabledStudyPrefs,
      activeStudyPrefs,
    });

    console.log('[4/5] Capturing en desktop set + README PNG...');
    await captureLocaleDesktopSet(cdp, baseUrl, 'en', {
      baseReaderSettings,
      disabledStudyPrefs,
      activeStudyPrefs,
    });

    console.log('[5/5] Capturing zh-CN & en mobile bookshelf screenshots...');
    await captureLocaleMobileBookshelf(cdp, baseUrl, 'zh-CN', {
      baseReaderSettings,
      disabledStudyPrefs,
    });
    await captureLocaleMobileBookshelf(cdp, baseUrl, 'en', {
      baseReaderSettings,
      disabledStudyPrefs,
    });

    // Verify all desktop & mobile outputs
    const expectedFiles = [
      ['server/plip-library.webp', 1600, 1000, 'generated'],
      ['server/plip-reading.webp', 1280, 800, 'generated'],
      ['server/plip-translation.webp', 1280, 800, 'generated'],
      ['server/plip-notes.webp', 1280, 800, 'generated'],
      ['server/plip-ai.webp', 1280, 800, 'generated'],
      ['server/plip-plugins.webp', 1280, 800, 'generated'],
      ['server/plip-sync.webp', 1280, 800, 'generated'],
      ['public/pwa-screenshot-wide.webp', 1600, 1000, 'copied'],
      ['server/plip-library-en.webp', 1600, 1000, 'generated'],
      ['server/plip-reading-en.webp', 1280, 800, 'generated'],
      ['server/plip-translation-en.webp', 1280, 800, 'generated'],
      ['server/plip-notes-en.webp', 1280, 800, 'generated'],
      ['server/plip-ai-en.webp', 1280, 800, 'generated'],
      ['server/plip-plugins-en.webp', 1280, 800, 'generated'],
      ['server/plip-sync-en.webp', 1280, 800, 'generated'],
      ['docs/screenshots/library.png', 2240, 1400, 'generated'],
      ['server/plip-library-mobile.webp', 780, 1696, 'generated'],
      ['server/plip-library-mobile-en.webp', 780, 1696, 'generated'],
      ['public/pwa-screenshot-narrow.webp', 780, 1696, 'copied'],
    ];

    console.log('\nScreenshot verification summary:');
    for (const [relPath, expW, expH, kind] of expectedFiles) {
      const absPath = join(ROOT, relPath);
      const size = statSync(absPath).size;
      const dims = execFileSync(
        'python3',
        ['-c', 'import sys; from PIL import Image; im = Image.open(sys.argv[1]); print(f"{im.width}x{im.height} {im.format}")', absPath],
        { encoding: 'utf8' },
      ).trim();
      const ok = dims.startsWith(`${expW}x${expH} `);
      console.log(`  ${ok ? 'OK' : 'MISMATCH'}  ${relPath.padEnd(36)} ${dims.padEnd(16)} ${(size / 1024).toFixed(1).padStart(6)} KB  [${kind}]`);
      if (!ok) {
        throw new Error(`Dimension mismatch for ${relPath}: expected ${expW}x${expH}, got ${dims}`);
      }
    }

    if (consoleErrors.length > 0) {
      console.warn(`\nConsole errors observed (${consoleErrors.length}):`);
      for (const e of consoleErrors) console.warn('  -', e);
    } else {
      console.log('\nZero console errors observed!');
    }
  } finally {
    await cdp?.close().catch(() => {});
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill('SIGTERM');
      await sleep(200);
      if (chromeProc.exitCode === null) chromeProc.kill('SIGKILL');
    }
    if (viteProc && viteProc.exitCode === null) {
      viteProc.kill('SIGTERM');
      await sleep(200);
      if (viteProc.exitCode === null) viteProc.kill('SIGKILL');
    }
    rmSync(chromeProfileDir, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Screenshot capture failed:', err);
    process.exit(1);
  });
}
