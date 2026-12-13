import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveDeviceChannelId } from './deviceEventBus.ts';

test('deriveDeviceChannelId is deterministic and case-insensitive across platforms', async () => {
  const a = await deriveDeviceChannelId('drive', '10492837465');
  const b = await deriveDeviceChannelId('DRIVE', ' 10492837465 ');
  const c = await deriveDeviceChannelId('dropbox', '10492837465');
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
