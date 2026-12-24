import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPluginMediaBook,
  extractYoutubeEmbedVideoId,
  isSafeHttpsStreamUrl,
  normalizeExternalMediaUrl,
  pickPreferredCaptionTrack,
  resolvePluginMediaUrl,
} from './mediaBookBuilder.ts';
import { PluginRuntimeManager } from './pluginRuntime.ts';

const LABELS = {
  videoSectionTitle: '视频',
  emptyTranscriptPlaceholder: '该视频暂无字幕文本，可直接播放。',
  resolvingStatus: '正在通过插件解析媒体…',
  captionsStatus: '正在抓取字幕…',
};

test('normalizeExternalMediaUrl and isSafeHttpsStreamUrl enforce public HTTPS URLs', () => {
  assert.equal(normalizeExternalMediaUrl('youtu.be/dQw4w9WgXcQ'), 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(normalizeExternalMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(normalizeExternalMediaUrl('http://example.com/v'), null);
  assert.equal(normalizeExternalMediaUrl('javascript:alert(1)'), null);
  assert.equal(normalizeExternalMediaUrl('https://user:pass@example.com/v'), null);
  assert.equal(normalizeExternalMediaUrl('https://localhost/v'), null);
  assert.equal(normalizeExternalMediaUrl('https://127.0.0.1/v'), null);
  assert.equal(normalizeExternalMediaUrl('https://[::1]/v'), null);

  assert.equal(isSafeHttpsStreamUrl('https://cdn.example.com/video.mp4'), true);
  assert.equal(isSafeHttpsStreamUrl('http://cdn.example.com/video.mp4'), false);
  assert.equal(isSafeHttpsStreamUrl('https://192.168.1.2/video.mp4'), false);
});

test('extractYoutubeEmbedVideoId and pickPreferredCaptionTrack select canonical ids and languages', () => {
  assert.equal(extractYoutubeEmbedVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYoutubeEmbedVideoId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0'), 'dQw4w9WgXcQ');
  assert.equal(extractYoutubeEmbedVideoId('https://evil.example/embed/dQw4w9WgXcQ'), null);

  assert.equal(
    pickPreferredCaptionTrack([
      { id: 'ja', language: 'ja', label: 'Japanese' },
      { id: 'zh', language: 'zh-Hans', label: 'Chinese' },
      { id: 'en', language: 'en-US', label: 'English' },
    ])?.id,
    'en',
  );
  assert.equal(
    pickPreferredCaptionTrack([
      { id: 'ja', language: 'ja', label: 'Japanese' },
      { id: 'zh', language: 'zh-TW', label: 'Chinese' },
    ])?.id,
    'zh',
  );
  assert.equal(pickPreferredCaptionTrack([{ id: 'fr', language: 'fr', label: 'French' }])?.id, 'fr');
});

test('buildPluginMediaBook handles YouTube embed, HTTPS stream, unsafe stream fallback, and cues', () => {
  const ytBook = buildPluginMediaBook({
    pluginId: 'plip.youtube',
    sourceUrl: 'https://youtu.be/dQw4w9WgXcQ',
    media: {
      externalId: 'dQw4w9WgXcQ',
      title: 'Demo Talk',
      author: 'Plip Channel',
      duration: 95,
      restricted: true,
      playable: { kind: 'download-required' },
    },
    cues: [
      { start: 0, end: 2.5, text: 'Welcome everyone' },
      { start: 2.5, end: 5, text: 'Let us begin' },
    ],
    coverDataUrl: 'data:image/jpeg;base64,AA==',
    labels: LABELS,
  });
  assert.equal(ytBook.meta.format, 'video');
  assert.equal(ytBook.meta.youtubeVideoId, 'dQw4w9WgXcQ');
  assert.equal(ytBook.meta.youtubeRestricted, true);
  assert.equal(ytBook.meta.mediaPluginId, 'plip.youtube');
  assert.equal(ytBook.meta.mediaHasVideo, true);
  assert.equal(ytBook.meta.coverDataUrl, 'data:image/jpeg;base64,AA==');
  assert.equal(ytBook.chapters.length, 1);
  assert.equal(ytBook.chapters[0].blocks.length, 2);

  const streamBook = buildPluginMediaBook({
    pluginId: 'thirdparty.podcast',
    sourceUrl: 'https://pod.example.com/ep/1',
    media: {
      externalId: 'ep-1',
      title: 'Episode 1',
      duration: 600,
      playable: { kind: 'stream', url: 'https://cdn.example.com/ep1.mp4' },
    },
    labels: LABELS,
  });
  assert.equal(streamBook.meta.format, 'video');
  assert.equal(streamBook.meta.mediaStreamUrl, 'https://cdn.example.com/ep1.mp4');
  assert.equal(streamBook.meta.youtubeVideoId, undefined);
  assert.equal(streamBook.meta.mediaPluginId, 'thirdparty.podcast');
  assert.equal(streamBook.chapters[0].blocks[0].type, 'paragraph');

  // Unsafe non-HTTPS stream URL is rejected and falls back to an HTML article with sourceUrl.
  const unsafeBook = buildPluginMediaBook({
    pluginId: 'thirdparty.bad',
    sourceUrl: 'https://site.example.com/v/9',
    media: {
      externalId: 'v9',
      title: 'Unsafe Stream',
      playable: { kind: 'stream', url: 'http://127.0.0.1:8080/internal.mp4' },
    },
    labels: LABELS,
  });
  assert.equal(unsafeBook.meta.format, 'html');
  assert.equal(unsafeBook.meta.mediaStreamUrl, undefined);
  assert.equal(unsafeBook.meta.sourceUrl, 'https://site.example.com/v/9');
});

test('resolvePluginMediaUrl routes single media, falls back to collection, and ignores unmatched URLs', async () => {
  const statuses = [];
  const runtime = new PluginRuntimeManager({
    listPlugins: async () => [
      {
        hasBackup: false,
        manifest: {
          id: 'plip.youtube',
          name: 'YouTube Source',
          version: '1.0.0',
          minAppVersion: '1.0.2',
          platforms: ['desktop'],
          capabilities: ['media-resolve', 'media-collection', 'media-subtitles'],
          domains: ['www.youtube.com'],
          urlMatchPatterns: ['https://*.youtube.com/*', 'https://youtu.be/*'],
          entry: 'index.js',
        },
      },
    ],
    readEntry: async () => 'module.exports = {};',
    createRpc: () => ({}),
    createSandbox: async () => ({
      call: async (method, params) => {
        if (method === 'resolveMedia') {
          if (String(params).includes('playlist?list=')) {
            throw new Error('invalid_response');
          }
          return {
            externalId: 'dQw4w9WgXcQ',
            title: 'Sandbox Video',
            author: 'Demo',
            duration: 42,
            coverUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            playable: { kind: 'embed', url: 'https://www.youtube.com/embed/dQw4w9WgXcQ' },
            captionTracks: [{ id: 'track-en', language: 'en', label: 'English' }],
          };
        }
        if (method === 'fetchCaptions') {
          return [{ start: 1, end: 3, text: 'Hello from sandbox' }];
        }
        if (method === 'resolveCollection') {
          return {
            externalId: 'PL12345',
            kind: 'playlist',
            title: 'My Playlist',
            author: 'Curator',
            items: [{ externalId: 'dQw4w9WgXcQ', title: 'Item 1', durationSeconds: 42, thumbnail: '' }],
          };
        }
        throw new Error(`unexpected_${method}`);
      },
      dispose: () => {},
    }),
  });

  const unmatched = await resolvePluginMediaUrl({
    rawUrl: 'https://example.org/blog/post',
    runtime,
    fetchAsset: async () => 'data:image/jpeg;base64,AA==',
    labels: LABELS,
  });
  assert.deepEqual(unmatched, { matched: false });

  const single = await resolvePluginMediaUrl({
    rawUrl: 'youtu.be/dQw4w9WgXcQ',
    runtime,
    fetchAsset: async () => 'data:image/jpeg;base64,AA==',
    labels: LABELS,
    onStatus: (s) => statuses.push(s),
  });
  assert.equal(single.matched, true);
  assert.equal(single.kind, 'book');
  assert.equal(single.cuesCount, 1);
  assert.equal(single.parsed.meta.youtubeVideoId, 'dQw4w9WgXcQ');
  assert.deepEqual(statuses, [LABELS.resolvingStatus, LABELS.captionsStatus]);

  const collection = await resolvePluginMediaUrl({
    rawUrl: 'https://www.youtube.com/playlist?list=PL12345',
    runtime,
    fetchAsset: async () => 'data:image/jpeg;base64,AA==',
    labels: LABELS,
  });
  assert.equal(collection.matched, true);
  assert.equal(collection.kind, 'collection');
  assert.equal(collection.collection.externalId, 'PL12345');
  assert.equal(collection.collection.items.length, 1);

  runtime.disposeAll();
});
