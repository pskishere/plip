import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  isProxyConnectionFailure,
  parseXStatusUrl,
  renderFxTwitterDocument,
  renderVxTwitterDocument,
  webPageApi,
} from './webpage-api.mjs';

const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

async function startWebPageServer(t, options = {}) {
  let origin = '';
  const server = createServer((req, res) => {
    void webPageApi(
      req,
      res,
      () => {
        res.statusCode = 404;
        res.end('not found');
      },
      {
        basePath: '/app',
        origin,
        lookup: PUBLIC_LOOKUP,
        ...options,
      },
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  origin = `http://127.0.0.1:${port}`;
  return (path, init = {}) =>
    fetch(`${origin}${path}`, {
      ...init,
      headers: {
        origin,
        'x-plip-fetch': '1',
        ...(init.headers || {}),
      },
    });
}

test('parseXStatusUrl matches X/Twitter status variants and rejects unsafe or non-status URLs', () => {
  assert.deepEqual(
    parseXStatusUrl(new URL('https://x.com/notexpeball/status/2137414971545784773?RO=RkE5ZNvKLFcHs3BTN9M&s=46')),
    { username: 'notexpeball', id: '2137414971545784773', isArticlePath: false },
  );
  assert.deepEqual(
    parseXStatusUrl(new URL('https://mobile.twitter.com/alice_1/statuses/1234567890/photo/1')),
    { username: 'alice_1', id: '1234567890', isArticlePath: false },
  );
  assert.deepEqual(
    parseXStatusUrl(new URL('https://x.com/i/web/status/987654321')),
    { username: 'i', id: '987654321', isArticlePath: false },
  );
  assert.deepEqual(
    parseXStatusUrl(new URL('https://fxtwitter.com/bob/article/55555')),
    { username: 'bob', id: '55555', isArticlePath: true },
  );

  assert.equal(parseXStatusUrl(new URL('https://example.com/user/status/123')), null);
  assert.equal(parseXStatusUrl(new URL('https://x.com/i/article/2137412687671795712')), null);
  assert.equal(parseXStatusUrl(new URL('https://user:pass@x.com/alice/status/123')), null);
  assert.equal(parseXStatusUrl(new URL('https://x.com/alice/status/notanumber')), null);
});

test('isProxyConnectionFailure detects env-proxy failures without false positives', () => {
  const proxyEnv = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:6152' };
  const refused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6152'), { code: 'ECONNREFUSED' }),
  });
  const aggregateRefused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('AggregateError'), {
      errors: [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    }),
  });
  const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });

  assert.equal(isProxyConnectionFailure(refused, proxyEnv), true);
  assert.equal(isProxyConnectionFailure(aggregateRefused, proxyEnv), true);
  assert.equal(isProxyConnectionFailure(abortErr, proxyEnv), false);
  assert.equal(isProxyConnectionFailure(refused, {}), false);
  assert.equal(isProxyConnectionFailure(refused, { NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: 'http://127.0.0.1:6152' }), false);
});

