import assert from 'node:assert/strict';
import test from 'node:test';
import {
  doesMediaDownloadNeedAuth,
  resolveDownloadErrorPhase,
} from '../../core/plugins/videoPlaybackActions.ts';
import { createYoutubePlaybackActions } from './videoPlaybackActions.ts';

test('doesMediaDownloadNeedAuth & resolveDownloadErrorPhase detect auth errors only when cookies absent', () => {
  assert.equal(doesMediaDownloadNeedAuth('Members-only video requires cookies', false), true);
  assert.equal(doesMediaDownloadNeedAuth('请先登录 YouTube', false), true);
  assert.equal(doesMediaDownloadNeedAuth('Sign in to confirm your age', false), true);
  assert.equal(doesMediaDownloadNeedAuth('Members-only video requires cookies', true), false);
  assert.equal(doesMediaDownloadNeedAuth('Network timeout', false), false);

  assert.equal(resolveDownloadErrorPhase('private video', false), 'login');
  assert.equal(resolveDownloadErrorPhase('private video', true), 'error');
  assert.equal(resolveDownloadErrorPhase('disk full', false), 'error');
});

test('createYoutubePlaybackActions forwards watch URL, auth, restriction, download, and desktop jobs', async () => {
  const calls = [];
  let subscribedListener = null;
  let unsubscribed = false;

  const actions = createYoutubePlaybackActions({
    loadYoutube: async () => ({
      hasYoutubeCookies: async () => {
        calls.push('hasCookies');
        return true;
      },
      onYoutubeDownloadProgress: (listener) => {
        subscribedListener = listener;
        return () => { unsubscribed = true; };
      },
      downloadYoutubeVideo: async (videoId, bookId) => {
        calls.push(['download', videoId, bookId]);
      },
      isYoutubePlaybackRestricted: async (url) => {
        calls.push(['restricted', url]);
        return true;
      },
      importYoutubeBrowserCookies: async () => {
        calls.push('importBrowserCookies');
        return { signedIn: true };
      },
      openYoutubeInAppLogin: async () => {
        calls.push('openInAppLogin');
        return true;
      },
      openYoutubeLogin: async () => {
        calls.push('openExternalLogin');
      },
    }),
    loadDesktopJobs: async () => ({
      enqueueDesktopYoutubeDownloadJob: async (req) => {
        calls.push(['delegateDownload', req]);
        return { id: 'job_dl' };
      },
      enqueueDesktopYoutubeTranscriptJob: async (req) => {
        calls.push(['delegateTranscript', req]);
        return { id: 'job_tr', status: 'pending' };
      },
    }),
  });

  assert.equal(actions.id, 'youtube');
  assert.equal(actions.externalWatchUrl('abc12345678'), 'https://www.youtube.com/watch?v=abc12345678');
  assert.equal(await actions.hasAuthCookies(), true);
  assert.equal(await actions.isPlaybackRestricted('abc12345678'), true);
  await actions.downloadMedia('abc12345678', 'book_1');
  assert.deepEqual(await actions.importBrowserCookies(), { signedIn: true });
  assert.equal(await actions.openInAppLogin(), true);
  await actions.openExternalLogin();
  await actions.delegateDownloadToDesktop({ bookId: 'book_1', bookTitle: 'Demo', mediaId: 'abc12345678' });
  const trJob = await actions.delegateTranscriptToDesktop({ bookId: 'book_1', bookTitle: 'Demo', mediaId: 'abc12345678' });
  assert.equal(trJob.id, 'job_tr');

  const events = [];
  const dispose = actions.onDownloadProgress((progress) => events.push(progress));
  await Promise.resolve();
  assert.ok(subscribedListener);
  subscribedListener({ bookId: 'book_1', phase: 'done', percent: 100, message: 'ok' });
  assert.equal(events.length, 1);
  dispose();
  assert.equal(unsubscribed, true);

  assert.deepEqual(calls, [
    'hasCookies',
    ['restricted', 'https://www.youtube.com/watch?v=abc12345678'],
    ['download', 'abc12345678', 'book_1'],
    'importBrowserCookies',
    'openInAppLogin',
    'openExternalLogin',
    ['delegateDownload', { bookId: 'book_1', bookTitle: 'Demo', videoId: 'abc12345678' }],
    ['delegateTranscript', { bookId: 'book_1', bookTitle: 'Demo', videoId: 'abc12345678' }],
  ]);
});

test('onDownloadProgress skips subscribing if disposed before lazy loader resolves', async () => {
  const gate = Promise.withResolvers();
  let subscribed = false;

  const actions = createYoutubePlaybackActions({
    loadYoutube: () => gate.promise,
  });

  const dispose = actions.onDownloadProgress(() => {});
  dispose();

  gate.resolve({
    onYoutubeDownloadProgress: () => {
      subscribed = true;
      return () => {};
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(subscribed, false);
});
