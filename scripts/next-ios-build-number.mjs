#!/usr/bin/env node
/**
 * Resolve the next strictly-increasing iOS TestFlight `CFBundleVersion` (build number).
 *
 * Precedence:
 *  1. Explicit override (`--override` or `PLIP_IOS_BUNDLE_VERSION`) if non-empty.
 *  2. `max(localFloor, maxAppStoreConnectBuild) + 1`, querying App Store Connect API
 *     using the existing `APPLE_API_KEY` / `APPLE_API_ISSUER` / `APPLE_API_KEY_PATH`.
 *  3. Deterministic fallback `localFloor + max(1, GITHUB_RUN_NUMBER)` if ASC API
 *     credentials are unavailable or the API call fails.
 *
 * Prints only the resolved numeric build string to stdout (diagnostic logs go to stderr).
 */
import { sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const VALID_BUILD_NUMBER = /^[1-9]\d{0,17}$/;
const DEFAULT_TAURI_CONF = resolve('src-tauri/tauri.conf.json');
const ASC_API_BASE = 'https://api.appstoreconnect.apple.com';

function toBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

/**
 * Create a short-lived ES256 App Store Connect API JWT (RFC 7515 / IEEE P1363 signature).
 */
export function createAppStoreConnectJwt({ keyId, issuerId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!keyId || !issuerId || !privateKeyPem) {
    throw new Error('Missing App Store Connect JWT credentials');
  }
  const normalizedPem = privateKeyPem.includes('\n')
    ? privateKeyPem
    : privateKeyPem.replaceAll('\\n', '\n');

  const header = toBase64Url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: issuerId,
      iat: nowSec - 10,
      exp: nowSec + 600,
      aud: 'appstoreconnect-v1',
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: normalizedPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Extract the highest numeric build version from App Store Connect `/v1/builds` items.
 */
export function maxNumericBuildVersion(builds) {
  let max = 0n;
  if (!Array.isArray(builds)) return max;
  for (const item of builds) {
    const raw = typeof item === 'string' ? item : item?.attributes?.version;
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!/^\d{1,18}$/.test(trimmed)) continue;
    const value = BigInt(trimmed);
    if (value > max) max = value;
  }
  return max;
}

/**
 * Query App Store Connect for the highest previously uploaded build number of `bundleId`.
 */
export async function fetchAppStoreConnectMaxBuild({
  bundleId,
  keyId,
  issuerId,
  privateKeyPem,
  fetchImpl = globalThis.fetch,
}) {
  const token = createAppStoreConnectJwt({ keyId, issuerId, privateKeyPem });
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const appsUrl = `${ASC_API_BASE}/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=bundleId`;
  const appsRes = await fetchImpl(appsUrl, { headers });
  if (!appsRes.ok) {
    throw new Error(`ASC /v1/apps HTTP ${appsRes.status}`);
  }
  const appsJson = await appsRes.json();
  const appId = appsJson?.data?.[0]?.id;
  if (!appId) {
    throw new Error(`No App Store Connect app found for bundleId=${bundleId}`);
  }

  const buildsUrl = `${ASC_API_BASE}/v1/builds?filter[app]=${encodeURIComponent(appId)}&sort=-uploadedDate&limit=200&fields[builds]=version`;
  const buildsRes = await fetchImpl(buildsUrl, { headers });
  if (!buildsRes.ok) {
    throw new Error(`ASC /v1/builds HTTP ${buildsRes.status}`);
  }
  const buildsJson = await buildsRes.json();
  return maxNumericBuildVersion(buildsJson?.data ?? []);
}

export function readTauriIosMeta(tauriConfPath = DEFAULT_TAURI_CONF) {
  const conf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
  const bundleId = typeof conf?.identifier === 'string' ? conf.identifier.trim() : '';
  const rawFloor = String(conf?.bundle?.iOS?.bundleVersion ?? '0').trim();
  const floor = /^\d{1,18}$/.test(rawFloor) ? BigInt(rawFloor) : 0n;
  const appVersion = typeof conf?.version === 'string' ? conf.version.trim() : '';
  return { bundleId, floor, appVersion };
}

/**
 * Resolve the next build number along with its source (`override`, `app-store-connect`, or `fallback`).
 */
export async function resolveNextIosBuildNumber({
  override,
  bundleId,
  localFloor = 0n,
  keyId,
  issuerId,
  privateKeyPem,
  runNumber,
  fetchImpl = globalThis.fetch,
  log = (msg) => console.error(msg),
} = {}) {
  const trimmedOverride = typeof override === 'string' ? override.trim() : '';
  if (trimmedOverride) {
    if (!VALID_BUILD_NUMBER.test(trimmedOverride)) {
      throw new Error(`Invalid bundle_version "${trimmedOverride}": must be a positive integer (1-18 digits)`);
    }
    return { buildNumber: trimmedOverride, source: 'override' };
  }

  const floor = typeof localFloor === 'bigint' ? localFloor : BigInt(localFloor || 0);

  if (bundleId && keyId && issuerId && privateKeyPem) {
    try {
      const ascMax = await fetchAppStoreConnectMaxBuild({
        bundleId,
        keyId,
        issuerId,
        privateKeyPem,
        fetchImpl,
      });
      const base = ascMax > floor ? ascMax : floor;
      const next = String(base + 1n);
      log(`[testflight] App Store Connect max build=${ascMax}, local floor=${floor} -> next=${next}`);
      return { buildNumber: next, source: 'app-store-connect' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`[testflight] App Store Connect lookup failed (${reason}); falling back to run_number`);
    }
  }

  const parsedRun = /^\d+$/.test(String(runNumber ?? '').trim())
    ? BigInt(String(runNumber).trim())
    : 1n;
  const step = parsedRun > 0n ? parsedRun : 1n;
  const next = String(floor + step);
  log(`[testflight] Fallback build number: local floor=${floor} + run_number=${step} -> next=${next}`);
  return { buildNumber: next, source: 'fallback' };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const args = process.argv.slice(2);
    let override = process.env.PLIP_IOS_BUNDLE_VERSION ?? '';
    let tauriConfPath = DEFAULT_TAURI_CONF;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--override') override = args[++i] ?? '';
      else if (args[i] === '--tauri-conf') tauriConfPath = resolve(args[++i] ?? '');
    }

    const { bundleId, floor } = readTauriIosMeta(tauriConfPath);
    const keyPath = process.env.APPLE_API_KEY_PATH?.trim() || '';
    let privateKeyPem = process.env.APPLE_API_PRIVATE_KEY?.trim() || '';
    if (!privateKeyPem && keyPath && existsSync(keyPath)) {
      privateKeyPem = readFileSync(keyPath, 'utf8').trim();
    }

    const res = await resolveNextIosBuildNumber({
      override,
      bundleId,
      localFloor: floor,
      keyId: process.env.APPLE_API_KEY?.trim() || '',
      issuerId: process.env.APPLE_API_ISSUER?.trim() || '',
      privateKeyPem,
      runNumber: process.env.GITHUB_RUN_NUMBER,
    });
    process.stdout.write(`${res.buildNumber}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
