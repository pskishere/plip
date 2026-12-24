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
  assert.ok(manifest.assetDomains.includes('yt3.googleusercontent.com'));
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
        if (req.url.includes('/youtubei/v1/player')) {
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
        if (req.url.includes('/youtubei/v1/navigation/resolve_url')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              endpoint: { browseEndpoint: { browseId: 'UC1234567890ab' } },
            }),
          };
        }
        if (req.url.includes('/youtubei/v1/browse')) {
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
                items: [
                  {
                    gridPlaylistRenderer: {
                      playlistId: 'PL987654321',
                      title: { runs: [{ text: 'Reading Talks' }] },
                      videoCountText: { runs: [{ text: '1,234 videos' }] },
                      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }] },
                    },
                  },
                  {
                    lockupViewModel: {
                      contentId: 'PL_LOCKUP_2',
                      contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
                      metadata: { lockupMetadataViewModel: { title: { content: 'Modern Lockup Playlist' } } },
                      contentImage: {
                        collectionThumbnailViewModel: {
                          primaryThumbnail: {
                            thumbnailViewModel: {
                              image: { sources: [{ url: 'https://i.ytimg.com/vi/lockup/hq.jpg' }] },
                            },
                          },
                        },
                        overlays: [{ thumbnailBadgeViewModel: { text: '18 videos' } }],
                      },
                    },
                  },
                ],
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
  assert.equal(col.items[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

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
  assert.deepEqual(byHandle, [
    {
      externalId: 'PL987654321',
      title: 'Reading Talks',
      itemCount: 1234,
      coverUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      url: 'https://www.youtube.com/playlist?list=PL987654321',
    },
    {
      externalId: 'PL_LOCKUP_2',
      title: 'Modern Lockup Playlist',
      itemCount: 18,
      coverUrl: 'https://i.ytimg.com/vi/lockup/hq.jpg',
      url: 'https://www.youtube.com/playlist?list=PL_LOCKUP_2',
    },
  ]);
});

test('reference plip-source-youtube parses real InnerTube playlists with continuations, channel handles, and XML captions', async () => {
  const fetchedUrls = [];
  const plugin = loadYoutubePlugin({
    auth: { hasCookies: async () => false },
    http: {
      fetch: async (req) => {
        fetchedUrls.push(req.url);
        if (req.url.includes('/api/timedtext')) {
          assert.match(req.url, /fmt=json3/);
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: '<transcript><text start="2.5" dur="3.0">Tom &amp; Jerry&#39;s &#x2605;</text></transcript>',
          };
        }
        if (req.url.includes('/youtubei/v1/navigation/resolve_url')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              endpoint: { browseEndpoint: { browseId: 'UC9999999999aa' } },
            }),
          };
        }
        const payload = JSON.parse(req.body);
        if (payload.browseId === 'VLPL_REAL') {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              header: {
                playlistHeaderRenderer: {
                  title: { simpleText: 'Deep Dives' },
                  ownerText: { runs: [{ text: 'Science Lab' }] },
                },
              },
              contents: {
                list: [
                  {
                    playlistVideoRenderer: {
                      videoId: 'vid00000001',
                      title: { runs: [{ text: 'Part 1' }] },
                      lengthText: { simpleText: '12:34' },
                      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/vid00000001/hq.jpg' }] },
                    },
                  },
                  {
                    continuationItemRenderer: {
                      continuationEndpoint: { continuationCommand: { token: 'NEXT_TOKEN_1' } },
                    },
                  },
                ],
              },
            }),
          };
        }
        if (payload.continuation === 'NEXT_TOKEN_1') {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              onResponseReceivedActions: [{
                appendContinuationItemsAction: {
                  continuationItems: [{
                    playlistVideoRenderer: {
                      videoId: 'vid00000002',
                      title: { simpleText: 'Part 2' },
                      lengthSeconds: '3665',
                      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/vid00000002/hq.jpg' }] },
                    },
                  }],
                },
              }],
            }),
          };
        }
        if (payload.browseId === 'UC9999999999aa') {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              metadata: {
                channelMetadataRenderer: {
                  title: 'Handle Channel',
                  avatar: { thumbnails: [{ url: '//yt3.ggpht.com/ch.jpg' }] },
                },
              },
              contents: {
                grid: [{
                  lockupViewModel: {
                    contentId: 'vid00000003',
                    contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                    metadata: { lockupMetadataViewModel: { title: { content: 'Channel Upload 1' } } },
                    contentImage: {
                      thumbnailViewModel: {
                        image: { sources: [{ url: 'https://i.ytimg.com/vi/vid00000003/hq.jpg' }] },
                      },
                      overlays: [{ thumbnailBadgeViewModel: { text: '1:02:03' } }],
                    },
                  },
                }],
              },
            }),
          };
        }
        return { status: 404, url: req.url, headers: {}, bodyText: '' };
      },
    },
  });

  const pl = await plugin.resolveCollection('https://www.youtube.com/playlist?list=PL_REAL');
  assert.equal(pl.kind, 'playlist');
  assert.equal(pl.title, 'Deep Dives');
  assert.equal(pl.author, 'Science Lab');
  assert.equal(pl.items.length, 2);
  assert.equal(pl.items[0].durationSeconds, 754);
  assert.equal(pl.items[1].durationSeconds, 3665);

  const ch = await plugin.resolveCollection('https://www.youtube.com/@handlechan');
  assert.equal(ch.kind, 'channel');
  assert.equal(ch.externalId, 'UC9999999999aa');
  assert.equal(ch.title, 'Handle Channel');
  assert.equal(ch.coverUrl, 'https://yt3.ggpht.com/ch.jpg');
  assert.equal(ch.items.length, 1);
  assert.equal(ch.items[0].externalId, 'vid00000003');
  assert.equal(ch.items[0].durationSeconds, 3723);

  const xmlCues = await plugin.fetchCaptions({ trackId: 'https://www.youtube.com/api/timedtext?v=vid00000001' });
  assert.deepEqual(xmlCues, [{ start: 2.5, end: 5.5, text: "Tom & Jerry's ★" }]);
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
