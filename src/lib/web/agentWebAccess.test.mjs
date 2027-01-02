import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractReadableWebText,
  fetchWebPageForAgent,
  isUnfetchableRedirectUrl,
  searchWebForAgent,
  validateAgentPublicUrl,
} from './agentWebAccess.ts';

test('validateAgentPublicUrl allows public http(s) URLs and blocks private/local/credential URLs', () => {
  assert.equal(validateAgentPublicUrl('https://example.com/article?id=1'), 'https://example.com/article?id=1');
  assert.equal(validateAgentPublicUrl('example.com/docs'), 'https://example.com/docs');

  for (const blocked of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@example.com/',
    'http://localhost:3000/',
    'http://sub.localhost/',
    'http://printer.local/',
    'http://metadata.google.internal/',
    'http://127.0.0.1/admin',
    'http://10.0.0.1/',
    'http://172.16.0.5/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://2130706433/',
  ]) {
    assert.throws(() => validateAgentPublicUrl(blocked), `expected blocked URL: ${blocked}`);
  }
});

test('extractReadableWebText strips scripts/nav and detects bot interstitials', () => {
  const html = `<!doctype html><html><head><title>Plip Guide &amp; Tips</title></head>
    <body>
      <nav>Home Menu</nav>
      <script>window.evil = 1;</script>
      <article>
        <h1>Reading Effectively</h1>
        <p>First paragraph with important details.</p>
        <p>Second paragraph about retention.</p>
      </article>
      <footer>Copyright</footer>
    </body></html>`;
  const extracted = extractReadableWebText(html, 'https://example.com/guide');
  assert.equal(extracted.title, 'Plip Guide & Tips');
  assert.match(extracted.content, /Reading Effectively/);
  assert.match(extracted.content, /First paragraph/);
  assert.doesNotMatch(extracted.content, /window\.evil/);
  assert.doesNotMatch(extracted.content, /Home Menu/);

  const interstitial = `<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing... Enable JavaScript and cookies to continue</body></html>`;
  const blocked = extractReadableWebText(interstitial, 'https://example.com/protected');
  assert.ok(blocked.blockedReason);
  assert.equal(blocked.content, '');
});

test('fetchWebPageForAgent paginates readable text and rejects binary files', async () => {
  const longParagraph = 'A'.repeat(2500);
  const fetchResource = async (url) => ({
    url,
    status: 200,
    contentType: 'text/html; charset=utf-8',
    charset: 'utf-8',
    html: `<html><head><title>Long Article</title></head><body><p>${longParagraph}</p></body></html>`,
  });

  const page1 = await fetchWebPageForAgent(
    { url: 'https://example.com/long', startChar: 0, maxChars: 1000 },
    { fetchResource },
  );
  assert.equal(page1.title, 'Long Article');
  assert.equal(page1.content.length, 1000);
  assert.equal(page1.totalChars, 2500);
  assert.equal(page1.nextChar, 1000);

  const page2 = await fetchWebPageForAgent(
    { url: 'https://example.com/long', startChar: page1.nextChar, maxChars: 2000 },
    { fetchResource },
  );
  assert.equal(page2.content.length, 1500);
  assert.equal(page2.nextChar, null);

  await assert.rejects(
    () => fetchWebPageForAgent(
      { url: 'https://example.com/file.pdf' },
      {
        fetchResource: async (url) => ({
          url,
          status: 200,
          contentType: 'application/pdf',
          charset: 'binary',
          html: '',
          binaryBase64: 'JVBERi0xLjQ=',
        }),
      },
    ),
    /非文本文件/,
  );
});

test('searchWebForAgent sanitizes unsafe URLs returned by transport', async () => {
  const result = await searchWebForAgent(
    { query: 'plip reader', maxResults: 5 },
    {
      search: async () => ({
        query: 'plip reader',
        provider: 'auto',
        warnings: [],
        results: [
          { title: 'Valid', url: 'https://plip.ycheung.cn/', snippet: 'Official site', engine: 'test' },
          { title: 'Evil', url: 'http://127.0.0.1/secret', snippet: 'Internal', engine: 'test' },
          { title: 'XSS', url: 'javascript:alert(1)', snippet: 'Bad', engine: 'test' },
        ],
      }),
    },
  );
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].url, 'https://plip.ycheung.cn/');
});

test('fetchWebPageForAgent falls back to WebView on HTTP 503 or SPA shells while refusing CAPTCHA pages and Google News redirects', async () => {
  assert.equal(
    isUnfetchableRedirectUrl('https://news.google.com/rss/articles/CBMiWWh0dHBzOi8vZXhhbXBsZS5jb20='),
    true,
  );
  assert.equal(isUnfetchableRedirectUrl('https://example.com/article'), false);

  await assert.rejects(
    () => fetchWebPageForAgent({ url: 'https://news.google.com/rss/articles/CBMiTestToken' }),
    /聚合跳转地址/,
  );

  // HTTP 503 falls back cleanly to WebView when available.
  const recovered = await fetchWebPageForAgent(
    { url: 'https://spa.example.com/book' },
    {
      fetchResource: async () => {
        throw new Error('HTTP 503');
      },
      scrapeViaWebView: async (url) => ({
        url,
        title: 'Rendered Book Guide',
        html: '<html><head><title>Rendered Book Guide</title></head><body><article><p>Client rendered full review of AI Engineering with detailed notes and takeaways for builders.</p></article></body></html>',
      }),
    },
  );
  assert.equal(recovered.title, 'Rendered Book Guide');
  assert.match(recovered.content, /Client rendered full review/);

  // CAPTCHA pages MUST NOT escalate to WebView or bypass verification.
  let webViewCalled = false;
  await assert.rejects(
    () => fetchWebPageForAgent(
      { url: 'https://protected.example.com/article' },
      {
        fetchResource: async (url) => ({
          url,
          status: 200,
          contentType: 'text/html',
          charset: 'utf-8',
          html: '<html><head><title>Just a moment...</title></head><body>Please verify you are human via Cloudflare cf-turnstile.</body></html>',
        }),
        scrapeViaWebView: async (url) => {
          webViewCalled = true;
          return { url, title: 'Bypassed', html: '<p>should never run</p>' };
        },
      },
    ),
    /人机验证/,
  );
  assert.equal(webViewCalled, false);
});
