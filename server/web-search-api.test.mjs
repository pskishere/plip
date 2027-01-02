import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  cleanOpenLibraryQuery,
  detectSearchLang,
  isBookLikeQuery,
  parseBaikeResult,
  parseDdgInstantAnswer,
  parseExaMcpResponse,
  parseOpenLibraryResults,
  parsePerplexityResults,
  parseRssItems,
  parseWikipediaResults,
  parseZhipuResults,
  runWebSearch,
  unwrapBingNewsLink,
  webSearchApi,
} from './web-search-api.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function textResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}

test('detectSearchLang and unwrapBingNewsLink handle multilingual queries and apiclick URLs', () => {
  assert.equal(detectSearchLang('红楼梦作者是谁'), 'zh');
  assert.equal(detectSearchLang('夏目漱石 こころ'), 'ja');
  assert.equal(detectSearchLang('rust language'), 'en');
  assert.equal(detectSearchLang('hello', 'zh'), 'zh');

  assert.equal(
    unwrapBingNewsLink('https://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3A%2F%2Fexample.com%2Fpost%3Fid%3D1&c=9'),
    'https://example.com/post?id=1',
  );
});

test('parsers normalize RSS, Wikipedia, Baike, and DuckDuckGo and drop private URLs', () => {
  const rss = parseRssItems(`
    <rss><channel>
      <item>
        <title><![CDATA[AI &amp; Reading]]></title>
        <link>https://www.bing.com/news/apiclick.aspx?url=https%3A%2F%2Fnews.example.com%2Fai</link>
        <description>&lt;b&gt;Summary&lt;/b&gt; text</description>
        <pubDate>Wed, 30 Dec 2026 08:00:00 GMT</pubDate>
        <News:Source>Example News</News:Source>
      </item>
      <item>
        <title>Blocked Localhost</title>
        <link>http://127.0.0.1:8080/internal</link>
        <description>secret</description>
      </item>
    </channel></rss>
  `, 'bing_news', 5);
  assert.equal(rss.length, 1);
  assert.equal(rss[0].title, 'AI & Reading');
  assert.equal(rss[0].url, 'https://news.example.com/ai');
  assert.equal(rss[0].snippet, 'Summary text');
  assert.equal(rss[0].siteName, 'Example News');

  const wiki = parseWikipediaResults({
    query: {
      search: [{ title: '红楼梦', snippet: '《<span class="searchmatch">红楼梦</span>》中国名著' }],
    },
  }, 'zh', 3);
  assert.equal(wiki.length, 1);
  assert.equal(wiki[0].snippet, '《红楼梦》中国名著');

  const baike = parseBaikeResult({
    title: '红楼梦',
    url: 'https://baike.baidu.com/item/hongloumeng',
    abstract: '清代章回体长篇小说。',
  });
  assert.equal(baike?.siteName, 'baike.baidu.com');

  const ddg = parseDdgInstantAnswer({
    Heading: 'Rust',
    AbstractText: 'Systems language.',
    AbstractURL: 'https://rust-lang.org/',
  }, 3);
  assert.equal(ddg.length, 1);
  assert.equal(ddg[0].url, 'https://rust-lang.org/');

  const exaSse = [
    'event: message',
    `data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{
          type: 'text',
          text: [
            'Title: AI Engineering [Book]',
            'URL: https://www.oreilly.com/library/view/ai-engineering/9781098166298/',
            'Published: N/A',
            'Author: Chip Huyen',
            'Highlights:',
            '# AI Engineering',
            '---',
            'Building applications with foundation models.',
            '',
            '---',
            '',
            'Title: Internal Secret',
            'URL: http://127.0.0.1/secret',
            'Highlights:',
            'nope',
          ].join('\n'),
        }],
      },
    })}`,
  ].join('\n');
  const exa = parseExaMcpResponse(exaSse, 5);
  assert.equal(exa.length, 1);
  assert.equal(exa[0].title, 'AI Engineering [Book]');
  assert.equal(exa[0].publishedAt, undefined);
  assert.match(exa[0].snippet, /Chip Huyen/);
  assert.equal(exa[0].engine, 'exa_mcp');

  const exaLimited = `event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { isError: true, _meta: { 'ai.exa/rateLimited': true }, content: [] },
  })}`;
  assert.deepEqual(parseExaMcpResponse(exaLimited, 5), []);

  assert.equal(isBookLikeQuery('推荐几本 AI 工程书'), true);
  assert.equal(isBookLikeQuery('best AI engineering books 2025'), true);
  assert.equal(isBookLikeQuery('today weather tokyo'), false);
  assert.equal(cleanOpenLibraryQuery('best AI engineering books 2025 2026'), 'AI engineering');
  assert.equal(cleanOpenLibraryQuery('AI 技术书 推荐 2025 2026'), null);

  const ol = parseOpenLibraryResults({
    docs: [{
      key: '/works/OL39671094W',
      title: 'AI Engineering',
      author_name: ['Chip Huyen'],
      first_publish_year: 2024,
      publisher: ["O'Reilly Media"],
      edition_count: 2,
    }],
  }, 3);
  assert.equal(ol.length, 1);
  assert.equal(ol[0].url, 'https://openlibrary.org/works/OL39671094W');
  assert.equal(ol[0].publishedAt, '2024');
  assert.match(ol[0].snippet, /Chip Huyen/);

  const zhipu = parseZhipuResults({
    search_result: [{
      title: '大模型应用指南',
      link: 'https://docs.example.cn/llm',
      content: 'RAG 与 Agent 实战。',
      media: '技术文档',
      publish_date: '2026-04-01',
    }],
  }, 5);
  assert.equal(zhipu.length, 1);
  assert.equal(zhipu[0].siteName, '技术文档');
  assert.equal(zhipu[0].publishedAt, '2026-04-01');

  const pplx = parsePerplexityResults({
    results: [{
      title: 'AI Engineering Guide',
      url: 'https://example.com/guide',
      snippet: 'Evaluation and RAG patterns.',
      date: '2026-03-10',
    }],
  }, 5);
  assert.equal(pplx.length, 1);
  assert.equal(pplx[0].publishedAt, '2026-03-10');
});

