import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchUrlPattern,
  resolvePluginText,
  validateSourceManifest,
} from '../../../core/plugins/sourceProtocol.ts';

test('reference plip-source-youtube manifest validates and matches YouTube URLs safely', () => {
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  const validation = validateSourceManifest(manifest);
  assert.equal(validation.ok, true);
  assert.equal(manifest.auth.type, 'webview-cookies');
  assert.equal(resolvePluginText('name', 'zh-CN', manifest.locales), 'YouTube 视频源');
  assert.equal(matchUrlPattern(manifest.urlMatchPatterns[0], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(matchUrlPattern(manifest.urlMatchPatterns[1], 'https://youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(matchUrlPattern(manifest.urlMatchPatterns[2], 'https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(matchUrlPattern(manifest.urlMatchPatterns[0], 'https://evilyoutube.com/watch?v=dQw4w9WgXcQ'), false);
});

test('reference plip-source-youtube adapter uses declarative sapisidhash and returns normalized playable/captions', async () => {
  const code = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const requests = [];
  const host = {
    auth: { hasCookies: async () => true },
    http: {
      fetch: async (req) => {
        requests.push(req);
        if (req.url.endsWith('/youtubei/v1/player')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              videoDetails: {
                title: 'Demo Video',
                author: 'Plip Channel',
                lengthSeconds: '125',
                thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }] },
              },
              playabilityStatus: { status: 'OK', playableInEmbed: false },
              captions: {
                playerCaptionsTracklistRenderer: {
                  captionTracks: [{
                    baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&fmt=json3',
                    languageCode: 'en',
                    name: { simpleText: 'English' },
                  }],
                },
              },
            }),
          };
        }
        if (req.url.endsWith('/youtubei/v1/browse')) {
          const payload = JSON.parse(req.body);
          if (payload.browseId === 'FEchannels') {
            return {
              status: 200,
              url: req.url,
              headers: {},
              bodyText: JSON.stringify({
                contents: {
                  items: [{
                    channelRenderer: {
                      channelId: 'UC1234567890ab',
                      title: { simpleText: 'Plip Channel' },
                      navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@plip' } },
                      thumbnail: { thumbnails: [{ url: '//yt3.ggpht.com/avatar.jpg' }] },
                    },
                  }],
                },
              }),
            };
          }
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              contents: {
                items: [{
                  gridPlaylistRenderer: {
                    playlistId: 'PL987654321',
                    title: { runs: [{ text: 'Reading Talks' }] },
                    videoCountText: { runs: [{ text: '12' }] },
                    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }] },
                  },
                }],
              },
            }),
          };
        }
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            events: [{ tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: 'Hello world' }] }],
          }),
        };
      },
    },
  };

  const mod = { exports: {} };
  const plugin = new Function('host', 'module', 'exports', `${code}\nreturn module.exports;`)(host, mod, mod.exports);

  const media = await plugin.resolveMedia('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(media.externalId, 'dQw4w9WgXcQ');
  const shortMedia = await plugin.resolveMedia('https://www.youtube.com/shorts/dQw4w9WgXcQ');
  assert.equal(shortMedia.externalId, 'dQw4w9WgXcQ');
  assert.equal(media.restricted, true);
  assert.deepEqual(media.playable, { kind: 'download-required' });
  assert.equal(media.captionTracks.length, 1);
  assert.deepEqual(requests[0].auth, { kind: 'sapisidhash', origin: 'https://www.youtube.com' });
  assert.equal(requests[0].redirect, 'deny');

  const cues = await plugin.fetchCaptions({ trackId: media.captionTracks[0].id });
  assert.deepEqual(cues, [{ start: 1, end: 3.5, text: 'Hello world' }]);

  const subs = await plugin.listSubscriptions();
  assert.deepEqual(subs, [{
    externalId: 'UC1234567890ab',
    title: 'Plip Channel',
    handle: '@plip',
    coverUrl: 'https://yt3.ggpht.com/avatar.jpg',
    url: 'https://www.youtube.com/channel/UC1234567890ab',
  }]);

  const playlists = await plugin.listChannelPlaylists(subs[0].url);
  assert.deepEqual(playlists, [{
    externalId: 'PL987654321',
    title: 'Reading Talks',
    itemCount: 12,
    coverUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    url: 'https://www.youtube.com/playlist?list=PL987654321',
  }]);
});
