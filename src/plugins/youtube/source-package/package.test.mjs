import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchUrlPattern,
  resolvePluginText,
  validateSourceManifest,
} from '../../../core/plugins/sourceProtocol.ts';

const PLUGIN_CODE = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

function loadYoutubePlugin(host) {
  const mod = { exports: {} };
  return new Function('host', 'module', 'exports', `${PLUGIN_CODE}\nreturn module.exports;`)(host, mod, mod.exports);
}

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

test('reference plip-source-youtube resolves video variants, collections, captions, subscriptions, and channel playlists', async () => {
  const requests = [];
  let playableInEmbed = false;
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
              playabilityStatus: { status: 'OK', playableInEmbed },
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
        if (req.url.endsWith('/youtubei/v1/navigation/resolve_url')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              endpoint: { browseEndpoint: { browseId: 'UC1234567890ab' } },
            }),
          };
        }
        if (req.url.endsWith('/youtubei/v1/browse')) {
          const payload = JSON.parse(req.body);
          if (payload.browseId === 'VLPL123456') {
            return {
              status: 200,
              url: req.url,
              headers: {},
              bodyText: JSON.stringify({
                title: 'Favorites',
                author: 'Curator',
                thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
                items: [
                  { videoId: 'dQw4w9WgXcQ', title: 'Ep 1', durationSeconds: 120, thumbnail: 'https://i.ytimg.com/1.jpg' },
                  { videoId: '', title: 'Missing ID' },
                ],
              }),
            };
          }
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
                    videoCountText: { runs: [{ text: '1,234 videos' }] },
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
            events: [
              { tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: 'Hello world' }] },
              { tStartMs: 4000, dDurationMs: 1000, segs: [{ utf8: '   ' }] },
            ],
          }),
        };
      },
    },
  };

  const plugin = loadYoutubePlugin(host);

  const media = await plugin.resolveMedia('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(media.externalId, 'dQw4w9WgXcQ');
  assert.equal(media.restricted, true);
  assert.deepEqual(media.playable, { kind: 'download-required' });
  assert.equal(media.captionTracks.length, 1);
  assert.deepEqual(requests[0].auth, { kind: 'sapisidhash', origin: 'https://www.youtube.com' });
  assert.equal(requests[0].redirect, 'deny');

  playableInEmbed = true;
  for (const variantUrl of [
    'https://www.youtube.com/shorts/dQw4w9WgXcQ',
    'https://www.youtube.com/live/dQw4w9WgXcQ',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
  ]) {
    const resolved = await plugin.resolveMedia(variantUrl);
    assert.equal(resolved.externalId, 'dQw4w9WgXcQ');
    assert.equal(resolved.restricted, false);
    assert.deepEqual(resolved.playable, { kind: 'embed', url: 'https://www.youtube.com/embed/dQw4w9WgXcQ' });
  }

  const col = await plugin.resolveCollection('https://www.youtube.com/playlist?list=PL123456');
  assert.equal(col.externalId, 'PL123456');
  assert.equal(col.kind, 'playlist');
  assert.equal(col.items.length, 1);
  assert.equal(col.items[0].externalId, 'dQw4w9WgXcQ');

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

  const byHandle = await plugin.listChannelPlaylists('https://www.youtube.com/@plip');
  assert.deepEqual(byHandle, [{
    externalId: 'PL987654321',
    title: 'Reading Talks',
    itemCount: 1234,
    coverUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    url: 'https://www.youtube.com/playlist?list=PL987654321',
  }]);
});

test('reference plip-source-youtube rejects unsafe URLs, enforces sign-in, and maps HTTP error statuses', async () => {
  let status = 200;
  let signedIn = false;
  const plugin = loadYoutubePlugin({
    auth: { hasCookies: async () => signedIn },
    http: {
      fetch: async (req) => ({ status, url: req.url, headers: {}, bodyText: 'err' }),
    },
  });

  await assert.rejects(() => plugin.resolveMedia('https://example.com/not-youtube'), /invalid_response/);
  await assert.rejects(() => plugin.resolveCollection('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD'), /invalid_response/);
  await assert.rejects(() => plugin.listSubscriptions(), /auth_required/);
  await assert.rejects(() => plugin.listChannelPlaylists('https://evil.example/@plip'), /invalid_response/);
  await assert.rejects(() => plugin.fetchCaptions({ trackId: 'https://evil.example/api/timedtext' }), /invalid_response/);
  assert.deepEqual(await plugin.fetchCaptions({ trackId: '' }), []);

  signedIn = true;
  status = 403;
  await assert.rejects(() => plugin.resolveMedia('https://youtu.be/dQw4w9WgXcQ'), /auth_required/);
  status = 429;
  await assert.rejects(() => plugin.resolveMedia('https://youtu.be/dQw4w9WgXcQ'), /rate_limited/);
  status = 502;
  await assert.rejects(() => plugin.resolveMedia('https://youtu.be/dQw4w9WgXcQ'), /unavailable/);
});
