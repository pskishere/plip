import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  ApiError,
  assertSameOrigin,
  isBlockedHost,
  isPrivateIp,
  readJsonBody,
  verifyPublicUrl,
} from './http-guard.mjs';

test('assertSameOrigin enforces Sec-Fetch-Site, Host, Origin, Referer, and required custom headers', () => {
  const origin = 'https://plip.example.org';
  // Same-origin POST succeeds
  assert.doesNotThrow(() =>
    assertSameOrigin(
      { headers: { host: 'plip.example.org', origin, 'sec-fetch-site': 'same-origin' } },
      { origin, allowMissingOrigin: false, checkHost: true },
    ),
  );
  // Cross-site Sec-Fetch-Site rejected
  assert.throws(
    () =>
      assertSameOrigin(
        { headers: { host: 'plip.example.org', origin, 'sec-fetch-site': 'cross-site' } },
        { origin },
      ),
    (err) => err instanceof ApiError && err.status === 403,
  );
  // Missing Origin rejected on mutating request
  assert.throws(
    () =>
      assertSameOrigin(
        { headers: { host: 'plip.example.org' } },
        { origin, allowMissingOrigin: false },
      ),
    (err) => err instanceof ApiError && err.status === 403,
  );
  // Missing Origin allowed on read when Referer matches or is absent
  assert.doesNotThrow(() =>
    assertSameOrigin(
      { headers: { host: 'plip.example.org', referer: `${origin}/app/` } },
      { origin, allowMissingOrigin: true },
    ),
  );
  // Wrong Referer rejected even when Origin is absent
  assert.throws(
    () =>
      assertSameOrigin(
        { headers: { host: 'plip.example.org', referer: 'https://evil.example/page' } },
        { origin, allowMissingOrigin: true },
      ),
    (err) => err instanceof ApiError && err.status === 403,
  );
  // Required custom header enforced
  assert.throws(
    () =>
      assertSameOrigin(
        { headers: { host: 'plip.example.org', origin } },
        { origin, requireHeader: ['x-plip-fetch', '1'] },
      ),
    (err) => err instanceof ApiError && err.status === 403,
  );
});

test('readJsonBody enforces byte cap and object shape', async () => {
  const okReq = Readable.from([Buffer.from('{"a":1}')]);
  assert.deepEqual(await readJsonBody(okReq, 64), { a: 1 });

  const bigReq = Readable.from([Buffer.from('{"a":"' + 'x'.repeat(100) + '"}')]);
  await assert.rejects(
    () => readJsonBody(bigReq, 32),
    (err) => err instanceof ApiError && err.status === 413 && err.code === 'payload_too_large',
  );

  const arrReq = Readable.from([Buffer.from('[1,2,3]')]);
  await assert.rejects(
    () => readJsonBody(arrReq, 64),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'invalid_json',
  );
});

test('verifyPublicUrl blocks private IPs, credentials, and disallowed ports', async () => {
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isBlockedHost('service.internal'), true);
  assert.equal(
    await verifyPublicUrl(new URL('https://example.com/a'), {
      allowedProtocols: ['https:'],
      allowedPorts: ['443'],
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    }),
    true,
  );
  assert.equal(
    await verifyPublicUrl(new URL('https://example.com/a'), {
      allowedProtocols: ['https:'],
      lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    }),
    false,
  );
});
