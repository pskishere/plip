import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveDeviceChannelId } from './deviceEventBus.ts';

test('deriveDeviceChannelId is deterministic and incorporates synced bus secret', async () => {
  const a = await deriveDeviceChannelId('drive', '10492837465', 'secret-abc-12345678');
  const b = await deriveDeviceChannelId('DRIVE', ' 10492837465 ', 'secret-abc-12345678');
  const c = await deriveDeviceChannelId('drive', '10492837465', 'different-secret-999');
  const d = await deriveDeviceChannelId('dropbox', '10492837465', 'secret-abc-12345678');
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});
