function isBlockedArticleHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host === '::1' || host === '[::1]' || host.endsWith('.local')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

export async function newsArticleApi(req, res, notFound, { basePath = '', origin = '' } = {}) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (req.method !== 'GET' || parsed.pathname !== `${basePath}/api/news-article`) {
    return notFound();
  }
  const reqOrigin = req.headers.origin;
  const referer = req.headers.referer;
  if (origin) {
    if (reqOrigin && reqOrigin !== origin) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'Forbidden origin' }));
      return;
    }
    if (!reqOrigin && referer && !referer.startsWith(origin + '/')) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'Forbidden referer' }));
      return;
    }
  }
  try {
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
}
