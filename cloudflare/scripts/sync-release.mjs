#!/usr/bin/env node
// Sync a Plip release.json manifest into Cloudflare D1 (`plip-control-db`),
// automatically replacing tx-hosted `https://plip.ycheung.cn/downloads/<file>` URLs
// with GitHub Releases `v<version>` URLs so Cloudflare has zero dependency on tx disk.
//
// Usage:
//   node cloudflare/scripts/sync-release.mjs --from-url https://plip.ycheung.cn/api/releases/latest
//   node cloudflare/scripts/sync-release.mjs --from-file /path/to/release.json
//   node cloudflare/scripts/sync-release.mjs --from-file /path/to/release.json --dry-run

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRelease } from '../../server/plip-releases.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '../..');
const wranglerConfig = join(rootDir, 'cloudflare/wrangler.jsonc');

const TX_DOWNLOAD_RE = /^https:\/\/plip\.ycheung\.cn\/downloads\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

function rewriteTxDownloadUrl(url, version) {
  if (typeof url !== 'string') return url;
  const match = TX_DOWNLOAD_RE.exec(url.trim());
  if (!match) return url;
  return `https://github.com/pskishere/plip/releases/download/v${version}/${match[1]}`;
}

export function adaptManifestForCloudflare(rawManifest) {
  const version = rawManifest?.version;
  const copy = structuredClone(rawManifest);

  if (copy.downloads && typeof copy.downloads === 'object') {
    for (const [platform, href] of Object.entries(copy.downloads)) {
      copy.downloads[platform] = rewriteTxDownloadUrl(href, version);
    }
  }

  if (copy.platforms && typeof copy.platforms === 'object') {
    for (const artifact of Object.values(copy.platforms)) {
      if (!artifact || typeof artifact !== 'object') continue;
      artifact.url = rewriteTxDownloadUrl(artifact.url, version);
      if (Array.isArray(artifact.mirrors)) {
        const cleaned = artifact.mirrors
          .filter((item) => typeof item === 'string' && !TX_DOWNLOAD_RE.test(item.trim()))
          .filter((item) => item !== artifact.url);
        if (cleaned.length) artifact.mirrors = cleaned;
        else delete artifact.mirrors;
      }
    }
  }

  for (const field of ['android', 'android_eink']) {
    if (copy[field] && typeof copy[field] === 'object') {
      copy[field].url = rewriteTxDownloadUrl(copy[field].url, version);
      if (Array.isArray(copy[field].mirrors)) {
        const cleaned = copy[field].mirrors
          .filter((item) => typeof item === 'string' && !TX_DOWNLOAD_RE.test(item.trim()))
          .filter((item) => item !== copy[field].url);
        if (cleaned.length) copy[field].mirrors = cleaned;
        else delete copy[field].mirrors;
      }
    }
  }

  return normalizeRelease(copy);
}

function sqlQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

async function main() {
  const args = process.argv.slice(2);
  let fromFile = '';
  let fromUrl = '';
  let dryRun = false;
  let dbName = 'plip-control-db';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--from-file') fromFile = args[++i] ?? '';
    else if (arg === '--from-url') fromUrl = args[++i] ?? '';
    else if (arg === '--db') dbName = args[++i] ?? dbName;
    else if (arg === '--dry-run') dryRun = true;
  }

  if (!fromFile && !fromUrl) {
    console.error('Usage: node cloudflare/scripts/sync-release.mjs (--from-file <path> | --from-url <url>) [--dry-run]');
    process.exit(1);
  }

  let raw;
  if (fromFile) {
    raw = JSON.parse(readFileSync(fromFile, 'utf8'));
  } else {
    const res = await fetch(fromUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Failed to fetch ${fromUrl}: HTTP ${res.status}`);
    raw = await res.json();
  }

  const adapted = adaptManifestForCloudflare(raw);
  if (dryRun) {
    console.log(JSON.stringify(adapted, null, 2));
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'plip-cf-release-'));
  const sqlFile = join(workDir, 'upsert-release.sql');
  try {
    const now = new Date().toISOString();
    const sql = `INSERT INTO releases (id, version, manifest_json, updated_at)
VALUES (1, ${sqlQuote(adapted.version)}, ${sqlQuote(JSON.stringify(adapted))}, ${sqlQuote(now)})
ON CONFLICT(id) DO UPDATE SET
  version = excluded.version,
  manifest_json = excluded.manifest_json,
  updated_at = excluded.updated_at;\n`;
    writeFileSync(sqlFile, sql, 'utf8');
    chmodSync(sqlFile, 0o600);

    execFileSync(
      'pnpm',
      [
        'dlx',
        '--allow-build=esbuild',
        '--allow-build=workerd',
        'wrangler',
        'd1',
        'execute',
        dbName,
        '--remote',
        '--yes',
        '--file',
        sqlFile,
        '--config',
        wranglerConfig,
      ],
      { cwd: rootDir, stdio: 'inherit' },
    );
    console.log(
      `[sync-release] Synced version ${adapted.version} (mac=${adapted.platforms?.['darwin-aarch64']?.build ?? '-'}, win=${adapted.platforms?.['windows-x86_64']?.build ?? '-'}, android=${adapted.android?.build ?? '-'}, eink=${adapted.android_eink?.build ?? '-'}) to Cloudflare D1 (${dbName}).`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[sync-release] Failed:', err?.message ?? err);
    process.exit(1);
  });
}
