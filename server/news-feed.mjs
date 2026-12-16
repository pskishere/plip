export function newsFeedApi() {
  return {
    name: 'plip-news-feed-api',
    configureServer(server) {
      server.middlewares.use('/api/news-feed', async (req, res) => {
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
    },
  };
}
