import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getCloudConnectionProvider,
  isCloudDriveConnected,
  setCloudConnectionProvider,
  subscribeCloudConnection,
} from './cloudConnectionState.ts';

test('cloudConnectionState tracks provider changes and notifies subscribers only on transitions', () => {
  setCloudConnectionProvider(null);
  assert.equal(isCloudDriveConnected(), false);
  assert.equal(getCloudConnectionProvider(), null);

  let notifications = 0;
  const unsubscribe = subscribeCloudConnection(() => {
    notifications += 1;
  });

  setCloudConnectionProvider(null);
  assert.equal(notifications, 0);

  setCloudConnectionProvider('dropbox');
  assert.equal(isCloudDriveConnected(), true);
  assert.equal(getCloudConnectionProvider(), 'dropbox');
  assert.equal(notifications, 1);

  setCloudConnectionProvider('dropbox');
  assert.equal(notifications, 1);

  setCloudConnectionProvider(null);
  assert.equal(isCloudDriveConnected(), false);
  assert.equal(getCloudConnectionProvider(), null);
  assert.equal(notifications, 2);

  unsubscribe();
  setCloudConnectionProvider('dropbox');
  assert.equal(notifications, 2);
  setCloudConnectionProvider(null);
});