test('renderFxTwitterDocument converts rich X Article Draft.js blocks safely without XSS or duplicate links', () => {
  const rendered = renderFxTwitterDocument({
    tweet: {
      url: 'https://x.com/Notexpeball/status/2137414971545784773',
      lang: 'es',
      created_at: 'Mon Dec 28 05:06:55 +0000 2026',
      author: { name: 'Expe² <script>alert(1)</script>', screen_name: 'Notexpeball' },
      article: {
        title: 'AVENGERS: SECRET WARS',
        created_at: '2026-12-28T05:06:54.000Z',
        preview_text: 'Preview text that should not duplicate',
        cover_media: {
          media_info: {
            __typename: 'ApiImage',
            original_img_url: 'https://pbs.twimg.com/media/HamfcQLW8AA0RBd.jpg',
          },
        },
        media_entities: [
          {
            media_id: '777',
            media_info: {
              __typename: 'ApiImage',
              original_img_url: 'https://pbs.twimg.com/media/InlineImg.jpg',
              original_img_width: 1200,
              original_img_height: 800,
            },
          },
        ],
        content: {
          blocks: [
            { key: '1', type: 'header-two', text: 'Act One', inlineStyleRanges: [], entityRanges: [] },
            {
              key: '2',
              type: 'unstyled',
              text: 'Fuente: @bluemintues\n\nSecond para with bold italic.',
              inlineStyleRanges: [
                { style: 'Bold', offset: 39, length: 4 },
                { style: 'Italic', offset: 44, length: 6 },
              ],
              entityRanges: [{ key: 0, offset: 8, length: 12 }],
              data: { mentions: [{ fromIndex: 8, toIndex: 20, text: 'bluemintues' }] },
            },
            {
              key: '3',
              type: 'unstyled',
              text: 'Bad link',
              inlineStyleRanges: [],
              entityRanges: [{ key: 1, offset: 0, length: 8 }],
            },
            { key: '4', type: 'unordered-list-item', text: 'Bullet A', inlineStyleRanges: [], entityRanges: [] },
            { key: '5', type: 'unordered-list-item', text: 'Bullet B', inlineStyleRanges: [], entityRanges: [] },
            { key: '6', type: 'blockquote', text: 'A quoted line', inlineStyleRanges: [], entityRanges: [] },
            { key: '7', type: 'atomic', text: ' ', inlineStyleRanges: [], entityRanges: [{ key: 2, offset: 0, length: 1 }] },
            { key: '8', type: 'atomic', text: ' ', inlineStyleRanges: [], entityRanges: [{ key: 3, offset: 0, length: 1 }] },
            { key: '9', type: 'atomic', text: ' ', inlineStyleRanges: [], entityRanges: [{ key: 4, offset: 0, length: 1 }] },
          ],
          entityMap: [
            { key: '0', value: { type: 'LINK', data: { url: 'https://x.com/bluemintues' } } },
            { key: '1', value: { type: 'LINK', data: { url: 'javascript:alert(1)' } } },
            { key: '2', value: { type: 'MEDIA', data: { caption: 'Scene 1', mediaItems: [{ mediaId: '777' }] } } },
            { key: '3', value: { type: 'MARKDOWN', data: { markdown: '```js\nconsole.log(1 < 2);\n```' } } },
            { key: '4', value: { type: 'DIVIDER', data: {} } },
          ],
        },
      },
    },
  });

  assert.ok(rendered);
  assert.equal(rendered.finalUrl, 'https://x.com/Notexpeball/status/2137414971545784773');
  assert.match(rendered.html, /<h1 class="font-article">AVENGERS: SECRET WARS<\/h1>/);
  assert.match(rendered.html, /<meta property="og:image" content="https:\/\/pbs\.twimg\.com\/media\/HamfcQLW8AA0RBd\.jpg">/);
  assert.match(rendered.html, /<meta name="twitter:creator" content="@Notexpeball">/);
  assert.doesNotMatch(rendered.html, /property="og:description"/);
  assert.doesNotMatch(rendered.html, /<script>alert/);
  assert.doesNotMatch(rendered.html, /javascript:alert/);
  assert.match(rendered.html, /<p>Fuente: <a href="https:\/\/x\.com\/bluemintues">@bluemintues<\/a><\/p>/);
  assert.match(rendered.html, /<p>Second para with <strong>bold<\/strong> <em>italic<\/em>\.<\/p>/);
  assert.match(rendered.html, /<ul><li>Bullet A<\/li><li>Bullet B<\/li><\/ul>/);
  assert.match(rendered.html, /<blockquote><p>A quoted line<\/p><\/blockquote>/);
  assert.match(rendered.html, /<figure><img src="https:\/\/pbs\.twimg\.com\/media\/InlineImg\.jpg" alt="Scene 1" width="1200" height="800"><figcaption>Scene 1<\/figcaption><\/figure>/);
  assert.match(rendered.html, /<pre><code class="language-js" data-lang="js">console\.log\(1 &lt; 2\);<\/code><\/pre>/);
  assert.match(rendered.html, /<hr>/);
});

test('renderFxTwitterDocument handles regular tweets with emoji facets, photos, and quote tweets', () => {
  const rendered = renderFxTwitterDocument({
    tweet: {
      url: 'https://x.com/alice/status/123',
      lang: 'en',
      created_at: 'Mon Dec 28 05:06:55 +0000 2026',
      author: { name: 'Alice', screen_name: 'alice' },
      text: '🔥 Check @bob',
      raw_text: {
        text: '🔥 Check @bob',
        facets: [{ type: 'mention', indices: [8, 12], text: 'bob' }],
      },
      media: {
        photos: [{ url: 'https://pbs.twimg.com/media/photo1.jpg', altText: 'A cat', width: 800, height: 600 }],
      },
      quote: {
        author: { name: 'Bob', screen_name: 'bob' },
        text: 'Quoted text',
      },
    },
  });

  assert.ok(rendered);
  assert.match(rendered.html, /<p>🔥 Check <a href="https:\/\/x\.com\/bob">@bob<\/a><\/p>/);
  assert.match(rendered.html, /<img src="https:\/\/pbs\.twimg\.com\/media\/photo1\.jpg" alt="A cat" width="800" height="600">/);
  assert.match(rendered.html, /<blockquote><p><strong>Bob \(@bob\)<\/strong><\/p><p>Quoted text<\/p><\/blockquote>/);
});

test('renderVxTwitterDocument renders fallback tweet and article preview', () => {
  const rendered = renderVxTwitterDocument({
    tweetURL: 'https://x.com/alice/status/456',
    user_name: 'Alice',
    user_screen_name: 'alice',
    date: 'Mon Dec 28 05:06:55 +0000 2026',
    article: {
      title: 'Fallback Title',
      preview_text: 'Paragraph one.\n\nParagraph two.',
      image: 'https://pbs.twimg.com/media/cover.jpg',
    },
  });
  assert.ok(rendered);
  assert.match(rendered.html, /<h1 class="font-article">Fallback Title<\/h1>/);
  assert.match(rendered.html, /<p>Paragraph one\.<\/p>\s*<p>Paragraph two\.<\/p>/);
});