test('runWebSearch auto mode merges sources, deduplicates URLs, and tolerates partial failures', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('zh.wikipedia.org')) {
      return jsonResponse({
        query: {
          search: [{ title: '三体', snippet: '刘慈欣创作的科幻小说。' }],
        },
      });
    }
    if (url.includes('baike.baidu.com')) {
      return jsonResponse({
        title: '三体',
        url: 'https://baike.baidu.com/item/santi',
        abstract: '长篇科幻小说三部曲。',
      });
    }
    if (url.includes('bing.com/news/search')) {
      return textResponse(`
        <rss><channel><item>
          <title>三体改编新动态</title>
          <link>https://www.bing.com/news/apiclick.aspx?url=https%3A%2F%2Fnews.example.com%2Fsanti%3Futm_source%3Dbing</link>
          <description>最新进展。</description>
        </item></channel></rss>
      `);
    }
    if (url.includes('news.google.com')) {
      return textResponse(`
        <rss><channel><item>
          <title>三体改编新动态</title>
          <link>https://news.example.com/santi</link>
          <description>重复链接应被去重。</description>
        </item></channel></rss>
      `);
    }
    throw new Error('network unreachable');
  };

  const result = await runWebSearch({ query: '三体', maxResults: 5 }, { fetchImpl, lookup: publicLookup });
  assert.equal(result.provider, 'auto');
  assert.equal(result.results.length, 3);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^duckduckgo:/);
});

test('runWebSearch supports Tavily, Bocha, Brave, and blocks private SearXNG on public server', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url === 'https://api.tavily.com/search') {
      return jsonResponse({
        results: [{ title: 'Tavily Hit', url: 'https://docs.example.com/a', content: 'Snippet A' }],
      });
    }
    if (url === 'https://api.bochaai.com/v1/web-search') {
      return jsonResponse({
        data: { webPages: { value: [{ name: 'Bocha Hit', url: 'https://bocha.example.com/b', summary: 'Summary B', siteName: 'BochaSite' }] } },
      });
    }
    if (url === 'https://open.bigmodel.cn/api/paas/v4/web_search') {
      return jsonResponse({
        search_result: [{ title: 'Zhipu Hit', link: 'https://zhipu.example.cn/z', content: 'Summary Z', media: 'ZhipuMedia' }],
      });
    }
    if (url === 'https://api.perplexity.ai/search') {
      return jsonResponse({
        results: [{ title: 'Perplexity Hit', url: 'https://pplx.example.com/p', snippet: 'Summary P', date: '2026-05-01' }],
      });
    }
    if (url.startsWith('https://api.search.brave.com/')) {
      return jsonResponse({
        web: { results: [{ title: 'Brave Hit', url: 'https://brave.example.com/c', description: 'Desc C' }] },
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const tavily = await runWebSearch({ query: 'plip', provider: 'tavily', apiKey: 'tvly-test' }, { fetchImpl, lookup: publicLookup });
  assert.equal(tavily.results[0].title, 'Tavily Hit');

  const bocha = await runWebSearch({ query: 'plip', provider: 'bocha', apiKey: 'bc-test' }, { fetchImpl, lookup: publicLookup });
  assert.equal(bocha.results[0].siteName, 'BochaSite');

  const zhipu = await runWebSearch({ query: 'plip', provider: 'zhipu', apiKey: 'zp-test' }, { fetchImpl, lookup: publicLookup });
  assert.equal(zhipu.results[0].siteName, 'ZhipuMedia');

  const pplx = await runWebSearch({ query: 'plip', provider: 'perplexity', apiKey: 'px-test' }, { fetchImpl, lookup: publicLookup });
  assert.equal(pplx.results[0].title, 'Perplexity Hit');

  const brave = await runWebSearch({ query: 'plip', provider: 'brave', apiKey: 'br-test' }, { fetchImpl, lookup: publicLookup });
  assert.equal(brave.results[0].title, 'Brave Hit');

  await assert.rejects(
    () => runWebSearch(
      { query: 'plip', provider: 'searxng', baseUrl: 'http://192.168.1.10:8080' },
      { fetchImpl, lookup: privateLookup },
    ),
    /Blocked private search host/,
  );
});

test('webSearchApi enforces POST, custom header, and same-origin guards', async (t) => {
  let origin = '';
  const server = http.createServer((req, res) => {
    void webSearchApi(req, res, () => {
      res.writeHead(404);
      res.end('not found');
    }, {
      basePath: '/app',
      origin,
      lookup: publicLookup,
      fetchImpl: async () => jsonResponse({ query: { search: [] } }),
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  origin = base;

  const wrongMethod = await fetch(`${base}/app/api/web-search`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);

  const missingHeader = await fetch(`${base}/app/api/web-search`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'test' }),
  });
  assert.equal(missingHeader.status, 403);

  const crossOrigin = await fetch(`${base}/app/api/web-search`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'x-plip-fetch': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'test' }),
  });
  assert.equal(crossOrigin.status, 403);

  const ok = await fetch(`${base}/app/api/web-search`, {
    method: 'POST',
    headers: {
      origin,
      'x-plip-fetch': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: 'test' }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.provider, 'auto');
});
