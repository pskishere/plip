function isBlockedArticleHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host === '::1' || host === '[::1]' || host.endsWith('.local')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

function attachNewsMiddlewares(middlewares) {
  middlewares.use('/api/news-feed', async (req, res) => {
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      const target = (parsed.searchParams.get('url') || '').trim();
      const apiKey = String(req.headers['x-news-api-key'] || '').trim();
      if (!target.startsWith('https://newsapi.org/v2/')) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: 'Unsupported news URL' }));
        return;
      }
      if (!apiKey) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: 'Missing NewsAPI key' }));
        return;
      }
      const upstream = await fetch(target, {
        headers: {
          'X-Api-Key': apiKey,
          'User-Agent': 'Plip/1.0',
        },
      });
      const body = await upstream.text();
      res.statusCode = upstream.status;
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
      res.end(body);
    } catch (err) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: err instanceof Error ? err.message : 'News proxy error' }));
    }
  });

  middlewares.use('/api/news-article', async (req, res) => {
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      const target = (parsed.searchParams.get('url') || '').trim();
      let targetUrl;
      try {
        targetUrl = new URL(target);
      } catch {
        targetUrl = null;
      }
      if (
        !targetUrl ||
        (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') ||
        isBlockedArticleHost(targetUrl.hostname)
      ) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: 'Unsupported article URL' }));
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const upstream = await fetch(targetUrl.toString(), {
          signal: controller.signal,
          redirect: 'follow',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7',
          },
        });
        const body = await upstream.text();
        res.statusCode = upstream.status;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(body.slice(0, 2 * 1024 * 1024));
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: err instanceof Error ? err.message : 'Article proxy error' }));
    }
  });
}

export function newsFeedApi() {
  return {
    name: 'plip-news-feed-api',
    configureServer(server) {
      attachNewsMiddlewares(server.middlewares);
    },
    configurePreviewServer(server) {
      attachNewsMiddlewares(server.middlewares);
    },
  };
}
