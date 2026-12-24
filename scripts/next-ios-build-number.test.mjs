import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
  createAppStoreConnectJwt,
  maxNumericBuildVersion,
  readTauriIosMeta,
  resolveNextIosBuildNumber,
} from './next-ios-build-number.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

test('createAppStoreConnectJwt produces a valid ES256 IEEE-P1363 signed JWT', () => {
  const token = createAppStoreConnectJwt({
    keyId: 'KEY1234567',
    issuerId: '11111111-2222-3333-4444-555555555555',
    privateKeyPem,
    nowSec: 1_700_000_000,
  });
  const parts = token.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.deepEqual(header, { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
  assert.equal(payload.iss, '11111111-2222-3333-4444-555555555555');
  assert.equal(payload.aud, 'appstoreconnect-v1');
  assert.equal(payload.exp - payload.iat, 610);

  const sigBytes = Buffer.from(parts[2], 'base64url');
  assert.equal(sigBytes.length, 64, 'ES256 IEEE-P1363 signature must be 64 bytes');
  const verified = verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    sigBytes,
  );
  assert.equal(verified, true);

  // Single-line `\\n`-escaped PEM strings (common in CI secrets) must also sign validly.
  const escapedPem = privateKeyPem.replaceAll('\n', '\\n');
  const escapedToken = createAppStoreConnectJwt({
    keyId: 'KEY1234567',
    issuerId: '11111111-2222-3333-4444-555555555555',
    privateKeyPem: escapedPem,
    nowSec: 1_700_000_000,
  });
  const escapedParts = escapedToken.split('.');
  assert.equal(
    verify(
      'sha256',
      Buffer.from(`${escapedParts[0]}.${escapedParts[1]}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(escapedParts[2], 'base64url'),
    ),
    true,
  );
});

test('maxNumericBuildVersion picks the largest numeric version safely', () => {
  assert.equal(
    maxNumericBuildVersion([
      { attributes: { version: '99' } },
      { attributes: { version: '100' } },
      { attributes: { version: '1.0.2' } },
      { attributes: { version: '102' } },
      { attributes: { version: '42' } },
    ]),
    102n,
  );
  assert.equal(maxNumericBuildVersion([]), 0n);
});

test('resolveNextIosBuildNumber queries App Store Connect and increments max build', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    if (url.includes('/v1/apps?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'app-6740000001' }] }),
      };
    }
    if (url.includes('/v1/builds?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { attributes: { version: '104' } },
            { attributes: { version: '99' } },
            { attributes: { version: '103' } },
          ],
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await resolveNextIosBuildNumber({
    bundleId: 'com.pskishere.plip',
    localFloor: 98n,
    keyId: 'KEY1234567',
    issuerId: 'issuer-uuid',
    privateKeyPem,
    runNumber: '12',
    fetchImpl,
    log: () => {},
  });

  assert.deepEqual(res, { buildNumber: '105', source: 'app-store-connect' });
  assert.equal(calls.length, 2);
  assert.match(calls[0].auth, /^Bearer /);
  assert.match(calls[1].url, /filter\[app\]=app-6740000001/);
});

test('resolveNextIosBuildNumber respects local floor, manual overrides, and falls back on API error', async () => {
  const overridden = await resolveNextIosBuildNumber({
    override: '250',
    localFloor: 98n,
    log: () => {},
  });
  assert.deepEqual(overridden, { buildNumber: '250', source: 'override' });

  await assert.rejects(
    () => resolveNextIosBuildNumber({ override: '1.0.2-bad', log: () => {} }),
    /Invalid bundle_version/,
  );

  const fallback = await resolveNextIosBuildNumber({
    bundleId: 'com.pskishere.plip',
    localFloor: 98n,
    keyId: 'KEY1234567',
    issuerId: 'issuer-uuid',
    privateKeyPem,
    runNumber: '15',
    fetchImpl: async () => ({ ok: false, status: 403 }),
    log: () => {},
  });
  assert.deepEqual(fallback, { buildNumber: '113', source: 'fallback' });

  // When ASC max build is lower than localFloor (or empty), localFloor + 1 wins.
  const floorWins = await resolveNextIosBuildNumber({
    bundleId: 'com.pskishere.plip',
    localFloor: 98n,
    keyId: 'KEY1234567',
    issuerId: 'issuer-uuid',
    privateKeyPem,
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      json: async () => (url.includes('/v1/apps?') ? { data: [{ id: 'app-1' }] } : { data: [{ attributes: { version: '50' } }] }),
    }),
    log: () => {},
  });
  assert.deepEqual(floorWins, { buildNumber: '99', source: 'app-store-connect' });
});

test('readTauriIosMeta reads bundleId and floor from src-tauri/tauri.conf.json', () => {
  const meta = readTauriIosMeta();
  assert.equal(meta.bundleId, 'com.pskishere.plip');
  assert.ok(meta.floor >= 98n);
});
