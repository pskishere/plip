#!/usr/bin/env node
/**
 * Filter, validate, and atomically install YouTube cookies into Plip's
 * desktop cookie jar without ever printing raw cookie values.
 *
 * Usage:
 *   node scripts/sync-plip-youtube-cookies.mjs --check [--target <path>]
 *   node scripts/sync-plip-youtube-cookies.mjs --file <cookies.txt> [--target <path>]
 *   node scripts/sync-plip-youtube-cookies.mjs --browser <chrome|edge|brave|firefox|safari|auto> [--target <path>]
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRIMARY_YOUTUBE_SESSION_COOKIES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  'LOGIN_INFO',
  '__Secure-1PSID',
  '__Secure-1PAPISID',
]);

const DEFAULT_BROWSERS = ['chrome', 'edge', 'brave', 'firefox', 'safari'];

export function defaultPlipCookieJarPath(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'com.pskishere.plip', 'youtube-cookies.txt');
  }
  if (platform === 'win32') {
    return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'com.pskishere.plip', 'youtube-cookies.txt');
  }
  return join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'com.pskishere.plip', 'youtube-cookies.txt');
}

function isYoutubeDomain(domain) {
  return domain === 'youtube.com' || domain.endsWith('.youtube.com');
}

function isGoogleDomain(domain) {
  return domain === 'google.com' || domain.endsWith('.google.com');
}

/**
 * Filter a Netscape cookie jar to YouTube/Google entries and detect primary
 * YouTube session cookies matching `src-tauri/src/youtube_login.rs`.
 */
export function filterYoutubeCookieJar(rawText) {
  const kept = [];
  const primaryCookies = new Set();
  const seen = new Set();
  let youtubeCount = 0;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const body = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
    if (body.startsWith('#')) continue;
    const parts = body.split('\t');
    if (parts.length < 7) continue;
    const domain = parts[0].trim().toLowerCase();
    const path = parts[2];
    const name = parts[5];
    const value = parts[6];
    if (!name || !value) continue;
    const isYt = isYoutubeDomain(domain);
    const isGoogle = isGoogleDomain(domain);
    if (!isYt && !isGoogle) continue;
    const dedupeKey = `${domain}\t${path}\t${name}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    kept.push(line);
    if (isYt) {
      youtubeCount += 1;
      if (path === '/' && PRIMARY_YOUTUBE_SESSION_COOKIES.has(name)) {
        primaryCookies.add(name);
      }
    }
  }

  return {
    kept,
    youtubeCount,
    primaryCookies: [...primaryCookies].sort(),
    signedIn: primaryCookies.size > 0,
  };
}

/**
 * Validate and atomically install filtered YouTube cookies into `targetPath`.
 */
export function installYoutubeCookieJar(rawText, targetPath, sourceLabel = 'Plip Skill') {
  const analysis = filterYoutubeCookieJar(rawText);
  if (!analysis.signedIn) {
    throw new Error(
      `No primary YouTube session cookies found (youtube.com entries: ${analysis.youtubeCount}); existing Plip cookie jar left untouched.`,
    );
  }
  const dest = resolve(targetPath);
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.youtube-cookies.${process.pid}.${Date.now()}.tmp`);
  const content = [
    '# Netscape HTTP Cookie File',
    `# Imported by ${sourceLabel}`,
    ...analysis.kept,
    '',
  ].join('\n');
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(tempPath, 0o600);
    }
    renameSync(tempPath, dest);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  return {
    targetPath: dest,
    totalCookies: analysis.kept.length,
    youtubeCount: analysis.youtubeCount,
    primaryCookies: analysis.primaryCookies,
  };
}

function resolveYtdlpBinary() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const candidates = [
    join(repoRoot, 'src-tauri', 'resources', 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'),
    'yt-dlp',
  ];
  for (const bin of candidates) {
    if (bin === 'yt-dlp' || existsSync(bin)) return bin;
  }
  return 'yt-dlp';
}

function classifyBrowserFailure(stderr) {
  const lower = (stderr || '').toLowerCase();
  if (lower.includes('operation not permitted') || lower.includes('permission denied') || lower.includes('permissionerror')) {
    return 'permission_denied';
  }
  if (lower.includes('failed to decrypt') || lower.includes('app-bound')) {
    return 'encrypted';
  }
  if (lower.includes('database is locked') || (lower.includes('could not copy') && lower.includes('cookie'))) {
    return 'browser_running';
  }
  if (lower.includes('could not find') || lower.includes('no such file') || lower.includes('not found')) {
    return 'missing';
  }
  return 'unknown';
}

function harvestFromBrowser(browser, targetPath) {
  const ytdlp = resolveYtdlpBinary();
  const tempDir = mkdtempSync(join(tmpdir(), 'plip-skill-yt-'));
  const scratch = join(tempDir, `${browser}.txt`);
  try {
    const res = spawnSync(
      ytdlp,
      ['--no-warnings', '--cookies-from-browser', browser, '--cookies', scratch, 'http://127.0.0.1:1/'],
      { encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    if (!existsSync(scratch)) {
      return { ok: false, browser, reason: classifyBrowserFailure(res.stderr), detail: (res.stderr || '').trim().split('\n').pop() || '' };
    }
    const raw = readFileSync(scratch, 'utf8');
    const analysis = filterYoutubeCookieJar(raw);
    if (!analysis.signedIn) {
      return { ok: false, browser, reason: 'not_signed_in', detail: `youtube.com cookies: ${analysis.youtubeCount}` };
    }
    const installed = installYoutubeCookieJar(raw, targetPath, `Plip Skill (${browser})`);
    return { ok: true, browser, ...installed };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = { check: false, file: null, browser: null, target: defaultPlipCookieJarPath() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') args.check = true;
    else if (arg === '--file') args.file = argv[++i];
    else if (arg === '--browser') args.browser = argv[++i];
    else if (arg === '--target') args.target = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    if (!existsSync(args.target)) {
      console.log(JSON.stringify({ exists: false, signedIn: false, targetPath: args.target }, null, 2));
      process.exit(1);
    }
    const analysis = filterYoutubeCookieJar(readFileSync(args.target, 'utf8'));
    console.log(JSON.stringify({
      exists: true,
      signedIn: analysis.signedIn,
      totalCookies: analysis.kept.length,
      youtubeCount: analysis.youtubeCount,
      primaryCookies: analysis.primaryCookies,
      targetPath: args.target,
    }, null, 2));
    process.exit(analysis.signedIn ? 0 : 1);
  }

  if (args.file) {
    const raw = readFileSync(resolve(args.file), 'utf8');
    const result = installYoutubeCookieJar(raw, args.target, 'Plip Skill (file)');
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  if (args.browser) {
    const browsers = args.browser === 'auto' ? DEFAULT_BROWSERS : [args.browser];
    const attempts = [];
    for (const browser of browsers) {
      const outcome = harvestFromBrowser(browser, args.target);
      if (outcome.ok) {
        console.log(JSON.stringify(outcome, null, 2));
        return;
      }
      attempts.push(outcome);
    }
    console.error(JSON.stringify({ ok: false, attempts }, null, 2));
    process.exit(1);
  }

  console.error('Usage: node scripts/sync-plip-youtube-cookies.mjs (--check | --file <path> | --browser <name|auto>) [--target <path>]');
  process.exit(2);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
