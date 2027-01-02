import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetGlobalPlaybackCoordinatorForTests,
  claimGlobalPlayback,
  getActiveGlobalPlaybackIds,
  isGlobalPlaybackOwner,
  registerPassivePlaybackStopper,
  releaseGlobalPlayback,
  stopAllGlobalPlayback,
} from './globalPlaybackCoordinator.ts';

test('claimGlobalPlayback stops every previous active source so only one plays at a time', () => {
  _resetGlobalPlaybackCoordinatorForTests();
  const events = [];

  claimGlobalPlayback({
    id: 'audiobook',
    stop: () => {
      events.push('stop:audiobook');
      releaseGlobalPlayback('audiobook');
    },
  });
  assert.deepEqual(getActiveGlobalPlaybackIds(), ['audiobook']);

  claimGlobalPlayback({
    id: 'video-playback',
    stop: () => {
      events.push('stop:video-playback');
      releaseGlobalPlayback('video-playback');
    },
  });
  assert.deepEqual(events, ['stop:audiobook']);
  assert.deepEqual(getActiveGlobalPlaybackIds(), ['video-playback']);

  claimGlobalPlayback({
    id: 'word-lookup',
    usesSpeechSynthesis: true,
    stop: () => {
      events.push('stop:word-lookup');
    },
  });
  assert.deepEqual(events, ['stop:audiobook', 'stop:video-playback']);
  assert.deepEqual(getActiveGlobalPlaybackIds(), ['word-lookup']);
});

test('re-claiming the same id hands off ownership without stopping itself and respects expectedStop', () => {
  _resetGlobalPlaybackCoordinatorForTests();
  let stoppedReader = 0;
  let stoppedDetached = 0;

  const stopReader = () => { stoppedReader += 1; };
  const stopDetached = () => { stoppedDetached += 1; };

  claimGlobalPlayback({ id: 'video-playback', stop: stopReader });
  claimGlobalPlayback({ id: 'video-playback', stop: stopDetached });

  assert.equal(stoppedReader, 0, 'handoff within same id must not stop the live element');
  assert.equal(isGlobalPlaybackOwner('video-playback'), true);

  // Stale cleanup from unmounting reader must not clear the detached owner.
  releaseGlobalPlayback('video-playback', stopReader);
  assert.equal(isGlobalPlaybackOwner('video-playback'), true);

  // Claiming audiobook now stops the detached owner.
  claimGlobalPlayback({ id: 'audiobook', stop: () => {} });
  assert.equal(stoppedDetached, 1);
  assert.equal(stoppedReader, 0);

  stopAllGlobalPlayback();
  assert.deepEqual(getActiveGlobalPlaybackIds(), []);
});

test('passive playback stoppers (e.g. embedded webpage WebView) stop whenever another source plays and vice versa', () => {
  _resetGlobalPlaybackCoordinatorForTests();
  const events = [];

  const unregisterWeb = registerPassivePlaybackStopper('embedded-webpage', () => {
    events.push('pause:embedded-webpage');
  });

  // Playing audiobook pauses the embedded webpage even if webpage hadn't claimed focus yet.
  claimGlobalPlayback({
    id: 'audiobook',
    stop: () => {
      events.push('stop:audiobook');
      releaseGlobalPlayback('audiobook');
    },
  });
  assert.deepEqual(events, ['pause:embedded-webpage']);

  // Webpage starts playing -> stops audiobook without calling its own passive stopper.
  claimGlobalPlayback({
    id: 'embedded-webpage',
    stop: () => {
      events.push('pause:embedded-webpage-owner');
    },
  });
  assert.deepEqual(events, ['pause:embedded-webpage', 'stop:audiobook']);
  assert.deepEqual(getActiveGlobalPlaybackIds(), ['embedded-webpage']);

  unregisterWeb();
  stopAllGlobalPlayback();
  assert.deepEqual(events, ['pause:embedded-webpage', 'stop:audiobook', 'pause:embedded-webpage-owner']);
});
