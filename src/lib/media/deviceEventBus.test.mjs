import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOK_REMOVAL_BATCH,
  bookRemovalPayloads,
  deriveDeviceChannelId,
  isGeneratedDeviceName,
  phoneModelFromUserAgent,
  removalBookIds,
} from './deviceEventBus.ts';

test('a phone model replaces the generated device name', () => {
  assert.equal(
    phoneModelFromUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36'),
    'Pixel 9',
  );
  assert.equal(
    phoneModelFromUserAgent('Mozilla/5.0 (Linux; Android 14; SM-S928B Build/UP1A.231005.007; wv) AppleWebKit/537.36'),
    'SM-S928B',
  );
  assert.equal(
    phoneModelFromUserAgent('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36'),
    '',
  );
  assert.equal(phoneModelFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), '');
  assert.equal(isGeneratedDeviceName('我的设备 87'), true);
  assert.equal(isGeneratedDeviceName('Pixel 9'), false);
});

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

test('removal notices keep only valid shelf book ids and split large batches', () => {
  const ids = removalBookIds({
    bookIds: [
      'book_mxulz48s_kz4at_676mms_104',
      'book_mxulz48s_kz4at_676mms_104',
      'news:headline',
      '../BookAssets',
      '',
      12,
      'book_',
    ],
  });
  assert.deepEqual(ids, ['book_mxulz48s_kz4at_676mms_104']);
  assert.deepEqual(removalBookIds({ changed: true }), []);
  assert.deepEqual(removalBookIds(null), []);
  assert.deepEqual(removalBookIds({ bookIds: 'book_a_1' }), []);

  const many = Array.from({ length: BOOK_REMOVAL_BATCH + 1 }, (_, index) => `book_a_${index}`);
  const payloads = bookRemovalPayloads(many);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].bookIds.length, BOOK_REMOVAL_BATCH);
  assert.deepEqual(payloads[1].bookIds, ['book_a_40']);
  assert.deepEqual(removalBookIds(payloads[0]), payloads[0].bookIds);
});