test('webPageApi resolves X status URLs via FxTwitter, falls back to VxTwitter on 5xx, and returns 404 for missing posts', async (t) => {
  const seenUrls = [];
  const request = await startWebPageServer(t, {
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url === 'https://api.fxtwitter.com/notexpeball/status/2137414971545784773') {
        return new Response(JSON.stringify({
          code: 200,
          tweet: {
            url: 'https://x.com/Notexpeball/status/2137414971545784773',
            author: { name: 'Expe²', screen_name: 'Notexpeball' },
            article: {
              title: 'Secret Wars Leak',
              content: {
                blocks: [{ key: '1', type: 'unstyled', text: 'Full body text of the article.', inlineStyleRanges: [], entityRanges: [] }],
                entityMap: [],
              },
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://api.fxtwitter.com/bob/status/222') {
        return new Response('upstream error', { status: 502 });
      }
      if (url === 'https://api.vxtwitter.com/bob/status/222') {
        return new Response(JSON.stringify({
          tweetURL: 'https://x.com/bob/status/222',
          user_name: 'Bob',
          user_screen_name: 'bob',
          text: 'Recovered via VxTwitter',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://api.fxtwitter.com/bob/status/404') {
        return new Response(JSON.stringify({ code: 404, message: 'NOT_FOUND' }), { status: 404 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const okRes = await request(
    `/app/api/web-page?url=${encodeURIComponent('https://x.com/notexpeball/status/2137414971545784773?RO=RkE5ZNvKLFcHs3BTN9M&s=46')}`,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(okRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(okRes.headers.get('x-plip-final-url'), 'https://x.com/Notexpeball/status/2137414971545784773');
  assert.equal(okRes.headers.get('x-plip-content-type'), 'text/html');
  const html = await okRes.text();
  assert.match(html, /Full body text of the article\./);

  const fallbackRes = await request(`/app/api/web-page?url=${encodeURIComponent('https://x.com/bob/status/222')}`);
  assert.equal(fallbackRes.status, 200);
  assert.match(await fallbackRes.text(), /Recovered via VxTwitter/);

  const missingRes = await request(`/app/api/web-page?url=${encodeURIComponent('https://x.com/bob/status/404')}`);
  assert.equal(missingRes.status, 404);
  assert.deepEqual(await missingRes.json(), { message: 'X post not found or unavailable' });
  assert.deepEqual(seenUrls, [
    'https://api.fxtwitter.com/notexpeball/status/2137414971545784773',
    'https://api.fxtwitter.com/bob/status/222',
    'https://api.vxtwitter.com/bob/status/222',
    'https://api.fxtwitter.com/bob/status/404',
  ]);
});

test('webPageApi falls back to direct connection when configured env proxy is unreachable and follows redirect to X', async (t) => {
  let proxyAttempts = 0;
  const directUrls = [];
  const request = await startWebPageServer(t, {
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:6152' },
    fetchImpl: async () => {
      proxyAttempts += 1;
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6152'), { code: 'ECONNREFUSED' }),
      });
    },
    directFetchImpl: async (targetUrl) => {
      directUrls.push(targetUrl.toString());
      if (targetUrl.toString() === 'https://t.co/shortlink') {
        return {
          status: 302,
          headers: new Headers({ location: 'https://x.com/alice/status/999' }),
          body: Buffer.alloc(0),
        };
      }
      if (targetUrl.toString() === 'https://api.fxtwitter.com/alice/status/999') {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: Buffer.from(JSON.stringify({
            code: 200,
            tweet: {
              url: 'https://x.com/alice/status/999',
              author: { name: 'Alice', screen_name: 'alice' },
              text: 'Direct fallback after redirect succeeded.',
            },
          })),
        };
      }
      throw new Error(`Unexpected direct URL: ${targetUrl}`);
    },
  });

  const res = await request(`/app/api/web-page?url=${encodeURIComponent('https://t.co/shortlink')}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-plip-final-url'), 'https://x.com/alice/status/999');
  assert.match(await res.text(), /Direct fallback after redirect succeeded\./);
  // First hop detected dead proxy; second hop skipped dead proxy immediately.
  assert.equal(proxyAttempts, 1);
  assert.deepEqual(directUrls, [
    'https://t.co/shortlink',
    'https://api.fxtwitter.com/alice/status/999',
  ]);
});

test('webPageApi rejects private URLs with 400 and missing X-Plip-Fetch with 403', async (t) => {
  const request = await startWebPageServer(t);

  const privateRes = await request(`/app/api/web-page?url=${encodeURIComponent('http://127.0.0.1/secret')}`);
  assert.equal(privateRes.status, 400);

  const noHeaderRes = await request(`/app/api/web-page?url=${encodeURIComponent('https://example.com')}`, {
    headers: { 'x-plip-fetch': '' },
  });
  assert.equal(noHeaderRes.status, 403);
});
